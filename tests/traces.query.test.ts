import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TestContext,
  setupTestServer,
  startServer,
  stopServer,
  request,
  createTestTrace,
  addEvents,
} from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('query');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('GET /api/traces - List Traces', () => {
  it('returns empty list when no traces exist', async () => {
    const res = await api('GET', '/api/traces');

    expect(res.status).toBe(200);
    expect(res.body.traces).toEqual([]);
    expect(res.body.count).toBe(0);
    expect(res.body.total).toBe(0);
  });

  it('returns all created traces', async () => {
    await createTestTrace(ctx.port, { developer_id: 'dev-a' });
    await createTestTrace(ctx.port, { developer_id: 'dev-b' });

    const res = await api('GET', '/api/traces');

    expect(res.status).toBe(200);
    expect((res.body.traces as unknown[]).length).toBe(2);
    expect(res.body.count).toBe(2);
    expect(res.body.total).toBe(2);
  });

  it('returns traces in descending created_at order', async () => {
    const res = await api('GET', '/api/traces');
    const traces = res.body.traces as Array<{ created_at: string }>;

    for (let i = 1; i < traces.length; i++) {
      expect(traces[i - 1].created_at >= traces[i].created_at).toBe(true);
    }
  });

  it('response includes limit and offset metadata', async () => {
    const res = await api('GET', '/api/traces');

    expect(res.body).toHaveProperty('limit');
    expect(res.body).toHaveProperty('offset');
    expect(res.body.limit).toBe(50);
    expect(res.body.offset).toBe(0);
  });
});

describe('GET /api/traces - Pagination', () => {
  // 2 from the block above + 3 more = 5 total
  beforeAll(async () => {
    await createTestTrace(ctx.port, { developer_id: 'dev-c' });
    await createTestTrace(ctx.port, { developer_id: 'dev-d' });
    await createTestTrace(ctx.port, { developer_id: 'dev-e' });
  });

  it('limit restricts the number of returned traces', async () => {
    const res = await api('GET', '/api/traces?limit=2');

    expect(res.status).toBe(200);
    expect((res.body.traces as unknown[]).length).toBe(2);
    expect(res.body.count).toBe(2);
    expect(res.body.total).toBe(5);
    expect(res.body.limit).toBe(2);
  });

  it('offset skips the specified number of traces', async () => {
    const allRes = await api('GET', '/api/traces?limit=200');
    const all = allRes.body.traces as Array<{ id: string }>;

    const res = await api('GET', '/api/traces?offset=2');
    const offsetTraces = res.body.traces as Array<{ id: string }>;

    expect(res.status).toBe(200);
    expect(offsetTraces.length).toBe(3);
    expect(res.body.offset).toBe(2);
    expect(offsetTraces[0].id).toBe(all[2].id);
  });

  it('limit + offset work together for page 2', async () => {
    const allRes = await api('GET', '/api/traces?limit=200');
    const all = allRes.body.traces as Array<{ id: string }>;

    const res = await api('GET', '/api/traces?limit=2&offset=2');
    const page = res.body.traces as Array<{ id: string }>;

    expect(res.status).toBe(200);
    expect(page.length).toBe(2);
    expect(page[0].id).toBe(all[2].id);
    expect(page[1].id).toBe(all[3].id);
    expect(res.body.total).toBe(5);
  });

  it('offset beyond total returns empty list', async () => {
    const res = await api('GET', '/api/traces?offset=100');

    expect(res.status).toBe(200);
    expect(res.body.traces).toEqual([]);
    expect(res.body.count).toBe(0);
    expect(res.body.total).toBe(5);
  });

  it('limit=0 falls back to default (0 is falsy)', async () => {
    const res = await api('GET', '/api/traces?limit=0');

    expect(res.status).toBe(200);
    // 0 is falsy so || 50 kicks in
    expect(res.body.limit).toBe(50);
  });

  it('limit above 200 is clamped to 200 (maximum)', async () => {
    const res = await api('GET', '/api/traces?limit=999');

    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(200);
  });

  it('negative offset is clamped to 0', async () => {
    const res = await api('GET', '/api/traces?offset=-5');

    expect(res.status).toBe(200);
    expect(res.body.offset).toBe(0);
    expect((res.body.traces as unknown[]).length).toBe(5);
  });

  it('non-numeric limit/offset fall back to defaults', async () => {
    const res = await api('GET', '/api/traces?limit=abc&offset=xyz');

    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(50);
    expect(res.body.offset).toBe(0);
  });
});

describe('GET /api/traces/:id - Get Trace by ID', () => {
  it('returns a trace with its events', async () => {
    const traceId = await createTestTrace(ctx.port, { developer_id: 'dev-q' });
    await addEvents(ctx.port, traceId, [
      { type: 'reasoning', data: { thought: 'thinking...' } },
      { type: 'code_edit', data: { file_path: 'a.ts', diff: '+new' } },
    ]);

    const res = await api('GET', `/api/traces/${traceId}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(traceId);
    expect(res.body.developer_id).toBe('dev-q');
    expect(res.body.status).toBe('active');
    expect(Array.isArray(res.body.events)).toBe(true);
    expect((res.body.events as unknown[]).length).toBe(2);
  });

  it('returns events in sequence order', async () => {
    const traceId = await createTestTrace(ctx.port);
    await addEvents(ctx.port, traceId, [
      { type: 'reasoning', data: { thought: 'first' } },
      { type: 'reasoning', data: { thought: 'second' } },
      { type: 'reasoning', data: { thought: 'third' } },
    ]);

    const res = await api('GET', `/api/traces/${traceId}`);
    const events = res.body.events as Array<{ sequence: number }>;

    for (let i = 1; i < events.length; i++) {
      expect(events[i].sequence).toBeGreaterThan(events[i - 1].sequence);
    }
  });

  it('returns 404 with proper error shape for non-existent trace', async () => {
    const res = await api('GET', '/api/traces/does-not-exist-id');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).toContain('not found');
  });

  it('includes qa_result as null for active trace', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await api('GET', `/api/traces/${traceId}`);

    expect(res.status).toBe(200);
    expect(res.body.qa_result).toBeNull();
  });

  it('returns all trace fields in the response', async () => {
    const traceId = await createTestTrace(ctx.port, {
      developer_id: 'dev-full',
      repo_url: 'https://github.com/full/test',
      branch: 'feat/full',
      issue_ref: 'GH-99',
    });

    const res = await api('GET', `/api/traces/${traceId}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: traceId,
      developer_id: 'dev-full',
      repo_url: 'https://github.com/full/test',
      branch: 'feat/full',
      issue_ref: 'GH-99',
      status: 'active',
    });
    expect(res.body).toHaveProperty('created_at');
    expect(res.body).toHaveProperty('updated_at');
    expect(res.body).toHaveProperty('finalized_at');
    expect(res.body.finalized_at).toBeNull();
    expect(res.body).toHaveProperty('final_diff');
    expect(res.body.final_diff).toBeNull();
  });

  it('returns event data as parsed objects (not JSON strings)', async () => {
    const traceId = await createTestTrace(ctx.port);
    await addEvents(ctx.port, traceId, [
      { type: 'code_edit', data: { file_path: 'x.ts', diff: '+y' } },
    ]);

    const res = await api('GET', `/api/traces/${traceId}`);
    const events = res.body.events as Array<{ data: unknown }>;

    expect(events[0].data).toBeTypeOf('object');
    expect((events[0].data as Record<string, unknown>).file_path).toBe('x.ts');
  });
});

describe('GET /api/health - Health Check', () => {
  it('returns healthy status with expected shape', async () => {
    const res = await api('GET', '/api/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.db).toBe('connected');
    expect(res.body.timestamp).toBeTypeOf('string');
    expect(new Date(res.body.timestamp as string).toISOString()).toBe(res.body.timestamp);
  });
});
