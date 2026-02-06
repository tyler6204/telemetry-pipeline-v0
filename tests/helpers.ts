import http from 'http';
import { initDb, closeDb } from '../src/db';
import { app } from '../src/index';
import path from 'path';
import fs from 'fs';
import { AddressInfo } from 'net';

export interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
}

/** server + port + db path for one test file. each file gets its own so they run in parallel */
export interface TestContext {
  server: http.Server;
  port: number;
  dbPath: string;
}

/** makes an http request with a JSON body and parses the response */
export function request(
  port: number,
  method: string,
  urlPath: string,
  body?: Record<string, unknown> | unknown[],
): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: string) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 500, body: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode || 500, body: { raw } });
          }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** sends a raw string body — for testing malformed JSON handling */
export function requestRaw(
  port: number,
  method: string,
  urlPath: string,
  rawBody: string,
  contentType = 'application/json',
): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': contentType,
          'Content-Length': Buffer.byteLength(rawBody),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: string) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 500, body: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode || 500, body: { raw } });
          }
        });
      },
    );
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

/** creates a test context with a unique db path so parallel test files never collide */
export function setupTestServer(label: string): TestContext {
  const dbPath = path.join(
    __dirname,
    '..',
    'data',
    `test-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`,
  );
  const ctx: TestContext = { server: null as unknown as http.Server, port: 0, dbPath };
  return ctx;
}

/** boots the server with QA disabled so tests don't need docker or openrouter */
export async function startServer(ctx: TestContext): Promise<void> {
  const dbDir = path.dirname(ctx.dbPath);
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
  if (fs.existsSync(ctx.dbPath)) fs.unlinkSync(ctx.dbPath);

  process.env.ENABLE_DOCKER_RUNNER = 'false';
  process.env.ENABLE_LLM_JUDGE = 'false';
  process.env.DATABASE_PATH = ctx.dbPath;

  initDb(ctx.dbPath);

  return new Promise<void>((resolve) => {
    ctx.server = app.listen(0, () => {
      ctx.port = (ctx.server.address() as AddressInfo).port;
      resolve();
    });
  });
}

/** shuts everything down and cleans up the temp db files */
export async function stopServer(ctx: TestContext): Promise<void> {
  return new Promise<void>((resolve) => {
    closeDb();
    if (ctx.server) {
      ctx.server.close(() => resolve());
    } else {
      resolve();
    }
    try {
      if (fs.existsSync(ctx.dbPath)) fs.unlinkSync(ctx.dbPath);
      for (const suffix of ['-wal', '-shm']) {
        const p = ctx.dbPath + suffix;
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    } catch {
      // ignore cleanup errors
    }
  });
}

const DEFAULT_TRACE = {
  developer_id: 'dev-test',
  repo_url: 'https://github.com/test/repo',
  branch: 'main',
};

/** creates a trace and returns its id — throws if something goes wrong */
export async function createTestTrace(
  port: number,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await request(port, 'POST', '/api/traces', {
    ...DEFAULT_TRACE,
    ...overrides,
  });
  if (res.status !== 201) {
    throw new Error(`Failed to create trace: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.id as string;
}

export async function addEvents(
  port: number,
  traceId: string,
  events: Array<{ type: string; data: Record<string, unknown>; timestamp?: string }>,
): Promise<ApiResponse> {
  return request(port, 'POST', `/api/traces/${traceId}/events`, { events });
}

export async function finalizeTrace(
  port: number,
  traceId: string,
  body: Record<string, unknown> = { final_diff: '--- a/f\n+++ b/f\n-old\n+new' },
): Promise<ApiResponse> {
  return request(port, 'POST', `/api/traces/${traceId}/finalize`, body);
}
