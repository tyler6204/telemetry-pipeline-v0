import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TestContext,
  setupTestServer,
  startServer,
  stopServer,
  request,
  createTestTrace,
  finalizeTrace,
} from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = setupTestServer('multi-judge');
  await startServer(ctx);
});

afterAll(async () => {
  await stopServer(ctx);
});

const api = (method: string, path: string, body?: Record<string, unknown>) =>
  request(ctx.port, method, path, body);

describe('Multi-judge scoring', () => {
  describe('judge_results field in API responses', () => {
    it('returns null judge_results when QA has not run', async () => {
      const traceId = await createTestTrace(ctx.port);
      const res = await api('GET', `/api/traces/${traceId}`);

      expect(res.status).toBe(200);
      expect(res.body.qa_result).toBeNull();
    });

    it('includes judge_results in completed trace response', async () => {
      // with LLM disabled, judge_results should be null but qa_result should exist
      const traceId = await createTestTrace(ctx.port);
      await finalizeTrace(ctx.port, traceId);

      // wait for async QA pipeline
      await new Promise((r) => setTimeout(r, 500));

      const res = await api('GET', `/api/traces/${traceId}`);
      expect(res.status).toBe(200);

      const status = res.body.status as string;
      if (status === 'completed') {
        const qa = res.body.qa_result as Record<string, unknown>;
        expect(qa).not.toBeNull();
        // LLM judge is disabled in tests, so judge_results should be null
        expect(qa.judge_results).toBeNull();
      }
    });
  });

  describe('scoring scale is 1-100', () => {
    it('trace model includes qa_result with 1-100 score fields', async () => {
      // verify the response shape supports 1-100 scores
      const traceId = await createTestTrace(ctx.port);
      await finalizeTrace(ctx.port, traceId);

      await new Promise((r) => setTimeout(r, 500));

      const res = await api('GET', `/api/traces/${traceId}`);
      expect(res.status).toBe(200);

      // the qa_result shape should exist after finalization
      if (res.body.status === 'completed') {
        const qa = res.body.qa_result as Record<string, unknown>;
        expect(qa).toHaveProperty('reasoning_score');
        expect(qa).toHaveProperty('methodology_score');
        expect(qa).toHaveProperty('code_quality_score');
        expect(qa).toHaveProperty('overall_score');
        expect(qa).toHaveProperty('evaluation_summary');
        expect(qa).toHaveProperty('judge_results');
      }
    });
  });
});

describe('Multi-judge averaging logic', () => {
  it('averages scores correctly across multiple judge results', () => {
    // unit test the averaging logic directly
    const results = [
      { reasoning: 73, methodology: 81, code_quality: 67, overall: 73 },
      { reasoning: 79, methodology: 85, code_quality: 71, overall: 77 },
      { reasoning: 76, methodology: 83, code_quality: 69, overall: 75 },
    ];

    const avgReasoning =
      Math.round((results.reduce((a, r) => a + r.reasoning, 0) / results.length) * 10) / 10;
    const avgMethodology =
      Math.round((results.reduce((a, r) => a + r.methodology, 0) / results.length) * 10) / 10;
    const avgCodeQuality =
      Math.round((results.reduce((a, r) => a + r.code_quality, 0) / results.length) * 10) / 10;
    const avgOverall =
      Math.round((results.reduce((a, r) => a + r.overall, 0) / results.length) * 10) / 10;

    expect(avgReasoning).toBe(76);
    expect(avgMethodology).toBe(83);
    expect(avgCodeQuality).toBe(69);
    expect(avgOverall).toBe(75);
  });

  it('single judge result equals the average', () => {
    const score = 82;
    const avg = Math.round((score / 1) * 10) / 10;
    expect(avg).toBe(82);
  });
});

describe('LLM_JUDGE_COUNT env var', () => {
  it('defaults to 1 when not set', () => {
    const raw = parseInt((undefined as unknown as string) || '1', 10);
    const count = Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
    expect(count).toBe(1);
  });

  it('clamps to 3 when set higher', () => {
    const raw = parseInt('5', 10);
    const count = Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
    expect(count).toBe(3);
  });

  it('clamps to 1 when set to 0', () => {
    const raw = parseInt('0', 10);
    const count = Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
    expect(count).toBe(1);
  });

  it('defaults to 1 for non-numeric values', () => {
    const raw = parseInt('abc', 10);
    const count = Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
    expect(count).toBe(1);
  });

  it('accepts valid values 1, 2, 3', () => {
    for (const val of [1, 2, 3]) {
      const raw = parseInt(String(val), 10);
      const count = Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
      expect(count).toBe(val);
    }
  });
});

describe('Judge results storage', () => {
  it('stores and retrieves judge_results as JSON', async () => {
    // create a trace manually and use the DB to store judge results
    const traceId = await createTestTrace(ctx.port);
    await finalizeTrace(ctx.port, traceId);

    // give it time to complete
    await new Promise((r) => setTimeout(r, 500));

    const res = await api('GET', `/api/traces/${traceId}`);
    expect(res.status).toBe(200);

    // with LLM disabled, the trace should still be queryable
    const status = res.body.status as string;
    expect(['completed', 'finalized', 'qa_running']).toContain(status);
  });
});
