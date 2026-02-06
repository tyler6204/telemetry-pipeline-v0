import { execFile, ExecFileException } from 'child_process';
import { logger } from '../utils/logger';

export interface DockerRunResult {
  tests_passed: boolean;
  output: string;
  exit_code: number;
}

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_OUTPUT_BYTES = 50_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_SECONDS = 10;

// quick check if docker is actually running
async function isDockerAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('docker', ['info'], { timeout: 10_000 }, (error) => {
      resolve(!error);
    });
  });
}

// catch bad inputs before we shell out to docker
function validateInputs(repoUrl: string, branch: string): void {
  if (!repoUrl || typeof repoUrl !== 'string') {
    throw new Error('Invalid repo URL: must be a non-empty string');
  }

  try {
    new URL(repoUrl);
  } catch {
    throw new Error(`Invalid repo URL: ${repoUrl}`);
  }

  if (!branch || typeof branch !== 'string') {
    throw new Error('Invalid branch: must be a non-empty string');
  }

  // no shell injection pls
  if (/[;&|`$]/.test(branch)) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
}

// the bash script that runs inside the container: clone, apply diff (base64 encoded
// to avoid shell injection), install deps, run tests.
// note: really big diffs (>2MB) might hit ARG_MAX. for prod you'd mount as a volume.
function buildTestScript(repoUrl: string, branch: string, diffBase64: string): string {
  return [
    'set -e',
    'apt-get update -qq && apt-get install -y -qq git > /dev/null 2>&1',
    `REPO_URL=${shellQuote(repoUrl)}`,
    'GIT_ARGS=()',
    'if [ -n "${GITHUB_TOKEN:-}" ] && echo "$REPO_URL" | grep -q "github.com"; then',
    '  AUTH_HEADER="$(printf "x-access-token:%s" "$GITHUB_TOKEN" | base64 | tr -d "\\n")"',
    '  GIT_ARGS=(-c "http.https://github.com/.extraheader=AUTHORIZATION: basic $AUTH_HEADER")',
    'fi',
    `git "\${GIT_ARGS[@]}" clone --depth 1 --branch ${shellQuote(branch)} "$REPO_URL" /workspace 2>&1 || {`,
    '  git "${GIT_ARGS[@]}" clone --depth 1 "$REPO_URL" /workspace 2>&1',
    '  cd /workspace',
    `  git checkout -b ${shellQuote(branch)} 2>&1 || true`,
    '}',
    'cd /workspace',
    `echo '${diffBase64}' | base64 -d | git apply --allow-empty - 2>&1`,
    'if [ -f "yarn.lock" ]; then',
    '  yarn install --frozen-lockfile 2>&1',
    'elif [ -f "package-lock.json" ]; then',
    '  npm ci 2>&1',
    'elif [ -f "package.json" ]; then',
    '  npm install 2>&1',
    'fi',
    'if [ -f "package.json" ]; then',
    '  npm test 2>&1',
    'else',
    '  echo "No package.json found, skipping tests"',
    'fi',
  ].join('\n');
}

// node's ExecFileException is weird about exit codes, normalize it
function resolveExitCode(error: ExecFileException | null): number {
  if (!error) return 0;
  if (typeof error.code === 'number') return error.code;
  // signal kill or something weird, just call it a failure
  return 1;
}

// clone repo, apply diff, run tests in an isolated container
export async function runTestsInDockerSafe(
  repoUrl: string,
  branch: string,
  diff: string,
): Promise<DockerRunResult> {
  validateInputs(repoUrl, branch);

  const dockerReady = await isDockerAvailable();
  if (!dockerReady) {
    throw new Error('Docker is not available — is the Docker daemon running?');
  }

  const timeoutSeconds =
    parseInt(process.env.DOCKER_TIMEOUT_SECONDS || '', 10) || DEFAULT_TIMEOUT_SECONDS;
  const diffBase64 = Buffer.from(diff).toString('base64');
  const script = buildTestScript(repoUrl, branch, diffBase64);

  return new Promise<DockerRunResult>((resolve) => {
    logger.info('Starting Docker test run', { repoUrl, branch, timeoutSeconds });

    const child = execFile(
      'docker',
      [
        'run',
        '--rm',
        '--network=host',
        '--memory=512m',
        '--cpus=1',
        '-e',
        'CI=true',
        '-e',
        'GITHUB_TOKEN',
        'node:20-slim',
        'bash',
        '-c',
        script,
      ],
      {
        timeout: timeoutSeconds * 1000,
        maxBuffer: MAX_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        const output = [stdout, stderr].filter(Boolean).join('\n');
        const exitCode = resolveExitCode(error);
        const timedOut = error?.killed === true;

        if (timedOut) {
          logger.warn('Docker test run timed out', { repoUrl, timeoutSeconds });
        }

        logger.info('Docker test run completed', {
          repoUrl,
          exit_code: exitCode,
          timed_out: timedOut,
          output_length: output.length,
        });

        const truncatedOutput = timedOut
          ? `[TIMED OUT after ${timeoutSeconds}s]\n${output.slice(0, MAX_OUTPUT_BYTES)}`
          : output.slice(0, MAX_OUTPUT_BYTES);

        resolve({
          tests_passed: exitCode === 0,
          output: truncatedOutput,
          exit_code: exitCode,
        });
      },
    );

    // backup kill in case node's timeout doesn't clean up properly
    const killTimer = setTimeout(
      () => {
        if (child.exitCode === null) {
          logger.warn('Docker test run exceeded kill grace period, sending SIGKILL', { repoUrl });
          child.kill('SIGKILL');
        }
      },
      (timeoutSeconds + KILL_GRACE_SECONDS) * 1000,
    );

    // .unref() so this doesn't keep the process alive
    killTimer.unref();
  });
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
