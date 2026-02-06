import * as tracesRepo from '../db/traces.repository';
import * as eventsRepo from '../db/events.repository';
import { rowToTrace, JudgeResult } from '../models/trace';
import { runTestsInDockerSafe } from './docker-runner.service';
import { evaluateTrace, LLMJudgeResult } from './llm-judge.service';
import { logger } from '../utils/logger';

// the three judges we can run. first one's always used, 2nd and 3rd
// kick in based on LLM_JUDGE_COUNT
const JUDGE_MODELS = [
  'openai/gpt-5.2-codex',
  'anthropic/claude-opus-4-6',
  'google/gemini-3-pro-preview',
] as const;

// how many judges to run (1-3), defaults to 1
function getJudgeCount(): number {
  const raw = parseInt(process.env.LLM_JUDGE_COUNT || '1', 10);
  return Math.min(Math.max(isNaN(raw) ? 1 : raw, 1), 3);
}

function avg(nums: number[]): number {
  if (nums.length === 0) return 0;
  return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

// runs docker tests + llm judge(s), saves everything to the trace when done
export async function runQAPipeline(traceId: string): Promise<void> {
  const row = tracesRepo.findById(traceId);

  if (!row) {
    throw new Error(`Trace ${traceId} not found`);
  }

  if (!row.final_diff) {
    throw new Error(`Trace ${traceId} has no final diff`);
  }

  logger.info('Starting QA pipeline', { trace_id: traceId });

  tracesRepo.updateStatus(traceId, 'qa_running');

  const enableDocker = process.env.ENABLE_DOCKER_RUNNER === 'true';
  const enableLLM = process.env.ENABLE_LLM_JUDGE === 'true';

  let testsPassed: boolean | null = null;
  let testOutput: string | null = null;
  let reasoningScore: number | null = null;
  let methodologyScore: number | null = null;
  let codeQualityScore: number | null = null;
  let overallScore: number | null = null;
  let evaluationSummary: string | null = null;
  let judgeResults: JudgeResult[] | null = null;

  try {
    if (enableDocker) {
      logger.info('Running Docker test suite', { trace_id: traceId });
      try {
        const result = await runTestsInDockerSafe(row.repo_url, row.branch, row.final_diff);
        testsPassed = result.tests_passed;
        testOutput = result.output;
        logger.info('Docker tests completed', { trace_id: traceId, passed: testsPassed });
      } catch (err) {
        testsPassed = false;
        testOutput = `Docker runner error: ${err instanceof Error ? err.message : String(err)}`;
        logger.error('Docker runner failed', { trace_id: traceId, error: testOutput });
      }
    } else {
      logger.info('Docker runner disabled, skipping', { trace_id: traceId });
      testOutput = 'Docker runner disabled (ENABLE_DOCKER_RUNNER != true)';
    }

    if (enableLLM) {
      const judgeCount = getJudgeCount();
      logger.info('Running LLM judges', { trace_id: traceId, judge_count: judgeCount });

      try {
        const events = eventsRepo.findByTraceId(traceId);
        const trace = rowToTrace(row, events);

        // LLM_MODEL env var overrides the primary judge, 2nd and 3rd are always fixed
        const primaryModel = process.env.LLM_MODEL || JUDGE_MODELS[0];
        const modelsToRun = [primaryModel, ...JUDGE_MODELS.slice(1)].slice(0, judgeCount);

        // fire all judges at once, don't wait for one to finish before starting the next
        const results = await Promise.allSettled(
          modelsToRun.map((model) =>
            evaluateTrace(row.repo_url, row.branch, trace.events || [], row.final_diff!, model),
          ),
        );

        // grab whichever judges actually succeeded
        const successful: { model: string; result: LLMJudgeResult }[] = [];
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          if (r.status === 'fulfilled') {
            successful.push({ model: modelsToRun[i], result: r.value });
          } else {
            logger.error('Judge failed', {
              trace_id: traceId,
              model: modelsToRun[i],
              error: r.reason instanceof Error ? r.reason.message : String(r.reason),
            });
          }
        }

        if (successful.length > 0) {
          // keep each judge's individual scores
          judgeResults = successful.map(({ model, result }) => ({
            model,
            reasoning_score: result.reasoning_score,
            methodology_score: result.methodology_score,
            code_quality_score: result.code_quality_score,
            overall_score: result.overall_score,
            evaluation_summary: result.evaluation_summary,
          }));

          // average across all judges for the top-level scores
          reasoningScore = avg(successful.map((s) => s.result.reasoning_score));
          methodologyScore = avg(successful.map((s) => s.result.methodology_score));
          codeQualityScore = avg(successful.map((s) => s.result.code_quality_score));
          overallScore = avg(successful.map((s) => s.result.overall_score));

          // use the first judge's written summary as the main one
          evaluationSummary = successful[0].result.evaluation_summary;

          logger.info('LLM judges completed', {
            trace_id: traceId,
            judges_succeeded: successful.length,
            judges_failed: results.length - successful.length,
            overall_score: overallScore,
          });
        } else {
          evaluationSummary = 'All LLM judges failed';
          logger.error('All LLM judges failed', { trace_id: traceId });
        }
      } catch (err) {
        evaluationSummary = `LLM judge error: ${err instanceof Error ? err.message : String(err)}`;
        logger.error('LLM judge failed', { trace_id: traceId, error: evaluationSummary });
      }
    } else {
      logger.info('LLM judge disabled, skipping', { trace_id: traceId });
      evaluationSummary = 'LLM judge disabled (ENABLE_LLM_JUDGE != true)';
    }

    tracesRepo.saveQAResults(traceId, {
      tests_passed: testsPassed,
      test_output: testOutput,
      reasoning_score: reasoningScore,
      methodology_score: methodologyScore,
      code_quality_score: codeQualityScore,
      overall_score: overallScore,
      evaluation_summary: evaluationSummary,
      judge_results: judgeResults ? JSON.stringify(judgeResults) : null,
    });

    logger.info('QA pipeline finished', { trace_id: traceId, status: 'completed' });
  } catch (err) {
    tracesRepo.updateStatus(traceId, 'failed');

    logger.error('QA pipeline failed', {
      trace_id: traceId,
      error: err instanceof Error ? err.message : String(err),
    });

    throw err;
  }
}
