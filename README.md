# Telemetry Pipeline

Backend service for capturing developer debugging sessions end to end. Records code edits, terminal commands, and reasoning as they work through a bug fix, then runs automated QA on the result. Multi-model judging runs up to 3 LLMs in parallel (GPT, Claude, Gemini) and averages their scores for more reliable evaluation. Includes a session log converter that can import real OpenClaw coding sessions as trace data for testing and analysis.

## Project Plan

### Clarifying Questions

Before writing any code, here's what I'd want to nail down with the research team:

1. **How many developers are we collecting from at once?** If it's a small study (under 100 people), SQLite works great. If we're scaling to thousands, we'd need to plan for Postgres from the start. **Assumption:** small to mid scale study, SQLite is the right call for now.

2. **Diffs or full file snapshots for code edits?** Full snapshots let you reconstruct the file at any point but eat storage fast. Diffs are compact but you need to replay them in order. **Assumption:** unified diffs per edit, plus one final cumulative diff when the trace is finalized. The IDE client generates the diffs.

3. **What counts as a terminal command?** Every single shell command (cd, ls, clear) would be super noisy. **Assumption:** the client does some filtering before sending, we just store whatever comes in. Meaningful stuff like git ops, test runs, builds.

4. **Structured or freeform reasoning notes?** You could force categories like "hypothesis" or "observation" which would make analysis cleaner, but that adds friction for the developer. **Assumption:** freeform text with an optional category tag. We can always classify them after the fact with an LLM pass.

5. **Real time streaming vs batch uploads?** WebSockets add a lot of complexity for not much gain here. **Assumption:** incremental REST uploads. The client buffers locally and pushes events in batches or individually. Way simpler and still gets us the data we need.

### Proposed Data Schema

The main concept is a **Trace**, which is one developer's full debugging session for one bug/PR.

```
Trace
├── id (uuid)
├── developer_id (string, opaque identifier, no PII)
├── repo_url (string, git remote)
├── pr_number (int, nullable, might not exist when trace starts)
├── issue_ref (string, nullable, the issue being fixed)
├── branch (string, working branch)
├── status (enum: active | finalized | qa_running | completed | failed)
├── final_diff (text, nullable, set on finalize)
├── created_at (ISO timestamp)
├── updated_at (ISO timestamp)
├── finalized_at (ISO timestamp, nullable)
│
├── Events[] (ordered by timestamp)
│   ├── id (uuid)
│   ├── trace_id (fk)
│   ├── type (enum: code_edit | terminal_command | reasoning | annotation)
│   ├── timestamp (ISO, when it happened on the dev's machine)
│   ├── data (JSON, type specific payload)
│   └── sequence (int, monotonic ordering within trace)
│
└── QA Result (nullable, filled in after finalize)
    ├── tests_passed (boolean, nullable)
    ├── test_output (text, stdout/stderr from test run)
    ├── reasoning_score (1-100, averaged across judges)
    ├── methodology_score (1-100, averaged across judges)
    ├── code_quality_score (1-100, averaged across judges)
    ├── overall_score (1-100, averaged across judges)
    ├── evaluation_summary (text, LLM written assessment)
    └── judge_results (JSON array of individual judge scores)
```

**Event data payloads by type:**

- **code_edit**: `{ file_path, diff, description? }`
- **terminal_command**: `{ command, stdout?, stderr?, exit_code, cwd? }`
- **reasoning**: `{ thought, category? }` (developer thinking out loud)
- **annotation**: `{ content, context? }` (general notes)

Why I went with this structure:
- Events are append only. Makes incremental ingestion natural, no conflicts, just keep adding.
- JSON data column instead of separate tables per event type. Avoids schema sprawl and lets different event types evolve independently without migrations.
- Sequence numbers for ordering even if timestamps have clock drift between machines.
- QA results live directly on the trace since it's always 1:1.

### High-Level Technical Plan

**Stack: Node.js + TypeScript + Express + SQLite + Vercel AI SDK + OpenRouter**

The idea here is to keep things simple and move fast:
- **Express** because it's straightforward and everyone knows it. No framework magic to debug.
- **better-sqlite3** for the database. Synchronous API (no connection pool headaches), zero config, no separate DB container. WAL mode handles the concurrency we'd see in a study. If we ever needed to scale, migrating to Postgres with raw SQL is a clean path.
- **TypeScript + Zod** for validation at the API boundary. Zod schemas double as the source of truth for what we accept.
- **Vercel AI SDK + OpenRouter** for the LLM judge. `generateObject` with a zod schema gives us typed, validated scores back from the model. OpenRouter means we can swap between models (Claude, GPT, etc.) without changing code.
- **Docker** for test execution. Each PR's test suite runs in an isolated container so nothing can mess with the host.

**How a trace flows through the system:**
1. Client creates a trace (`POST /api/traces`)
2. Client streams events as they happen (`POST /api/traces/:id/events`)
3. When the dev is done, client finalizes (`POST /api/traces/:id/finalize`) with the final diff
4. Server kicks off QA: clone the repo, apply the diff, run tests in Docker, send the full trace to the LLM judge, store results
5. Client polls `GET /api/traces/:id` to check status and get results

### Scope & Trade-offs

**MVP (what's included):**
- Full CRUD for traces and events
- Incremental event ingestion (the bonus)
- Docker based test runner (env flag to disable for local dev)
- LLM quality judging via OpenRouter (env flag to disable)
- E2E tests covering the full flow
- docker-compose for one command startup

**Not in scope for MVP:**
- Auth. This is an internal research tool, not user facing. Would be the first thing to add if we went to production.
- WebSocket streaming. REST polling works fine here and is way simpler.
- File storage for huge diffs. Text in SQLite handles up to ~10MB per trace which is plenty.
- Retry logic for QA failures. If Docker or the LLM call fails, the trace goes to `failed` and you retrigger manually.
- Multi tenancy. Single DB, no study isolation. Would need this for running multiple studies in parallel.

**Intentional trade-offs:**
- SQLite over Postgres: way simpler to deploy and run. We'd hit write concurrency limits around 50+ simultaneous developers, but since we're using raw SQL the migration to Postgres is straightforward.
- Synchronous better-sqlite3: simpler code, and we're not doing enough concurrent DB work for async to matter.
- JSON columns for event data instead of normalized tables: faster to build, slightly harder to query across types. For a research tool where the heavy analysis is probably happening in Python notebooks anyway, this is the right trade-off.

### What I'd Improve Next

If this were going to production, these are the things I'd prioritize:

1. **Fail-to-pass test identification.** Right now the Docker runner runs the full test suite and tells you "tests pass." That's useful but it doesn't tell you if the fix actually resolves the specific bug. The real signal is: do the tests that were failing *before* the fix now pass *after*? I'd add a `fail_to_pass_tests` field to the finalize payload and run a three stage check: targeted tests fail on the base commit, pass after the diff, and the full suite still passes.

2. **Training data export.** The whole point of collecting this data is to train models on it. Right now traces sit in SQLite. I'd add an export endpoint that converts traces into training-ready JSONL (conversation format with tool calls), with filters for minimum score, test pass status, and difficulty range.

3. **Trajectory efficiency metrics.** Two developers can both fix the same bug, but one does it in 5 focused steps and the other flails for 50 steps with constant backtracking. Computing metrics like edit-revert ratio, reasoning density, and time-to-first-edit would let you filter for high quality trajectories automatically instead of relying solely on the LLM judge.

4. **Richer event taxonomy.** The current 4 event types (code_edit, terminal_command, reasoning, annotation) capture the basics but miss a lot of debugging signal. File reads (which files the dev looked at), search queries, git blame/log operations, and structured test results would give models a much more complete picture of the debugging workflow.

---

## Setup & Running

### Prerequisites
- Node.js 18+
- pnpm
- Docker & Docker Compose
- (Optional) OpenRouter API key for LLM judging

### Quick Start

```bash
# Clone and install
git clone https://github.com/tyler6204/telemetry-pipeline.git
cd telemetry-pipeline
cp .env.example .env
pnpm install

# Terminal 1: start the server
pnpm dev

# Terminal 2: load the expert sample trace and grab the trace id
pnpm cli demo tests/fixtures/expert-trace.json

# check the results (paste the trace id from the output above)
pnpm cli status <trace-id>
```

That's the fastest path to seeing the full pipeline in action. The `demo` command creates a trace, uploads all the events, and finalizes it. If you have `ENABLE_LLM_JUDGE=true` in your `.env`, you'll see reasoning, methodology, and code quality scores when you check the status.

You can also run with Docker Compose if you prefer:
```bash
docker-compose up --build
```

### Try It Out

The repo ships with two sample traces in `tests/fixtures/` — both are debugging the same connection pool leak bug, but one is an expert developer (systematic, hypothesis-driven) and the other is... not (shotgun debugging, console.logs everywhere, makes things actively worse).

```bash
# load both traces to compare
pnpm cli demo tests/fixtures/expert-trace.json
pnpm cli demo tests/fixtures/poor-trace.json

# list all traces to see them side by side
pnpm cli list

# check individual scores
pnpm cli status <expert-trace-id>
pnpm cli status <poor-trace-id>
```

If you have `ENABLE_LLM_JUDGE=true` and an OpenRouter API key set in your `.env`, the finalize step will automatically score each trace. The expert should score around 70-95/100 and the poor one around 15-35/100 — the LLM judge picks up on the lack of reasoning and the shotgun approach pretty reliably. Set `LLM_JUDGE_COUNT=3` to run multiple models in parallel for more reliable scores.

Without the LLM judge enabled, traces will still be created and stored — you just won't get the quality scores. Still useful for seeing how the pipeline works end to end.

#### Using the API directly

If you want to see the raw REST flow without the CLI, here's the full lifecycle with curl:

```bash
# create a trace
curl -s -X POST http://localhost:3000/api/traces \
  -H "Content-Type: application/json" \
  -d '{
    "developer_id": "tyler",
    "repo_url": "https://github.com/acme/api-gateway",
    "branch": "fix/pool-leak"
  }' | jq

# grab the trace id from the response, then add some events
curl -s -X POST http://localhost:3000/api/traces/<trace-id>/events \
  -H "Content-Type: application/json" \
  -d '{
    "events": [
      {
        "type": "reasoning",
        "timestamp": "2026-02-04T14:00:00Z",
        "data": {
          "thought": "pool is leaking connections under load, probably missing a try/finally in withConnection",
          "category": "hypothesis"
        }
      },
      {
        "type": "code_edit",
        "timestamp": "2026-02-04T14:05:00Z",
        "data": {
          "file_path": "src/db/pool.ts",
          "diff": "- const result = await fn(conn);\n- this.release(conn);\n+ try {\n+   const result = await fn(conn);\n+   return result;\n+ } finally {\n+   this.release(conn);\n+ }"
        }
      }
    ]
  }' | jq

# finalize the trace (this triggers the QA pipeline if enabled)
curl -s -X POST http://localhost:3000/api/traces/<trace-id>/finalize \
  -H "Content-Type: application/json" \
  -d '{"final_diff": "diff --git a/src/db/pool.ts b/src/db/pool.ts\n--- a/src/db/pool.ts\n+++ b/src/db/pool.ts\n@@ -49,5 +49,7 @@\n-  const result = await fn(conn);\n-  this.release(conn);\n+  try {\n+    const result = await fn(conn);\n+    return result;\n+  } finally {\n+    this.release(conn);\n+  }"}' | jq

# check the results — events, status, and QA scores all come back here
curl -s http://localhost:3000/api/traces/<trace-id> | jq
```

That's the same flow the CLI uses under the hood — create → events → finalize → poll. The CLI just adds batching and a progress bar on top.

### Environment Variables

See `.env.example` for all configuration options.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | Server port |
| `DATABASE_PATH` | No | `./data/telemetry.db` | SQLite database file path |
| `ENABLE_DOCKER_RUNNER` | No | `false` | Enable Docker based test execution |
| `GITHUB_TOKEN` | No | — | Optional token for cloning private GitHub repos during Docker QA |
| `ENABLE_LLM_JUDGE` | No | `false` | Enable LLM quality evaluation |
| `OPENROUTER_API_KEY` | If LLM enabled | — | OpenRouter API key |
| `LLM_MODEL` | No | `openai/gpt-5.2-codex` | Model override for the primary judge |
| `LLM_JUDGE_COUNT` | No | `1` | Number of LLM judges to run in parallel (1-3) |
| `DOCKER_TIMEOUT_SECONDS` | No | `300` | Max seconds for Docker test runs |
| `LOG_LEVEL` | No | `info` | Logging level (debug, info, warn, error) |

If Docker QA needs to clone private GitHub repos, set `GITHUB_TOKEN` with repo read access.

### API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/health` | Health check |
| `POST` | `/api/traces` | Create a new trace |
| `GET` | `/api/traces` | List all traces |
| `GET` | `/api/traces/:id` | Get trace with events and QA results |
| `POST` | `/api/traces/:id/events` | Add event(s) to a trace |
| `POST` | `/api/traces/:id/finalize` | Finalize trace, trigger QA pipeline |

### CLI

There's a CLI tool for interacting with the API without writing curl commands. Useful for testing and importing data.

```bash
# create a new trace
pnpm cli create --developer "tyler" --repo "https://github.com/org/repo" --branch "fix/bug-123"

# add events from a JSON file
pnpm cli events <trace-id> --file events.json

# import an OpenClaw/IDE session log (converts + uploads + finalizes in one shot)
pnpm cli import path/to/session.jsonl

# load a demo fixture (sample trace)
pnpm cli demo tests/fixtures/expert-trace.json

# run one-shot QA against a real repo/branch (create + finalize + wait)
pnpm cli qa --repo "https://github.com/org/repo" --branch "fix/bug-123" --diff-file changes.patch --wait

# finalize a trace
pnpm cli finalize <trace-id> --diff-file changes.patch

# check trace status and QA scores
pnpm cli status <trace-id>

# list all traces
pnpm cli list
```

The `import` command is the most interesting one. It takes a raw session log (JSONL format with tool calls, code edits, reasoning), converts it into our trace event format, uploads everything in batches of 50, and finalizes the trace. Shows a progress bar as it goes.

### Running Tests

```bash
# run all tests in parallel
pnpm test

# run typecheck + lint + tests together
pnpm check
```

### Development

There's a pre-commit hook (via husky) that auto-formats all staged files with prettier before each commit. It runs `pnpm format` then stages everything, so you don't have to think about formatting at all. It gets set up automatically when you `pnpm install` (the `prepare` script handles it).

### Project Structure

```
src/
├── index.ts                # Express app, middleware, graceful shutdown
├── cli.ts                  # CLI tool for interacting with the API
├── routes/
│   ├── traces.ts           # Trace and event endpoints
│   └── health.ts           # Health check
├── services/
│   ├── qa.service.ts       # QA pipeline orchestration
│   ├── docker-runner.service.ts  # Runs tests in Docker containers
│   └── llm-judge.service.ts     # LLM evaluation via OpenRouter
├── models/
│   └── trace.ts            # TypeScript types and Zod schemas
├── db/
│   ├── index.ts            # SQLite setup, migrations, helpers
│   ├── traces.repository.ts    # Trace data access
│   └── events.repository.ts    # Event data access
├── utils/
│   ├── logger.ts           # Colored leveled logger
│   ├── route-helpers.ts    # asyncHandler, error formatting
│   └── session-converter.ts    # Converts session logs to trace events
scripts/
└── convert-session-log.ts  # Standalone session log converter
tests/                       # 81 tests across 6 files (vitest, parallel)
```
