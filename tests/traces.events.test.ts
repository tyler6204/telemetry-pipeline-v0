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
  ctx = setupTestServer('events');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown> | unknown[]) =>
  request(ctx.port, method, path, body);

describe('POST /api/traces/:id/events - Add Events', () => {
  describe('event types', () => {
    it('accepts code_edit events', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'code_edit',
          data: {
            file_path: 'src/app.ts',
            diff: '--- a/src/app.ts\n+++ b/src/app.ts\n-old\n+new',
            description: 'Fix null pointer',
          },
        },
      ]);

      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(1);
      expect(res.body.trace_id).toBe(traceId);
    });

    it('accepts terminal_command events', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'terminal_command',
          data: {
            command: 'npm test',
            stdout: 'All tests passed',
            exit_code: 0,
            cwd: '/workspace',
          },
        },
      ]);

      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(1);
    });

    it('accepts reasoning events', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'reasoning',
          data: {
            thought: 'The bug is in the settings handler',
            category: 'hypothesis',
          },
        },
      ]);

      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(1);
    });

    it('accepts annotation events', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'annotation',
          data: {
            content: 'This is a final review note',
            context: 'final-review',
          },
        },
      ]);

      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(1);
    });

    it('accepts events with custom ISO timestamps', async () => {
      const traceId = await createTestTrace(ctx.port);
      const ts = '2026-01-15T10:30:00.000Z';
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'reasoning',
          data: { thought: 'timestamped thought' },
          timestamp: ts,
        },
      ]);

      expect(res.status).toBe(201);

      const get = await api('GET', `/api/traces/${traceId}`);
      const events = get.body.events as Array<{ timestamp: string }>;
      expect(events[0].timestamp).toBe(ts);
    });
  });

  describe('batch events', () => {
    it('adds multiple events in a single batch', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        {
          type: 'reasoning',
          data: { thought: 'First thought' },
        },
        {
          type: 'terminal_command',
          data: { command: 'ls', exit_code: 0 },
        },
        {
          type: 'code_edit',
          data: { file_path: 'file.ts', diff: '+line' },
        },
      ]);

      expect(res.status).toBe(201);
      expect(res.body.events_added).toBe(3);
      expect(res.body.events).toHaveLength(3);
    });

    it('adds events across multiple batches with incrementing sequences', async () => {
      const traceId = await createTestTrace(ctx.port);

      const res1 = await addEvents(ctx.port, traceId, [
        { type: 'reasoning', data: { thought: 'step 1' } },
      ]);
      const res2 = await addEvents(ctx.port, traceId, [
        { type: 'reasoning', data: { thought: 'step 2' } },
      ]);

      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);

      const events1 = res1.body.events as Array<{ sequence: number }>;
      const events2 = res2.body.events as Array<{ sequence: number }>;
      expect(events2[0].sequence).toBeGreaterThan(events1[0].sequence);
    });
  });

  describe('sequence numbers', () => {
    it('assigns sequential sequence numbers within a batch', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        { type: 'reasoning', data: { thought: 'a' } },
        { type: 'reasoning', data: { thought: 'b' } },
        { type: 'reasoning', data: { thought: 'c' } },
      ]);

      const events = res.body.events as Array<{ sequence: number }>;
      expect(events[0].sequence).toBe(1);
      expect(events[1].sequence).toBe(2);
      expect(events[2].sequence).toBe(3);
    });

    it('returns unique event IDs for each event', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await addEvents(ctx.port, traceId, [
        { type: 'reasoning', data: { thought: 'a' } },
        { type: 'reasoning', data: { thought: 'b' } },
      ]);

      const events = res.body.events as Array<{ id: string }>;
      expect(events[0].id).toBeTypeOf('string');
      expect(events[1].id).toBeTypeOf('string');
      expect(events[0].id).not.toBe(events[1].id);
    });
  });

  describe('validation', () => {
    it('rejects empty events array', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [],
      });

      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
      expect(res.body.error).toContain('Validation');
    });

    it('rejects invalid event type', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [{ type: 'nonexistent_type', data: {} }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('rejects code_edit with missing file_path', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [{ type: 'code_edit', data: { diff: 'something' } }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('rejects terminal_command with missing exit_code', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [{ type: 'terminal_command', data: { command: 'ls' } }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('rejects reasoning with empty thought', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [{ type: 'reasoning', data: { thought: '' } }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('rejects annotation with empty content', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {
        events: [{ type: 'annotation', data: { content: '' } }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('rejects request without events field', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('POST', `/api/traces/${traceId}/events`, {});

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Validation');
    });

    it('returns 404 with error shape for non-existent trace', async () => {
      const res = await addEvents(ctx.port, 'nonexistent-trace-id', [
        { type: 'reasoning', data: { thought: 'should fail' } },
      ]);

      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error');
      expect(res.body.error).toContain('not found');
    });
  });
});
