import { getDb } from './index';
import { TraceRow } from '../models/trace';

// MARK: Inserts

export interface InsertTraceParams {
  id: string;
  developer_id: string;
  repo_url: string;
  pr_number: number | null;
  issue_ref: string | null;
  branch: string;
  created_at: string;
  updated_at: string;
}

export function insert(params: InsertTraceParams): void {
  getDb()
    .prepare(
      `INSERT INTO traces (id, developer_id, repo_url, pr_number, issue_ref, branch, status, created_at, updated_at)
       VALUES (@id, @developer_id, @repo_url, @pr_number, @issue_ref, @branch, 'active', @created_at, @updated_at)`,
    )
    .run(params);
}

// MARK: Lookups

export function findById(id: string): TraceRow | undefined {
  return getDb().prepare('SELECT * FROM traces WHERE id = ?').get(id) as TraceRow | undefined;
}

export function findStatus(id: string): { id: string; status: string } | undefined {
  return getDb().prepare('SELECT id, status FROM traces WHERE id = ?').get(id) as
    | { id: string; status: string }
    | undefined;
}

// MARK: List

export interface ListResult {
  rows: TraceRow[];
  total: number;
}

export function list(limit: number, offset: number): ListResult {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM traces ORDER BY created_at DESC LIMIT ? OFFSET ?')
    .all(limit, offset) as TraceRow[];
  const { count: total } = db.prepare('SELECT COUNT(*) as count FROM traces').get() as {
    count: number;
  };
  return { rows, total };
}

// MARK: Updates

export function updateStatus(id: string, status: string): void {
  getDb()
    .prepare('UPDATE traces SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
}

/**
 * atomically flip a trace from active -> finalized. the WHERE status = 'active'
 * prevents double-finalize races. returns 0 if trace doesn't exist or isn't active.
 */
export function finalize(
  id: string,
  finalDiff: string,
  prNumber: number | null,
  now: string,
): number {
  const result = getDb()
    .prepare(
      `UPDATE traces
       SET status = 'finalized',
           final_diff = ?,
           pr_number = COALESCE(?, pr_number),
           finalized_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(finalDiff, prNumber, now, now, id);
  return result.changes;
}

// MARK: QA Results

export interface SaveQAResultsParams {
  tests_passed: boolean | null;
  test_output: string | null;
  reasoning_score: number | null;
  methodology_score: number | null;
  code_quality_score: number | null;
  overall_score: number | null;
  evaluation_summary: string | null;
  /** json string of per-judge scores (multi-model judging) */
  judge_results: string | null;
}

export function saveQAResults(id: string, params: SaveQAResultsParams): void {
  getDb()
    .prepare(
      `UPDATE traces SET
        status = 'completed',
        tests_passed = ?,
        test_output = ?,
        reasoning_score = ?,
        methodology_score = ?,
        code_quality_score = ?,
        overall_score = ?,
        evaluation_summary = ?,
        judge_results = ?,
        updated_at = ?
       WHERE id = ?`,
    )
    .run(
      params.tests_passed === null ? null : params.tests_passed ? 1 : 0,
      params.test_output,
      params.reasoning_score,
      params.methodology_score,
      params.code_quality_score,
      params.overall_score,
      params.evaluation_summary,
      params.judge_results,
      new Date().toISOString(),
      id,
    );
}
