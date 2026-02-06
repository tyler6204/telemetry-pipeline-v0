import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TestContext,
  setupTestServer,
  startServer,
  stopServer,
  request,
  requestRaw,
  createTestTrace,
  addEvents,
  finalizeTrace,
} from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('edge');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('Malformed JSON bodies', () => {
  it('returns 400 for malformed JSON on POST /api/traces', async () => {
    const res = await requestRaw(ctx.port, 'POST', '/api/traces', '{not valid json}');

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 for malformed JSON on POST /api/traces/:id/events', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await requestRaw(
      ctx.port,
      'POST',
      `/api/traces/${traceId}/events`,
      '{"events": [broken',
    );

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 for malformed JSON on POST /api/traces/:id/finalize', async () => {
    const traceId = await createTestTrace(ctx.port);
    const res = await requestRaw(
      ctx.port,
      'POST',
      `/api/traces/${traceId}/finalize`,
      'this is not json at all',
    );

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 for completely empty body on POST /api/traces', async () => {
    const res = await requestRaw(ctx.port, 'POST', '/api/traces', '');

    // express rejects empty body when content-type is json
    expect(res.status).toBe(400);
  });
});

describe('Unknown routes', () => {
  it('returns 404 for unknown API route', async () => {
    const res = await api('GET', '/api/nonexistent');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error).toContain('Not found');
  });

  it('returns 404 for completely unknown path', async () => {
    const res = await api('GET', '/totally/unknown/path');

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('error');
  });
});

describe('Concurrent requests', () => {
  it('handles concurrent trace creation without conflicts', async () => {
    const promises = Array.from({ length: 10 }, (_, i) =>
      request(ctx.port, 'POST', '/api/traces', {
        developer_id: `dev-concurrent-${i}`,
        repo_url: 'https://github.com/test/concurrent',
        branch: 'main',
      }),
    );

    const results = await Promise.all(promises);

    for (const res of results) {
      expect(res.status).toBe(201);
    }

    const ids = results.map((r) => r.body.id as string);
    expect(new Set(ids).size).toBe(10);
  });

  it('handles concurrent event additions to the same trace', async () => {
    const traceId = await createTestTrace(ctx.port);

    const promises = Array.from({ length: 5 }, (_, i) =>
      addEvents(ctx.port, traceId, [
        { type: 'reasoning', data: { thought: `concurrent thought ${i}` } },
      ]),
    );

    const results = await Promise.all(promises);

    for (const res of results) {
      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(1);
    }

    const get = await api('GET', `/api/traces/${traceId}`);
    expect((get.body.events as unknown[]).length).toBe(5);

    const sequences = (get.body.events as Array<{ sequence: number }>).map((e) => e.sequence);
    expect(new Set(sequences).size).toBe(5);
  });

  it('only one concurrent finalize request succeeds (others get 409)', async () => {
    const traceId = await createTestTrace(ctx.port);

    const promises = Array.from({ length: 3 }, () => finalizeTrace(ctx.port, traceId));

    const results = await Promise.all(promises);
    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(2);

    for (const res of conflicts) {
      expect(res.body).toHaveProperty('error');
      expect(res.body.error).toContain('not active');
    }
  });
});

describe('Large payloads', () => {
  it('accepts a large batch of events (100 events)', async () => {
    const traceId = await createTestTrace(ctx.port);
    const events = Array.from({ length: 100 }, (_, i) => ({
      type: 'reasoning' as const,
      data: { thought: `Thought number ${i}: ${'x'.repeat(200)}` },
    }));

    const res = await addEvents(ctx.port, traceId, events);

    expect(res.status).toBe(201);
    expect(res.body.events_added).toBe(100);
  });

  it('accepts a trace with a very large final_diff', async () => {
    const traceId = await createTestTrace(ctx.port);
    // ~500KB diff
    const largeDiff = '--- a/big.ts\n+++ b/big.ts\n' + '+line\n'.repeat(100_000);

    const res = await finalizeTrace(ctx.port, traceId, { final_diff: largeDiff });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('finalized');
  });

  it('rejects batch exceeding 1000 events (schema max)', async () => {
    const traceId = await createTestTrace(ctx.port);
    const events = Array.from({ length: 1001 }, (_, i) => ({
      type: 'reasoning' as const,
      data: { thought: `Thought ${i}` },
    }));

    const res = await addEvents(ctx.port, traceId, events);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation');
  });
});

describe('Content type edge cases', () => {
  it('returns 400 for non-JSON content type on POST endpoints', async () => {
    const res = await requestRaw(
      ctx.port,
      'POST',
      '/api/traces',
      'developer_id=foo&repo_url=bar&branch=main',
      'application/x-www-form-urlencoded',
    );

    // express won't parse this → body is undefined → validation fails
    expect(res.status).toBe(400);
  });
});
