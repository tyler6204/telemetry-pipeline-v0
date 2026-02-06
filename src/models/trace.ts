import { z } from 'zod';

// MARK: Enums

export const TraceStatus = z.enum(['active', 'finalized', 'qa_running', 'completed', 'failed']);
export type TraceStatus = z.infer<typeof TraceStatus>;

export const EventType = z.enum(['code_edit', 'terminal_command', 'reasoning', 'annotation']);
export type EventType = z.infer<typeof EventType>;

// MARK: Event Data Schemas
// each event type has its own data shape, validated by zod at the api boundary

export const CodeEditData = z.object({
  file_path: z.string().trim().min(1).max(1024),
  diff: z.string().min(1), // unified diff format
  description: z.string().trim().min(1).max(2048).optional(),
});
export type CodeEditData = z.infer<typeof CodeEditData>;

export const TerminalCommandData = z.object({
  command: z.string().trim().min(1).max(4096),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  exit_code: z.number().int(),
  cwd: z.string().trim().min(1).max(1024).optional(),
});
export type TerminalCommandData = z.infer<typeof TerminalCommandData>;

export const ReasoningData = z.object({
  thought: z.string().trim().min(1), // the dev's actual thinking
  category: z.string().trim().min(1).max(255).optional(), // hypothesis, observation, etc
});
export type ReasoningData = z.infer<typeof ReasoningData>;

export const AnnotationData = z.object({
  content: z.string().trim().min(1),
  context: z.string().trim().min(1).max(255).optional(), // like "final-review" or "root-cause"
});
export type AnnotationData = z.infer<typeof AnnotationData>;

export type EventData = CodeEditData | TerminalCommandData | ReasoningData | AnnotationData;

// MARK: Request Schemas

// POST /api/traces
export const CreateTraceSchema = z.object({
  developer_id: z.string().trim().min(1).max(255),
  repo_url: z.string().url().max(2048),
  pr_number: z.number().int().positive().nullable().optional(),
  issue_ref: z.string().trim().min(1).max(255).nullable().optional(),
  branch: z.string().trim().min(1).max(255),
});
export type CreateTraceInput = z.infer<typeof CreateTraceSchema>;

// timestamp is optional, server fills it in if the client doesn't send one
const eventTimestamp = z.string().datetime().optional();

// discriminated union so zod picks the right data shape based on event type
export const CreateEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('code_edit'),
    timestamp: eventTimestamp,
    data: CodeEditData,
  }),
  z.object({
    type: z.literal('terminal_command'),
    timestamp: eventTimestamp,
    data: TerminalCommandData,
  }),
  z.object({
    type: z.literal('reasoning'),
    timestamp: eventTimestamp,
    data: ReasoningData,
  }),
  z.object({
    type: z.literal('annotation'),
    timestamp: eventTimestamp,
    data: AnnotationData,
  }),
]);
export type CreateEventInput = z.infer<typeof CreateEventSchema>;

// POST /api/traces/:id/events — batch up to 1000 at a time
export const CreateEventsSchema = z.object({
  events: z.array(CreateEventSchema).min(1).max(1000),
});
export type CreateEventsInput = z.infer<typeof CreateEventsSchema>;

// POST /api/traces/:id/finalize
export const FinalizeTraceSchema = z.object({
  final_diff: z.string().min(1), // the complete diff of everything that changed
  pr_number: z.number().int().positive().nullable().optional(), // can set this late if needed
});
export type FinalizeTraceInput = z.infer<typeof FinalizeTraceSchema>;

// MARK: DB Row Types
// raw shapes straight from sqlite. booleans are 0/1, json is stringified, etc.

export interface TraceRow {
  id: string;
  developer_id: string;
  repo_url: string;
  pr_number: number | null;
  issue_ref: string | null;
  branch: string;
  status: string;
  final_diff: string | null;
  created_at: string;
  updated_at: string;
  finalized_at: string | null;
  tests_passed: number | null; // sqlite uses 0/1 for bools
  test_output: string | null;
  reasoning_score: number | null;
  methodology_score: number | null;
  code_quality_score: number | null;
  overall_score: number | null;
  evaluation_summary: string | null;
  judge_results: string | null; // json array of per-model scores
}

export interface EventRow {
  id: string;
  trace_id: string;
  type: string;
  timestamp: string;
  data: string; // json, needs to be parsed
  sequence: number;
}

// MARK: API Response Types
// what the api actually returns (parsed, typed, ready to go)

export interface TraceEvent {
  id: string;
  trace_id: string;
  type: EventType;
  timestamp: string;
  data: Record<string, unknown>; // parsed from json, narrow on `type` if you need specific fields
  sequence: number;
}

// one judge's scores (we run up to 3 models in parallel)
export interface JudgeResult {
  model: string;
  reasoning_score: number;
  methodology_score: number;
  code_quality_score: number;
  overall_score: number;
  evaluation_summary: string;
}

// combined qa results: docker test runner + llm judge scores (averaged across all judges)
export interface QAResult {
  tests_passed: boolean | null;
  test_output: string | null;
  reasoning_score: number | null; // 1-100, averaged
  methodology_score: number | null; // 1-100, averaged
  code_quality_score: number | null; // 1-100, averaged
  overall_score: number | null; // 1-100, weighted avg (reasoning 30%, methodology 30%, code 40%)
  evaluation_summary: string | null; // from the primary judge
  judge_results: JudgeResult[] | null; // individual scores from each model
}

// the full trace as returned by the api
export interface Trace {
  id: string;
  developer_id: string;
  repo_url: string;
  pr_number: number | null;
  issue_ref: string | null;
  branch: string;
  status: TraceStatus;
  final_diff: string | null;
  created_at: string;
  updated_at: string;
  finalized_at: string | null;
  events?: TraceEvent[]; // only included on single trace fetch
  qa_result?: QAResult | null; // null until qa pipeline runs
}

// MARK: Response Types
// not validated at runtime, just here so the api contract is documented in types

export interface CreateTraceResponse {
  id: string;
  status: 'active';
  created_at: string;
}

export interface ListTracesResponse {
  traces: Trace[];
  count: number;
  total: number;
  limit: number;
  offset: number;
}

export interface AddEventsResponse {
  trace_id: string;
  events_added: number;
  events: Array<{ id: string; sequence: number }>;
}

export interface FinalizeTraceResponse {
  id: string;
  status: 'finalized';
  finalized_at: string;
  message: string;
}

// MARK: Helpers

// parse json without blowing up, returns an error marker if it's malformed
function safeJsonParse(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str);
  } catch {
    return { _raw: str, _parse_error: true };
  }
}

// turn a raw db row into something the api can return
export function rowToTrace(row: TraceRow, events?: EventRow[]): Trace {
  const trace: Trace = {
    id: row.id,
    developer_id: row.developer_id,
    repo_url: row.repo_url,
    pr_number: row.pr_number,
    issue_ref: row.issue_ref,
    branch: row.branch,
    status: row.status as TraceStatus,
    final_diff: row.final_diff,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finalized_at: row.finalized_at,
  };

  if (events) {
    trace.events = events.map((e) => ({
      id: e.id,
      trace_id: e.trace_id,
      type: e.type as EventType,
      timestamp: e.timestamp,
      data: safeJsonParse(e.data),
      sequence: e.sequence,
    }));
  }

  const hasQA =
    row.tests_passed !== null || row.reasoning_score !== null || row.evaluation_summary !== null;

  if (hasQA) {
    let judgeResults: JudgeResult[] | null = null;
    if (row.judge_results) {
      try {
        judgeResults = JSON.parse(row.judge_results) as JudgeResult[];
      } catch {
        judgeResults = null;
      }
    }

    trace.qa_result = {
      tests_passed: row.tests_passed === null ? null : row.tests_passed === 1,
      test_output: row.test_output,
      reasoning_score: row.reasoning_score,
      methodology_score: row.methodology_score,
      code_quality_score: row.code_quality_score,
      overall_score: row.overall_score,
      evaluation_summary: row.evaluation_summary,
      judge_results: judgeResults,
    };
  } else {
    trace.qa_result = null;
  }

  return trace;
}
