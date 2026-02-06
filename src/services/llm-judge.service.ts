import { generateText, Output } from 'ai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { TraceEvent } from '../models/trace';

export interface LLMJudgeResult {
  reasoning_score: number;
  methodology_score: number;
  code_quality_score: number;
  overall_score: number;
  evaluation_summary: string;
}

// schema for what the judge returns. 1-100 on everything.
const judgeSchema = z.object({
  reasoning_score: z.number().min(1).max(100).describe('Reasoning quality score from 1-100'),
  methodology_score: z.number().min(1).max(100).describe('Debugging methodology score from 1-100'),
  code_quality_score: z.number().min(1).max(100).describe('Code quality score from 1-100'),
  overall_score: z
    .number()
    .min(1)
    .max(100)
    .describe(
      'Overall score from 1-100, weighted average: reasoning 30%, methodology 30%, code quality 40%',
    ),
  evaluation_summary: z
    .string()
    .describe('2-4 paragraph assessment covering strengths, weaknesses, and specific observations'),
});

const EVALUATION_PROMPT = `You are an expert software engineering evaluator. You are reviewing a developer's debugging trace — the full record of how they went from a bug report to a fix.

You will be given:
1. The repository and branch context
2. A chronological sequence of events (code edits, terminal commands, reasoning notes, annotations)
3. The final diff that was produced

Evaluate the developer on the following dimensions, each scored 1-100:

**Reasoning Quality (1-100):**
- 1-20: No clear reasoning, random changes
- 21-40: Minimal reasoning, mostly trial-and-error
- 41-60: Some logical progression, but gaps in thinking
- 61-80: Clear, logical chain of thought with good hypotheses
- 81-100: Excellent reasoning — methodical hypothesis formation, clear deductions

**Debugging Methodology (1-100):**
- 1-20: No systematic approach, random file changes
- 21-40: Some structure but mostly ad-hoc
- 41-60: Reasonable approach with some systematic investigation
- 61-80: Good methodology — reproduces bug, isolates cause, verifies fix
- 81-100: Textbook debugging — systematic isolation, binary search of causes, verification at each step

**Code Quality (1-100):**
- 1-20: Fix introduces new issues or is clearly wrong
- 21-40: Fix works but is hacky or has obvious issues
- 41-60: Acceptable fix, could be cleaner
- 61-80: Clean, well-structured fix with appropriate scope
- 81-100: Excellent — minimal, precise fix with good style and no unnecessary changes

IMPORTANT: Use PRECISE scores, not round numbers. For example, score 73 instead of 75, score 81 instead of 80, score 67 instead of 70. Avoid multiples of 5 and 10. Your scores should reflect the specific nuances of this trace, not fall on lazy round numbers.

The overall_score should be a weighted average: reasoning 30%, methodology 30%, code quality 40%.
Round to one decimal place.

Be fair but rigorous. Reference specific events from the trace in your evaluation.

You MUST respond with a JSON object matching this exact schema:
{
  "reasoning_score": <number 1-100>,
  "methodology_score": <number 1-100>,
  "code_quality_score": <number 1-100>,
  "overall_score": <number 1-100>,
  "evaluation_summary": "<string: 2-4 paragraph assessment>"
}

Respond ONLY with the JSON object. No markdown, no code fences, no extra text.`;

// send the trace to a judge model, get back scores + a written eval
export async function evaluateTrace(
  repoUrl: string,
  branch: string,
  events: TraceEvent[],
  finalDiff: string,
  modelOverride?: string,
): Promise<LLMJudgeResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not set');
  }

  const openrouter = createOpenRouter({ apiKey });
  // override > env var > default
  const modelId = modelOverride || process.env.LLM_MODEL || 'openai/gpt-5.2-codex';
  const model = openrouter.chat(modelId);

  const formattedEvents = events
    .map((event, i) => {
      const header = `[Event ${i + 1}] ${event.type} @ ${event.timestamp}`;
      const data = event.data as Record<string, unknown>;

      switch (event.type) {
        case 'code_edit':
          return `${header}\nFile: ${data.file_path}\nDiff:\n${data.diff}${data.description ? `\nNote: ${data.description}` : ''}`;
        case 'terminal_command':
          return `${header}\nCommand: ${data.command}${data.cwd ? ` (in ${data.cwd})` : ''}\nExit code: ${data.exit_code}${data.stdout ? `\nStdout:\n${truncate(String(data.stdout), 500)}` : ''}${data.stderr ? `\nStderr:\n${truncate(String(data.stderr), 300)}` : ''}`;
        case 'reasoning':
          return `${header}${data.category ? ` [${data.category}]` : ''}\n${data.thought}`;
        case 'annotation':
          return `${header}${data.context ? ` [${data.context}]` : ''}\n${data.content}`;
        default:
          return `${header}\n${JSON.stringify(data, null, 2)}`;
      }
    })
    .join('\n\n---\n\n');

  const userMessage = `## Context
Repository: ${repoUrl}
Branch: ${branch}
Total events: ${events.length}

## Developer's Debugging Trace

${formattedEvents}

## Final Diff

\`\`\`diff
${truncate(finalDiff, 5000)}
\`\`\`

Please evaluate this debugging session.`;

  logger.info('Sending trace to LLM judge', {
    model: modelId,
    event_count: events.length,
    prompt_length: userMessage.length,
  });

  const result = await generateText({
    model,
    output: Output.object({ schema: judgeSchema }),
    system: EVALUATION_PROMPT,
    prompt: userMessage,
  });

  logger.info('LLM judge response received', {
    model: modelId,
    usage: result.usage,
    has_output: !!result.output,
    raw_text_length: result.text?.length ?? 0,
  });

  if (!result.output) {
    // dump the raw response so we can debug what went wrong
    logger.error('LLM judge failed to produce structured output', {
      raw_text: result.text?.slice(0, 2000) ?? 'empty',
      finish_reason: result.finishReason,
    });
    throw new Error(
      `LLM judge returned no structured output. Raw response: ${result.text?.slice(0, 500) ?? 'empty'}`,
    );
  }

  const output = result.output;

  // clamp in case the model goes out of range
  return {
    reasoning_score: clamp(output.reasoning_score, 1, 100),
    methodology_score: clamp(output.methodology_score, 1, 100),
    code_quality_score: clamp(output.code_quality_score, 1, 100),
    overall_score: clamp(output.overall_score, 1, 100),
    evaluation_summary: output.evaluation_summary,
  };
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + '\n... [truncated]';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
