# Scripts

## convert-session-log.ts

Converts an OpenClaw `.jsonl` session log into the telemetry-pipeline trace event format (`CreateEventInput[]` as defined in `src/models/trace.ts`).

### Usage

```bash
# From a file
npx tsx scripts/convert-session-log.ts <path-to-session.jsonl>

# From stdin
cat session.jsonl | npx tsx scripts/convert-session-log.ts
```

### Output

Writes a JSON object to stdout with the shape:

```json
{
  "_meta": {
    "converted_at": "...",
    "source": "...",
    "total_events": 52,
    "breakdown": { "reasoning": 35, "terminal_command": 6, "code_edit": 11 },
    "session_id": "...",
    "started_at": "...",
    "cwd": "..."
  },
  "events": [
    { "type": "reasoning", "timestamp": "...", "data": { "thought": "...", "category": "..." } },
    { "type": "terminal_command", "timestamp": "...", "data": { "command": "...", "exit_code": 0 } },
    { "type": "code_edit", "timestamp": "...", "data": { "file_path": "...", "diff": "..." } }
  ]
}
```

The `events` array conforms to the `CreateEventsSchema` defined in `src/models/trace.ts` and can be posted directly to `POST /api/traces/:id/events`.

### Event Mapping

| Session log element         | Trace event type     |
|-----------------------------|----------------------|
| Assistant text blocks       | `reasoning`          |
| `exec` tool call + result   | `terminal_command`   |
| `write` tool call + result  | `code_edit` (create) |
| `edit` tool call + result   | `code_edit` (modify) |

The converter pairs tool calls with their results using `toolCallId` to build complete events (e.g., it needs the exit code from the result to populate a `terminal_command` event).

### Notes

- `annotation` events are not produced by this converter—they're intended to be added manually or by other pipeline stages.
- Very short assistant text blocks (<20 chars) and system announcements are filtered out to reduce noise.
- Reasoning events are auto-classified into categories: `hypothesis`, `verification`, `observation`, `planning`, or `general`.
