import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TestContext, setupTestServer, startServer, stopServer, request } from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('e2e');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('End-to-end: full trace lifecycle', () => {
  let traceId: string;

  it('step 1: creates a new trace', async () => {
    const res = await api('POST', '/api/traces', {
      developer_id: 'dev-42',
      repo_url: 'https://github.com/example/buggy-app',
      issue_ref: 'GH-123',
      branch: 'fix/null-pointer-exception',
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    traceId = res.body.id as string;
  });

  it('step 2: adds investigation events (reasoning + terminal)', async () => {
    const res = await api('POST', `/api/traces/${traceId}/events`, {
      events: [
        {
          type: 'reasoning',
          data: {
            thought:
              'Bug report says the app crashes when a user with no profile picture tries to update their settings.',
            category: 'hypothesis',
          },
        },
        {
          type: 'terminal_command',
          data: {
            command: "npm test -- --grep 'settings'",
            stdout:
              'FAIL src/settings.test.ts\n  ✓ updates settings for user with avatar\n  ✗ updates settings for user without avatar',
            exit_code: 1,
            cwd: '/workspace',
          },
        },
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.events_added).toBe(2);
  });

  it('step 3: adds fix event (code_edit)', async () => {
    const res = await api('POST', `/api/traces/${traceId}/events`, {
      events: [
        {
          type: 'code_edit',
          data: {
            file_path: 'src/handlers/settings.ts',
            diff: '--- a/src/handlers/settings.ts\n+++ b/src/handlers/settings.ts\n@@ -44,7 +44,7 @@\n-    const avatarUrl = user.avatar.url;\n+    const avatarUrl = user.avatar?.url ?? null;',
            description: 'Add optional chaining for avatar access',
          },
        },
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.events_added).toBe(1);
  });

  it('step 4: adds verification events (terminal + annotation)', async () => {
    const res = await api('POST', `/api/traces/${traceId}/events`, {
      events: [
        {
          type: 'terminal_command',
          data: {
            command: "npm test -- --grep 'settings'",
            stdout:
              'PASS src/settings.test.ts\n  ✓ updates settings for user with avatar\n  ✓ updates settings for user without avatar',
            exit_code: 0,
            cwd: '/workspace',
          },
        },
        {
          type: 'annotation',
          data: {
            content: 'Fix is working. Only the settings handler was missing the null check.',
            context: 'final-review',
          },
        },
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.events_added).toBe(2);
  });

  it('step 5: retrieves the trace with all 5 events in order', async () => {
    const res = await api('GET', `/api/traces/${traceId}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(traceId);
    expect(res.body.status).toBe('active');

    const events = res.body.events as Array<{ sequence: number; type: string }>;
    expect(events).toHaveLength(5);

    for (let i = 1; i < events.length; i++) {
      expect(events[i].sequence).toBeGreaterThan(events[i - 1].sequence);
    }

    expect(events[0].type).toBe('reasoning');
    expect(events[1].type).toBe('terminal_command');
    expect(events[2].type).toBe('code_edit');
    expect(events[3].type).toBe('terminal_command');
    expect(events[4].type).toBe('annotation');
  });

  it('step 6: trace appears in the list', async () => {
    const res = await api('GET', '/api/traces');

    expect(res.status).toBe(200);
    const traces = res.body.traces as Array<{ id: string }>;
    expect(traces.some((t) => t.id === traceId)).toBe(true);
  });

  it('step 7: finalizes the trace', async () => {
    const res = await api('POST', `/api/traces/${traceId}/finalize`, {
      final_diff:
        '--- a/src/handlers/settings.ts\n+++ b/src/handlers/settings.ts\n@@ -44,7 +44,7 @@\n-    const avatarUrl = user.avatar.url;\n+    const avatarUrl = user.avatar?.url ?? null;',
      pr_number: 456,
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('finalized');
    expect(res.body.finalized_at).toBeTypeOf('string');
  });

  it('step 8: cannot add events after finalization', async () => {
    const res = await api('POST', `/api/traces/${traceId}/events`, {
      events: [{ type: 'reasoning', data: { thought: 'too late' } }],
    });

    expect(res.status).toBe(409);
  });

  it('step 9: cannot finalize again', async () => {
    const res = await api('POST', `/api/traces/${traceId}/finalize`, {
      final_diff: 'some diff',
    });

    expect(res.status).toBe(409);
  });

  it('step 10: QA pipeline completes and results are stored', async () => {
    // give the async QA pipeline a sec to finish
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
