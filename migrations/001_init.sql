-- Traces: one row per debugging session
CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY,
  developer_id TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  pr_number INTEGER,
  issue_ref TEXT,
  branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  final_diff TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finalized_at TEXT,

  -- QA Results (stored inline since it's 1:1 with trace)
  tests_passed INTEGER,       -- 0 or 1 (SQLite boolean)
  test_output TEXT,
  reasoning_score REAL,
  methodology_score REAL,
  code_quality_score REAL,
  overall_score REAL,
  evaluation_summary TEXT
);

-- Events: code edits, terminal commands, reasoning steps, annotations
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  data TEXT NOT NULL,          -- JSON
  sequence INTEGER NOT NULL,
  FOREIGN KEY (trace_id) REFERENCES traces(id) ON DELETE CASCADE
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_events_trace_id ON events(trace_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_trace_sequence ON events(trace_id, sequence);
CREATE INDEX IF NOT EXISTS idx_traces_status ON traces(status);
CREATE INDEX IF NOT EXISTS idx_traces_developer ON traces(developer_id);
CREATE INDEX IF NOT EXISTS idx_traces_created_at ON traces(created_at DESC);
