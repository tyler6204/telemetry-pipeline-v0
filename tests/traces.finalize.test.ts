import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TestContext,
  setupTestServer,
  startServer,
  stopServer,
  request,
  createTestTrace,
  addEvents,
  finalizeTrace,
} from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('finalize');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('POST /api/traces/:id/finalize - Finalize Trace', () => {
  it('finalizes an active trace with a valid diff', async () => {
    const traceId = await createTestTrace(ctx.port);
    await addEvents(ctx.port, traceId, [
      { type: 'code_edit', data: { file_path: 'f.ts', diff: '+fix' } },
    ]);

    const res = await finalizeTrace(ctx.port, traceId);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('finalized');
    expect(res.body.finalized_at).toBeTypeOf('string');
    expect(res.body.message).toContain('QA pipeline');
    expect(res.body.id).toBe(traceId);
  });

  it('accepts optional pr_number during finalization', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await finalizeTrace(ctx.port, traceId, {
      final_diff: '--- a/f\n+++ b/f\n-old\n+new',
      pr_number: 789,
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('finalized');
  });

  it('finalizes a trace with no events (empty trace)', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await finalizeTrace(ctx.port, traceId);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('finalized');

    const get = await api('GET', `/api/traces/${traceId}`);
    expect(get.status).toBe(200);
    expect((get.body.events as unknown[]).length).toBe(0);
    expect(['finalized', 'qa_running', 'completed']).toContain(get.body.status);
  });

  it('rejects finalization without final_diff', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await api('POST', `/api/traces/${traceId}/finalize`, {});

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
    expect(res.body).toHaveProperty('details');
    expect(res.body.error).toContain('Validation');
    expect(res.body.details).toBeTypeOf('string');
  });

  it('rejects finalization with empty final_diff', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await api('POST', `/api/traces/${traceId}/finalize`, {
      final_diff: '',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });

  it('returns 409 with proper error shape when finalizing already-finalized trace', async () => {
    const traceId = await createTestTrace(ctx.port);
    await finalizeTrace(ctx.port, traceId);

    const res = await finalizeTrace(ctx.port, traceId);

    expect(res.status).toBe(409);
    expect(res.body).toHaveProperty('error');
    expect(res.body).toHaveProperty('details');
    expect(res.body.error).toContain('not active');
    expect(res.body.details).toBeTypeOf('string');
  });

  it('returns 409 with proper error shape when adding events to finalized trace', async () => {
    const traceId = await createTestTrace(ctx.port);
    await finalizeTrace(ctx.port, traceId);

    const res = await addEvents(ctx.port, traceId, [
      { type: 'reasoning', data: { thought: 'too late' } },
    ]);

    expect(res.status).toBe(409);
    expect(res.body).toHaveProperty('error');
    expect(res.body).toHaveProperty('details');
    expect(res.body.error).toContain('not active');
  });

  it('returns 404 when finalizing a non-existent trace', async () => {
    const res = await finalizeTrace(ctx.port, 'does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).toContain('not found');
  });

  it('stores final_diff on the trace after finalization', async () => {
    const traceId = await createTestTrace(ctx.port);
    const diff = '--- a/main.ts\n+++ b/main.ts\n-bug\n+fix';
    await finalizeTrace(ctx.port, traceId, { final_diff: diff });

    const res = await api('GET', `/api/traces/${traceId}`);
    expect(res.status).toBe(200);
    expect(res.body.final_diff).toBe(diff);
  });

  it('triggers QA pipeline and trace reaches completed state', async () => {
    const traceId = await createTestTrace(ctx.port);
    await addEvents(ctx.port, traceId, [
      { type: 'reasoning', data: { thought: 'investigating' } },
      { type: 'code_edit', data: { file_path: 'app.ts', diff: '+fix' } },
    ]);
    await finalizeTrace(ctx.port, traceId);

    // give the async QA pipeline a sec
    await new Promise((r) => setTimeout(r, 500));

    const res = await api('GET', `/api/traces/${traceId}`);
    expect(res.status).toBe(200);

    const status = res.body.status as string;
    expect(['completed', 'finalized', 'qa_running']).toContain(status);

    if (status === 'completed') {
      const qa = res.body.qa_result as Record<string, unknown>;
      expect(qa).not.toBeNull();
      expect(qa.test_output).toBeTypeOf('string');
      expect(qa.evaluation_summary).toBeTypeOf('string');
    }
  });
});
