import { getDb, inTransaction } from './index';
import { EventRow } from '../models/trace';

export function findByTraceId(traceId: string): EventRow[] {
  return getDb()
    .prepare('SELECT * FROM events WHERE trace_id = ? ORDER BY sequence ASC')
    .all(traceId) as EventRow[];
}

export function getMaxSequence(traceId: string): number {
  const row = getDb()
    .prepare('SELECT COALESCE(MAX(sequence), 0) as max_seq FROM events WHERE trace_id = ?')
    .get(traceId) as { max_seq: number };
  return row.max_seq;
}

export interface InsertEventParams {
  id: string;
  trace_id: string;
  type: string;
  timestamp: string;
  data: string; // JSON string
  sequence: number;
}

/** insert a batch of events + bump the trace's updated_at, all in one transaction */
export function insertBatch(traceId: string, events: InsertEventParams[]): void {
  inTransaction(() => {
    const stmt = getDb().prepare(
      `INSERT INTO events (id, trace_id, type, timestamp, data, sequence)
       VALUES (@id, @trace_id, @type, @timestamp, @data, @sequence)`,
    );

    for (const event of events) {
      stmt.run(event);
    }

    getDb()
      .prepare('UPDATE traces SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), traceId);
  });
}
