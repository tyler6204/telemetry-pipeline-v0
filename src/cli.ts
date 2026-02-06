#!/usr/bin/env tsx
/**
 * cli.ts — Telemetry Pipeline CLI
 *
 * Interactive command-line tool for the telemetry pipeline API.
 *
 * Usage:
 *   pnpm cli <command> [options]
 *
 * Commands:
 *   create   - Create a new trace
 *   events   - Add events from a JSON file
 *   import   - Import an OpenClaw session log (JSONL)
 *   demo     - Load a JSON fixture file (sample trace)
 *   qa       - One-shot create + finalize (+ optional wait) for real repo QA
 *   finalize - Finalize a trace with a diff
 *   status   - Get trace details with events & QA results
 *   list     - List all traces
 */

import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { convertSessionLog, extractSessionMeta, TraceEvent } from './utils/session-converter';

// MARK: ANSI Helpers

const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
};

function bold(s: string): string {
  return `${c.bold}${s}${c.reset}`;
}
function dim(s: string): string {
  return `${c.dim}${s}${c.reset}`;
}
function red(s: string): string {
  return `${c.red}${s}${c.reset}`;
}
function green(s: string): string {
  return `${c.green}${s}${c.reset}`;
}
function yellow(s: string): string {
  return `${c.yellow}${s}${c.reset}`;
}
function blue(s: string): string {
  return `${c.blue}${s}${c.reset}`;
}
function cyan(s: string): string {
  return `${c.cyan}${s}${c.reset}`;
}
function magenta(s: string): string {
  return `${c.magenta}${s}${c.reset}`;
}

// MARK: Arg Parsing Helpers

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function getPositional(args: string[], index: number): string | undefined {
  // Collect non-flag arguments
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      i++; // skip the value after the flag
      continue;
    }
    positionals.push(args[i]);
  }
  return positionals[index];
}

// MARK: API Client

const DEFAULT_SERVER = 'http://localhost:3000';

async function apiRequest(
  server: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const url = `${server}${path}`;
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(url, opts);
    const data = await res.json();
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(red(`\n✗ Failed to connect to ${server}`));
    console.error(dim(`  ${message}`));
    console.error(dim(`  Is the server running? Try: pnpm dev`));
    process.exit(1);
  }
}

// MARK: Commands

async function cmdCreate(args: string[], server: string): Promise<void> {
  const developer = getFlag(args, '--developer');
  const repo = getFlag(args, '--repo');
  const branch = getFlag(args, '--branch');
  const prNumber = getFlag(args, '--pr');
  const issueRef = getFlag(args, '--issue');

  if (!developer || !repo || !branch) {
    console.error(red('✗ Missing required flags'));
    console.error(
      `\n  Usage: ${bold('pnpm cli create')} --developer <id> --repo <url> --branch <name>`,
    );
    console.error(`\n  Options:`);
    console.error(`    --developer  ${dim('Developer identifier (required)')}`);
    console.error(`    --repo       ${dim('Repository URL (required)')}`);
    console.error(`    --branch     ${dim('Git branch name (required)')}`);
    console.error(`    --pr         ${dim('PR number (optional)')}`);
    console.error(`    --issue      ${dim('Issue reference (optional)')}`);
    process.exit(1);
  }

  const body: Record<string, unknown> = {
    developer_id: developer,
    repo_url: repo,
    branch,
  };
  if (prNumber) body.pr_number = parseInt(prNumber, 10);
  if (issueRef) body.issue_ref = issueRef;

  const { ok, data } = await apiRequest(server, 'POST', '/api/traces', body);
  const d = data as Record<string, unknown>;

  if (!ok) {
    console.error(red(`✗ Failed to create trace`));
    console.error(dim(`  ${JSON.stringify(d)}`));
    process.exit(1);
  }

  console.log(green('✓ Trace created'));
  console.log(`  ${bold('ID:')}     ${cyan(d.id as string)}`);
  console.log(`  ${bold('Status:')} ${d.status}`);
  console.log(`  ${bold('Time:')}   ${d.created_at}`);
}

async function cmdEvents(args: string[], server: string): Promise<void> {
  const traceId = getPositional(args, 0);
  const filePath = getFlag(args, '--file');

  if (!traceId || !filePath) {
    console.error(red('✗ Missing required arguments'));
    console.error(`\n  Usage: ${bold('pnpm cli events')} <trace-id> --file <path-to-events.json>`);
    process.exit(1);
  }

  if (!fs.existsSync(filePath)) {
    console.error(red(`✗ File not found: ${filePath}`));
    process.exit(1);
  }

  const raw = fs.readFileSync(filePath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(red('✗ Invalid JSON file'));
    process.exit(1);
  }

  // Support both { events: [...] } and [...] formats
  let events: unknown[];
  if (Array.isArray(parsed)) {
    events = parsed;
  } else if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'events' in parsed &&
    Array.isArray((parsed as Record<string, unknown>).events)
  ) {
    events = (parsed as Record<string, unknown>).events as unknown[];
  } else {
    console.error(red('✗ Expected JSON array or { events: [...] }'));
    process.exit(1);
  }

  console.log(dim(`Sending ${events.length} events to trace ${traceId}...`));

  const { ok, data } = await apiRequest(server, 'POST', `/api/traces/${traceId}/events`, {
    events,
  });
  const d = data as Record<string, unknown>;

  if (!ok) {
    console.error(red(`✗ Failed to add events`));
    console.error(dim(`  ${JSON.stringify(d)}`));
    process.exit(1);
  }

  console.log(green(`✓ ${d.events_added} events added to trace ${traceId}`));
}

async function cmdImport(args: string[], server: string): Promise<void> {
  const filePath = getPositional(args, 0);

  if (!filePath) {
    console.error(red('✗ Missing session log path'));
    console.error(`\n  Usage: ${bold('pnpm cli import')} <path-to-session.jsonl> [--server <url>]`);
    process.exit(1);
  }

  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    console.error(red(`✗ File not found: ${resolved}`));
    process.exit(1);
  }

  // Step 1: Extract metadata
  console.log(bold('\n📦 Importing OpenClaw session log'));
  console.log(dim(`   ${resolved}\n`));

  const meta = extractSessionMeta(resolved);
  console.log(`${cyan('→')} Extracting session metadata...`);
  if (meta.session_id) console.log(`  Session: ${dim(meta.session_id)}`);
  if (meta.cwd) console.log(`  CWD:     ${dim(meta.cwd)}`);

  // Step 2: Convert events
  console.log(`${cyan('→')} Converting session log to trace events...`);
  const input: Readable = fs.createReadStream(resolved, { encoding: 'utf-8' });
  const events: TraceEvent[] = await convertSessionLog(input);

  const reasoning = events.filter((e) => e.type === 'reasoning').length;
  const commands = events.filter((e) => e.type === 'terminal_command').length;
  const edits = events.filter((e) => e.type === 'code_edit').length;

  console.log(green(`  ✓ ${events.length} events converted`));
  console.log(
    `    ${magenta(`${reasoning} reasoning`)} · ${blue(`${commands} commands`)} · ${yellow(`${edits} edits`)}`,
  );

  // Step 3: Create trace
  console.log(`\n${cyan('→')} Creating trace...`);

  // Derive trace metadata from session
  // If cwd is a local path, convert to file:// URL so it passes URL validation
  let repoUrl = 'https://github.com/unknown/repo';
  if (meta.cwd) {
    try {
      new URL(meta.cwd);
      repoUrl = meta.cwd; // already a valid URL
    } catch {
      // Local path – wrap as file:// URL
      repoUrl = `file://${meta.cwd}`;
    }
  }
  const branchName = meta.session_id
    ? `session/${meta.session_id.slice(0, 8)}`
    : `import/${Date.now()}`;
  const developerName = 'openclaw-import';

  const createBody = {
    developer_id: developerName,
    repo_url: repoUrl,
    branch: branchName,
  };

  const createRes = await apiRequest(server, 'POST', '/api/traces', createBody);
  const createData = createRes.data as Record<string, unknown>;

  if (!createRes.ok) {
    console.error(red('✗ Failed to create trace'));
    console.error(dim(`  ${JSON.stringify(createData)}`));
    process.exit(1);
  }

  const traceId = createData.id as string;
  console.log(green(`  ✓ Trace ${cyan(traceId)}`));

  // Step 4: Submit events in batches
  const BATCH_SIZE = 50;
  const totalBatches = Math.ceil(events.length / BATCH_SIZE);

  console.log(
    `\n${cyan('→')} Submitting events (${totalBatches} batch${totalBatches === 1 ? '' : 'es'})...`,
  );

  let totalAdded = 0;
  for (let i = 0; i < events.length; i += BATCH_SIZE) {
    const batch = events.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;

    const batchRes = await apiRequest(server, 'POST', `/api/traces/${traceId}/events`, {
      events: batch,
    });
    const batchData = batchRes.data as Record<string, unknown>;

    if (!batchRes.ok) {
      console.error(red(`  ✗ Batch ${batchNum} failed`));
      console.error(dim(`    ${JSON.stringify(batchData)}`));
      process.exit(1);
    }

    totalAdded += batchData.events_added as number;
    const progress = Math.round((totalAdded / events.length) * 100);
    const bar = progressBar(progress, 20);
    process.stdout.write(`\r  ${bar} ${progress}% (${totalAdded}/${events.length})`);
  }
  console.log(green(`\n  ✓ ${totalAdded} events submitted`));

  // Step 5: Finalize with summary
  console.log(`\n${cyan('→')} Finalizing trace...`);

  const summary = [
    `OpenClaw session import`,
    meta.session_id ? `Session: ${meta.session_id}` : null,
    meta.started_at ? `Started: ${meta.started_at}` : null,
    `Events: ${events.length} total (${reasoning} reasoning, ${commands} commands, ${edits} edits)`,
  ]
    .filter(Boolean)
    .join('\n');

  const finalizeRes = await apiRequest(server, 'POST', `/api/traces/${traceId}/finalize`, {
    final_diff: summary,
  });
  const finalizeData = finalizeRes.data as Record<string, unknown>;

  if (!finalizeRes.ok) {
    console.error(red('✗ Failed to finalize trace'));
    console.error(dim(`  ${JSON.stringify(finalizeData)}`));
    process.exit(1);
  }

  console.log(green('  ✓ Trace finalized'));

  // Done!
  console.log(`\n${green(bold('✓ Import complete!'))}`);
  console.log(`  Trace ID: ${cyan(traceId)}`);
  console.log(`  Events:   ${events.length}`);
  console.log(`  Status:   finalized`);
  console.log(`\n  View:     ${dim(`pnpm cli status ${traceId}`)}`);
}

// MARK: Demo Command

interface FixtureTrace {
  developer_id: string;
  repo_url: string;
  branch: string;
  pr_number?: number;
  issue_ref?: string;
}

interface FixtureEvent {
  type: string;
  timestamp: string;
  data: Record<string, unknown>;
}

interface FixtureFile {
  trace: FixtureTrace;
  events: FixtureEvent[];
  final_diff?: string;
}

async function cmdDemo(args: string[], server: string): Promise<void> {
  const filePath = getPositional(args, 0);

  if (!filePath) {
    console.error(red('✗ Missing fixture file path'));
    console.error(`\n  Usage: ${bold('pnpm cli demo')} <path-to-fixture.json>`);
    console.error(dim(`\n  Example: pnpm cli demo tests/fixtures/expert-trace.json`));
    process.exit(1);
  }

  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    console.error(red(`✗ File not found: ${resolved}`));
    process.exit(1);
  }

  // read and parse the fixture
  let fixture: FixtureFile;
  try {
    const raw = fs.readFileSync(resolved, 'utf-8');
    fixture = JSON.parse(raw) as FixtureFile;
  } catch {
    console.error(red('✗ Failed to parse fixture file — expected valid JSON'));
    process.exit(1);
  }

  if (!fixture.trace || !fixture.events) {
    console.error(red('✗ Fixture must have "trace" and "events" fields'));
    process.exit(1);
  }

  const fileName = path.basename(resolved);
  console.log(bold(`\n🎬 Loading demo fixture`));
  console.log(dim(`   ${resolved}\n`));

  // step 1: create the trace from fixture metadata
  console.log(`${cyan('→')} Creating trace...`);

  const createBody: Record<string, unknown> = {
    developer_id: fixture.trace.developer_id,
    repo_url: fixture.trace.repo_url,
    branch: fixture.trace.branch,
  };
  if (fixture.trace.pr_number) createBody.pr_number = fixture.trace.pr_number;
  if (fixture.trace.issue_ref) createBody.issue_ref = fixture.trace.issue_ref;

  const createRes = await apiRequest(server, 'POST', '/api/traces', createBody);
  const createData = createRes.data as Record<string, unknown>;

  if (!createRes.ok) {
    console.error(red('✗ Failed to create trace'));
    console.error(dim(`  ${JSON.stringify(createData)}`));
    process.exit(1);
  }

  const traceId = createData.id as string;
  console.log(green(`  ✓ Trace ${cyan(traceId)}`));
  console.log(`    ${dim(`dev: ${fixture.trace.developer_id} · branch: ${fixture.trace.branch}`)}`);

  // step 2: count event types for the summary
  const byType: Record<string, number> = {};
  for (const e of fixture.events) {
    byType[e.type] = (byType[e.type] || 0) + 1;
  }

  const typeSummary = Object.entries(byType)
    .map(([type, count]) => `${count} ${type}`)
    .join(' · ');
  console.log(`    ${dim(`${fixture.events.length} events (${typeSummary})`)}`);

  // step 3: send events in batches of 50
  const BATCH_SIZE = 50;
  const totalBatches = Math.ceil(fixture.events.length / BATCH_SIZE);

  console.log(
    `\n${cyan('→')} Submitting events (${totalBatches} batch${totalBatches === 1 ? '' : 'es'})...`,
  );

  let totalAdded = 0;
  for (let i = 0; i < fixture.events.length; i += BATCH_SIZE) {
    const batch = fixture.events.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;

    const batchRes = await apiRequest(server, 'POST', `/api/traces/${traceId}/events`, {
      events: batch,
    });
    const batchData = batchRes.data as Record<string, unknown>;

    if (!batchRes.ok) {
      console.error(red(`  ✗ Batch ${batchNum} failed`));
      console.error(dim(`    ${JSON.stringify(batchData)}`));
      process.exit(1);
    }

    totalAdded += batchData.events_added as number;
    const progress = Math.round((totalAdded / fixture.events.length) * 100);
    const bar = progressBar(progress, 20);
    process.stdout.write(`\r  ${bar} ${progress}% (${totalAdded}/${fixture.events.length})`);
  }
  console.log(green(`\n  ✓ ${totalAdded} events submitted`));

  // step 4: finalize — use the fixture's final_diff if it has one, otherwise generate a summary
  console.log(`\n${cyan('→')} Finalizing trace...`);

  const finalDiff =
    fixture.final_diff ||
    [
      `Demo fixture: ${fileName}`,
      `Developer: ${fixture.trace.developer_id}`,
      `Events: ${fixture.events.length} total (${typeSummary})`,
    ].join('\n');

  const finalizeRes = await apiRequest(server, 'POST', `/api/traces/${traceId}/finalize`, {
    final_diff: finalDiff,
  });
  const finalizeData = finalizeRes.data as Record<string, unknown>;

  if (!finalizeRes.ok) {
    console.error(red('✗ Failed to finalize trace'));
    console.error(dim(`  ${JSON.stringify(finalizeData)}`));
    process.exit(1);
  }

  console.log(green('  ✓ Trace finalized'));

  // done!
  console.log(`\n${green(bold('✓ Demo loaded!'))}`);
  console.log(`  Trace ID: ${cyan(traceId)}`);
  console.log(`  Events:   ${fixture.events.length}`);
  console.log(`  Status:   finalized`);
  console.log(`\n  View:     ${dim(`pnpm cli status ${traceId}`)}`);
}

async function cmdFinalize(args: string[], server: string): Promise<void> {
  const traceId = getPositional(args, 0);
  const diffInline = getFlag(args, '--diff');
  const diffFile = getFlag(args, '--diff-file');

  if (!traceId) {
    console.error(red('✗ Missing trace ID'));
    console.error(
      `\n  Usage: ${bold('pnpm cli finalize')} <trace-id> --diff "..." | --diff-file <path>`,
    );
    process.exit(1);
  }

  let finalDiff: string;
  if (diffInline) {
    finalDiff = diffInline;
  } else if (diffFile) {
    if (!fs.existsSync(diffFile)) {
      console.error(red(`✗ File not found: ${diffFile}`));
      process.exit(1);
    }
    finalDiff = fs.readFileSync(diffFile, 'utf-8');
  } else {
    console.error(red('✗ Provide --diff or --diff-file'));
    console.error(
      `\n  Usage: ${bold('pnpm cli finalize')} <trace-id> --diff "..." | --diff-file <path>`,
    );
    process.exit(1);
  }

  const prNumber = getFlag(args, '--pr');
  const body: Record<string, unknown> = { final_diff: finalDiff };
  if (prNumber) body.pr_number = parseInt(prNumber, 10);

  const { ok, data } = await apiRequest(server, 'POST', `/api/traces/${traceId}/finalize`, body);
  const d = data as Record<string, unknown>;

  if (!ok) {
    console.error(red('✗ Failed to finalize trace'));
    console.error(dim(`  ${JSON.stringify(d)}`));
    process.exit(1);
  }

  console.log(green('✓ Trace finalized'));
  console.log(`  ${bold('ID:')}       ${cyan(traceId)}`);
  console.log(`  ${bold('Status:')}   ${d.status}`);
  console.log(`  ${bold('Time:')}     ${d.finalized_at}`);
  console.log(`  ${bold('Message:')}  ${d.message}`);
}

async function cmdQa(args: string[], server: string): Promise<void> {
  const repo = getFlag(args, '--repo');
  const branch = getFlag(args, '--branch');
  const developer = getFlag(args, '--developer') || 'qa-smoke';
  const issueRef = getFlag(args, '--issue');
  const prNumber = getFlag(args, '--pr');
  const diffInline = getFlag(args, '--diff');
  const diffFile = getFlag(args, '--diff-file');
  const waitForResult = hasFlag(args, '--wait');
  const timeoutRaw = getFlag(args, '--timeout') || '120';
  const timeoutSeconds = parseInt(timeoutRaw, 10);

  if (!repo || !branch || (!diffInline && !diffFile)) {
    console.error(red('✗ Missing required flags'));
    console.error(
      `\n  Usage: ${bold('pnpm cli qa')} --repo <url> --branch <name> --diff "..." | --diff-file <path> [--wait]`,
    );
    console.error(`\n  Options:`);
    console.error(`    --repo       ${dim('Repository URL (required)')}`);
    console.error(`    --branch     ${dim('Git branch name (required)')}`);
    console.error(`    --diff       ${dim('Inline unified diff text')}`);
    console.error(`    --diff-file  ${dim('Path to unified diff file')}`);
    console.error(`    --developer  ${dim(`Developer identifier (default: ${developer})`)}`);
    console.error(`    --pr         ${dim('PR number (optional)')}`);
    console.error(`    --issue      ${dim('Issue reference (optional)')}`);
    console.error(`    --wait       ${dim('Poll until QA completes')}`);
    console.error(`    --timeout    ${dim('Wait timeout in seconds (default: 120)')}`);
    process.exit(1);
  }

  if (diffInline && diffFile) {
    console.error(red('✗ Use either --diff or --diff-file, not both'));
    process.exit(1);
  }

  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    console.error(red('✗ --timeout must be a positive integer'));
    process.exit(1);
  }

  let finalDiff: string;
  if (diffInline) {
    finalDiff = diffInline;
  } else {
    if (!fs.existsSync(diffFile!)) {
      console.error(red(`✗ File not found: ${diffFile}`));
      process.exit(1);
    }
    finalDiff = fs.readFileSync(diffFile!, 'utf-8');
  }

  console.log(bold('\n🧪 Running one-shot QA trace'));
  console.log(dim(`   repo: ${repo}`));
  console.log(dim(`   branch: ${branch}`));

  // Step 1: create trace
  const createBody: Record<string, unknown> = {
    developer_id: developer,
    repo_url: repo,
    branch,
  };
  if (prNumber) createBody.pr_number = parseInt(prNumber, 10);
  if (issueRef) createBody.issue_ref = issueRef;

  const createRes = await apiRequest(server, 'POST', '/api/traces', createBody);
  const createData = createRes.data as Record<string, unknown>;
  if (!createRes.ok) {
    console.error(red('✗ Failed to create trace'));
    console.error(dim(`  ${JSON.stringify(createData)}`));
    process.exit(1);
  }

  const traceId = createData.id as string;
  console.log(green(`  ✓ Trace ${cyan(traceId)} created`));

  // Step 2: finalize (triggers QA)
  const finalizeBody: Record<string, unknown> = { final_diff: finalDiff };
  if (prNumber) finalizeBody.pr_number = parseInt(prNumber, 10);

  const finalizeRes = await apiRequest(
    server,
    'POST',
    `/api/traces/${traceId}/finalize`,
    finalizeBody,
  );
  const finalizeData = finalizeRes.data as Record<string, unknown>;
  if (!finalizeRes.ok) {
    console.error(red('✗ Failed to finalize trace'));
    console.error(dim(`  ${JSON.stringify(finalizeData)}`));
    process.exit(1);
  }

  console.log(green('  ✓ Trace finalized, QA started'));

  if (!waitForResult) {
    console.log(`\n  View: ${dim(`pnpm cli status ${traceId}`)}`);
    return;
  }

  console.log(`\n${cyan('→')} Waiting for QA completion (timeout: ${timeoutSeconds}s)...`);
  const start = Date.now();
  while (Date.now() - start < timeoutSeconds * 1000) {
    const res = await apiRequest(server, 'GET', `/api/traces/${traceId}`);
    const data = res.data as Record<string, unknown>;
    if (!res.ok) {
      console.error(red('✗ Failed while polling trace status'));
      console.error(dim(`  ${JSON.stringify(data)}`));
      process.exit(1);
    }

    const status = String(data.status || 'unknown');
    const elapsed = Math.floor((Date.now() - start) / 1000);
    process.stdout.write(`\r  ${dim(`status=${status} (${elapsed}s elapsed)`)}`);

    if (status === 'completed' || status === 'failed') {
      process.stdout.write('\n');
      await cmdStatus([traceId], server);
      return;
    }

    await sleep(1500);
  }

  process.stdout.write('\n');
  console.error(yellow(`⚠ Timed out after ${timeoutSeconds}s while waiting for QA`));
  console.log(`  Trace ID: ${cyan(traceId)}`);
  console.log(`  View:     ${dim(`pnpm cli status ${traceId}`)}`);
}

async function cmdStatus(args: string[], server: string): Promise<void> {
  const traceId = getPositional(args, 0);

  if (!traceId) {
    console.error(red('✗ Missing trace ID'));
    console.error(`\n  Usage: ${bold('pnpm cli status')} <trace-id>`);
    process.exit(1);
  }

  const { ok, data } = await apiRequest(server, 'GET', `/api/traces/${traceId}`);

  if (!ok) {
    const d = data as Record<string, unknown>;
    console.error(red(`✗ ${d.error || 'Failed to fetch trace'}`));
    process.exit(1);
  }

  const trace = data as Record<string, unknown>;
  const events = (trace.events || []) as Array<Record<string, unknown>>;
  const qa = trace.qa_result as Record<string, unknown> | null;

  // Header
  console.log(`\n${bold('═══ Trace Details ═══')}\n`);
  console.log(`  ${bold('ID:')}         ${cyan(trace.id as string)}`);
  console.log(`  ${bold('Developer:')}  ${trace.developer_id}`);
  console.log(`  ${bold('Repo:')}       ${trace.repo_url}`);
  console.log(`  ${bold('Branch:')}     ${trace.branch}`);
  console.log(`  ${bold('Status:')}     ${statusColor(trace.status as string)}`);
  console.log(`  ${bold('Created:')}    ${trace.created_at}`);
  if (trace.finalized_at) {
    console.log(`  ${bold('Finalized:')}  ${trace.finalized_at}`);
  }
  if (trace.pr_number) {
    console.log(`  ${bold('PR:')}         #${trace.pr_number}`);
  }
  if (trace.issue_ref) {
    console.log(`  ${bold('Issue:')}      ${trace.issue_ref}`);
  }

  // Events summary
  if (events.length > 0) {
    console.log(`\n${bold('── Events')} ${dim(`(${events.length} total)`)}\n`);

    const byType: Record<string, number> = {};
    for (const e of events) {
      const t = e.type as string;
      byType[t] = (byType[t] || 0) + 1;
    }

    for (const [type, count] of Object.entries(byType)) {
      console.log(`  ${eventTypeIcon(type)} ${type}: ${bold(String(count))}`);
    }

    // Show last 5 events
    console.log(`\n  ${dim('Last 5 events:')}`);
    const recent = events.slice(-5);
    for (const e of recent) {
      const eventData = e.data as Record<string, unknown>;
      const preview = eventPreview(e.type as string, eventData);
      console.log(`  ${dim(`#${e.sequence}`)} ${eventTypeIcon(e.type as string)} ${preview}`);
    }
    if (events.length > 5) {
      console.log(dim(`  ... and ${events.length - 5} more`));
    }
  } else {
    console.log(`\n  ${dim('No events recorded')}`);
  }

  // QA Results
  if (qa) {
    console.log(`\n${bold('── QA Results')}\n`);

    if (qa.tests_passed !== null && qa.tests_passed !== undefined) {
      const passed = qa.tests_passed as boolean;
      console.log(`  ${bold('Tests:'.padEnd(14))} ${passed ? green('✓ PASSED') : red('✗ FAILED')}`);
    }

    if (qa.reasoning_score !== null && qa.reasoning_score !== undefined) {
      console.log(`  ${bold('Reasoning:'.padEnd(14))} ${scoreBar(qa.reasoning_score as number)}`);
    }
    if (qa.methodology_score !== null && qa.methodology_score !== undefined) {
      console.log(
        `  ${bold('Methodology:'.padEnd(14))} ${scoreBar(qa.methodology_score as number)}`,
      );
    }
    if (qa.code_quality_score !== null && qa.code_quality_score !== undefined) {
      console.log(
        `  ${bold('Code Quality:'.padEnd(14))} ${scoreBar(qa.code_quality_score as number)}`,
      );
    }
    if (qa.overall_score !== null && qa.overall_score !== undefined) {
      console.log(`  ${bold('Overall:'.padEnd(14))} ${scoreBar(qa.overall_score as number)}`);
    }

    // show individual judge results if we have em
    const judges = qa.judge_results as Array<Record<string, unknown>> | null;
    if (judges && judges.length > 1) {
      console.log(`\n  ${bold('── Individual Judge Scores')}\n`);
      for (const judge of judges) {
        const modelName = (judge.model as string).split('/').pop() || judge.model;
        console.log(`    ${cyan(String(modelName))}`);
        console.log(`      Reasoning:    ${scoreBar(judge.reasoning_score as number)}`);
        console.log(`      Methodology:  ${scoreBar(judge.methodology_score as number)}`);
        console.log(`      Code Quality: ${scoreBar(judge.code_quality_score as number)}`);
        console.log(`      Overall:      ${scoreBar(judge.overall_score as number)}`);
      }
    }

    if (qa.evaluation_summary) {
      console.log(`\n  ${bold('Summary:')}`);
      const lines = (qa.evaluation_summary as string).split('\n');
      for (const line of lines) {
        console.log(`  ${dim(line)}`);
      }
    }
  } else {
    console.log(`\n  ${dim('No QA results yet')}`);
  }

  console.log();
}

async function cmdList(_args: string[], server: string): Promise<void> {
  const { ok, data } = await apiRequest(server, 'GET', '/api/traces');

  if (!ok) {
    const d = data as Record<string, unknown>;
    console.error(red(`✗ ${d.error || 'Failed to list traces'}`));
    process.exit(1);
  }

  const d = data as Record<string, unknown>;
  const traces = (d.traces || []) as Array<Record<string, unknown>>;
  const total = d.total as number;

  if (traces.length === 0) {
    console.log(dim('\nNo traces found.\n'));
    return;
  }

  console.log(`\n${bold('Traces')} ${dim(`(${total} total)`)}\n`);

  // Table header
  const idWidth = 8;
  console.log(
    `  ${dim('ID'.padEnd(idWidth))}  ${dim('Status'.padEnd(12))}  ${dim('Developer'.padEnd(16))}  ${dim('Branch'.padEnd(24))}  ${dim('Created')}`,
  );
  console.log(dim('  ' + '─'.repeat(90)));

  for (const t of traces) {
    const id = (t.id as string).slice(0, idWidth);
    const status = statusColor((t.status as string).padEnd(12));
    const dev = ((t.developer_id as string) || '').slice(0, 16).padEnd(16);
    const branch = ((t.branch as string) || '').slice(0, 24).padEnd(24);
    const created = formatTimestamp(t.created_at as string);

    console.log(`  ${cyan(id)}  ${status}  ${dev}  ${branch}  ${dim(created)}`);
  }

  console.log();
}

// MARK: Display Helpers

function statusColor(status: string): string {
  const s = status.trim();
  switch (s) {
    case 'active':
      return green(status);
    case 'finalized':
      return blue(status);
    case 'qa_running':
      return yellow(status);
    case 'completed':
      return magenta(status);
    case 'failed':
      return red(status);
    default:
      return status;
  }
}

function eventTypeIcon(type: string): string {
  switch (type) {
    case 'code_edit':
      return yellow('✎');
    case 'terminal_command':
      return blue('$');
    case 'reasoning':
      return magenta('💭');
    case 'annotation':
      return cyan('📝');
    default:
      return '·';
  }
}

function eventPreview(type: string, data: Record<string, unknown>): string {
  switch (type) {
    case 'code_edit':
      return dim((data.file_path as string) || 'unknown file');
    case 'terminal_command': {
      const cmd = (data.command as string) || '';
      return dim(cmd.length > 60 ? cmd.slice(0, 60) + '…' : cmd);
    }
    case 'reasoning': {
      const thought = (data.thought as string) || '';
      return dim(thought.length > 60 ? thought.slice(0, 60) + '…' : thought);
    }
    case 'annotation': {
      const content = (data.content as string) || '';
      return dim(content.length > 60 ? content.slice(0, 60) + '…' : content);
    }
    default:
      return dim('...');
  }
}

function scoreBar(score: number): string {
  // 20-char bar for 1-100 scale — each block = 5 points
  const barWidth = 20;
  const filled = Math.round((score / 100) * barWidth);
  const empty = barWidth - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const color = score >= 70 ? green : score >= 45 ? yellow : red;
  return `${color(bar)} ${bold(score.toFixed(1))}/100`;
}

function progressBar(pct: number, width: number): string {
  const filled = Math.round((pct / 100) * width);
  const empty = width - filled;
  return `${green('█'.repeat(filled))}${dim('░'.repeat(empty))}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatTimestamp(ts: string): string {
  try {
    const d = new Date(ts);
    return d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return ts;
  }
}

// MARK: Help

function showHelp(): void {
  console.log(`
${bold('Telemetry Pipeline CLI')}

${bold('USAGE')}
  pnpm cli <command> [options]

${bold('COMMANDS')}
  ${green('create')}    Create a new trace
              ${dim('--developer <id> --repo <url> --branch <name> [--pr <n>] [--issue <ref>]')}

  ${green('events')}    Add events from a JSON file
              ${dim('<trace-id> --file <path-to-events.json>')}

  ${green('import')}    Import an OpenClaw session log (the killer feature ⚡)
              ${dim('<path-to-session.jsonl>')}

  ${green('demo')}      Load a sample trace from a JSON fixture
              ${dim('<path-to-fixture.json>')}

  ${green('qa')}        One-shot real repo QA run (create + finalize)
              ${dim('--repo <url> --branch <name> --diff-file <path> [--wait]')}

  ${green('finalize')}  Finalize a trace with a diff
              ${dim('<trace-id> --diff "..." | --diff-file <path> [--pr <n>]')}

  ${green('status')}    Get trace details, events & QA results
              ${dim('<trace-id>')}

  ${green('list')}      List all traces

${bold('GLOBAL OPTIONS')}
  --server <url>  API server URL (default: ${dim(DEFAULT_SERVER)})
  --help, -h      Show this help message

${bold('EXAMPLES')}
  ${dim('# Create a trace and capture its ID')}
  pnpm cli create --developer tyler --repo https://github.com/test/repo --branch fix/bug-123

  ${dim('# Import a session log')}
  pnpm cli import ./session.jsonl

  ${dim('# Load a demo fixture')}
  pnpm cli demo tests/fixtures/expert-trace.json

  ${dim('# One-shot QA against a real repo/branch')}
  pnpm cli qa --repo https://github.com/org/repo --branch fix/bug-123 --diff-file ./patch.diff --wait

  ${dim('# Check trace status')}
  pnpm cli status <trace-id>
`);
}

// MARK: Main

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);

  if (rawArgs.length === 0 || hasFlag(rawArgs, '--help') || hasFlag(rawArgs, '-h')) {
    showHelp();
    process.exit(0);
  }

  const command = rawArgs[0];
  const commandArgs = rawArgs.slice(1);
  const server = getFlag(rawArgs, '--server') || DEFAULT_SERVER;

  // Remove --server from command args so it doesn't confuse positional parsing
  const cleanArgs = commandArgs.filter((_, i) => {
    if (commandArgs[i] === '--server') return false;
    if (i > 0 && commandArgs[i - 1] === '--server') return false;
    return true;
  });

  switch (command) {
    case 'create':
      await cmdCreate(cleanArgs, server);
      break;
    case 'events':
      await cmdEvents(cleanArgs, server);
      break;
    case 'import':
      await cmdImport(cleanArgs, server);
      break;
    case 'demo':
      await cmdDemo(cleanArgs, server);
      break;
    case 'qa':
      await cmdQa(cleanArgs, server);
      break;
    case 'finalize':
      await cmdFinalize(cleanArgs, server);
      break;
    case 'status':
      await cmdStatus(cleanArgs, server);
      break;
    case 'list':
      await cmdList(cleanArgs, server);
      break;
    default:
      console.error(red(`✗ Unknown command: ${command}`));
      showHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(red(`\n✗ Fatal error: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
