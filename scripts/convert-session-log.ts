#!/usr/bin/env npx tsx
/**
 * converts an OpenClaw .jsonl session log into trace events
 * that you can POST to /api/traces/:id/events
 *
 * usage:
 *   npx tsx scripts/convert-session-log.ts <session.jsonl>
 *   cat session.jsonl | npx tsx scripts/convert-session-log.ts
 */

import * as fs from "fs";
import * as readline from "readline";
import { Readable } from "stream";

// ── types matching the trace schema ─────────────────────────────────────────

interface CodeEditEvent {
  type: "code_edit";
  timestamp: string;
  data: {
    file_path: string;
    diff: string;
    description?: string;
  };
}

interface TerminalCommandEvent {
  type: "terminal_command";
  timestamp: string;
  data: {
    command: string;
    stdout?: string;
    stderr?: string;
    exit_code: number;
    cwd?: string;
  };
}

interface ReasoningEvent {
  type: "reasoning";
  timestamp: string;
  data: {
    thought: string;
    category?: string;
  };
}

type TraceEvent = CodeEditEvent | TerminalCommandEvent | ReasoningEvent;

// ── session log line shapes ─────────────────────────────────────────────────

interface SessionLogLine {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: SessionMessage;
  [key: string]: unknown;
}

interface SessionMessage {
  role: "user" | "assistant" | "toolResult";
  content?: ContentBlock[];
  timestamp?: number;
  [key: string]: unknown;
}

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface ToolResultDetails {
  status?: string;
  exitCode?: number;
  durationMs?: number;
  aggregated?: string;
  cwd?: string;
  diff?: string;
  [key: string]: unknown;
}

interface ToolResultMessage extends SessionMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ContentBlock[];
  details?: ToolResultDetails;
  isError?: boolean;
}

// ── conversion helpers ──────────────────────────────────────────────────────

// stash tool calls here so we can pair them with their results later
interface PendingCall {
  name: string;
  arguments: Record<string, unknown>;
  timestamp: string;
}

function toISO(ts: string | number | undefined): string {
  if (!ts) return new Date().toISOString();
  if (typeof ts === "number") return new Date(ts).toISOString();
  return ts;
}

/** tries to guess what kind of reasoning this is based on keywords */
function classifyReasoning(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes("hypothesis") || lower.includes("i think") || lower.includes("i suspect"))
    return "hypothesis";
  if (lower.includes("confirmed") || lower.includes("verified") || lower.includes("looks correct"))
    return "verification";
  if (lower.includes("found") || lower.includes("the issue") || lower.includes("root cause"))
    return "observation";
  if (lower.includes("let me") || lower.includes("i'll") || lower.includes("next step"))
    return "planning";
  return "general";
}

/** builds a diff-like string from an edit/write tool call */
function buildEditDiff(args: Record<string, unknown>): string {
  const path = (args.path || args.file_path || "") as string;
  const oldStr = (args.old_string || args.oldText || "") as string;
  const newStr = (args.new_string || args.newText || "") as string;

  if (oldStr || newStr) {
    const lines: string[] = [`--- a/${path}`, `+++ b/${path}`, `@@ @@`];
    if (oldStr) {
      for (const l of oldStr.split("\n")) lines.push(`-${l}`);
    }
    if (newStr) {
      for (const l of newStr.split("\n")) lines.push(`+${l}`);
    }
    return lines.join("\n");
  }
  // full file write — just show a preview
  const content = (args.content || "") as string;
  const preview = content.length > 200 ? content.slice(0, 200) + "…" : content;
  return `--- /dev/null\n+++ b/${path}\n@@ new file @@\n+${preview.split("\n").join("\n+")}`;
}

// ── main pipeline ───────────────────────────────────────────────────────────

async function convert(input: Readable): Promise<TraceEvent[]> {
  const events: TraceEvent[] = [];
  const pendingCalls = new Map<string, PendingCall>();

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;

    let parsed: SessionLogLine;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    if (parsed.type !== "message" || !parsed.message) continue;

    const msg = parsed.message;
    const lineTs = toISO(parsed.timestamp || msg.timestamp);

    // ── assistant messages ───────────────────────────────────────────────
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        // text → reasoning event
        if (block.type === "text" && block.text) {
          const text = block.text.trim();
          // filter out noise (short messages, system announcements)
          if (text.length < 20) continue;
          if (text.startsWith("✅")) continue;

          events.push({
            type: "reasoning",
            timestamp: lineTs,
            data: {
              thought: text,
              category: classifyReasoning(text),
            },
          });
        }

        // stash tool calls so we can pair them with results
        if (block.type === "toolCall" && block.id && block.name) {
          pendingCalls.set(block.id, {
            name: block.name,
            arguments: (block.arguments || {}) as Record<string, unknown>,
            timestamp: lineTs,
          });
        }
      }
    }

    // ── tool results ────────────────────────────────────────────────────
    if (msg.role === "toolResult") {
      const trMsg = msg as ToolResultMessage;
      const callId = trMsg.toolCallId;
      const pending = pendingCalls.get(callId);
      if (!pending) continue;
      pendingCalls.delete(callId);

      const toolName = pending.name;
      const args = pending.arguments;
      const details = trMsg.details as ToolResultDetails | undefined;
      const ts = pending.timestamp;

      // exec → terminal_command
      if (toolName === "exec") {
        const command = (args.command || "") as string;
        if (!command) continue;

        let stdout = "";
        let stderr = "";
        let exitCode = 0;
        let cwd: string | undefined;

        if (details) {
          exitCode = details.exitCode ?? 0;
          stdout = details.aggregated ?? "";
          cwd = details.cwd as string | undefined;
        }
        // fall back to content text
        if (!stdout && trMsg.content?.length) {
          const textBlock = trMsg.content.find((b) => b.type === "text");
          if (textBlock?.text) {
            stdout = textBlock.text;
          }
        }

        events.push({
          type: "terminal_command",
          timestamp: ts,
          data: {
            command,
            stdout: stdout || undefined,
            stderr: stderr || undefined,
            exit_code: exitCode,
            cwd: cwd || (args.workdir as string) || undefined,
          },
        });
      }

      // write → code_edit (new file)
      if (toolName === "write") {
        const filePath = (args.path || args.file_path || "") as string;
        if (!filePath) continue;

        events.push({
          type: "code_edit",
          timestamp: ts,
          data: {
            file_path: filePath,
            diff: buildEditDiff(args),
            description: `Create/overwrite file ${filePath.split("/").pop()}`,
          },
        });
      }

      // edit → code_edit (modification)
      if (toolName === "edit") {
        const filePath = (args.path || args.file_path || "") as string;
        if (!filePath) continue;

        let description = `Edit ${filePath.split("/").pop()}`;
        if (details?.diff) {
          description += ` (${details.diff.split("\n").filter((l: string) => l.startsWith("+") || l.startsWith("-")).length} lines changed)`;
        }

        events.push({
          type: "code_edit",
          timestamp: ts,
          data: {
            file_path: filePath,
            diff: details?.diff ? String(details.diff) : buildEditDiff(args),
            description,
          },
        });
      }
    }
  }

  return events;
}

// ── CLI entry point ─────────────────────────────────────────────────────────

async function main() {
  const filePath = process.argv[2];

  let input: Readable;
  if (filePath) {
    if (!fs.existsSync(filePath)) {
      console.error(`Error: file not found: ${filePath}`);
      process.exit(1);
    }
    input = fs.createReadStream(filePath, { encoding: "utf-8" });
  } else if (!process.stdin.isTTY) {
    input = process.stdin;
  } else {
    console.error("Usage: npx tsx scripts/convert-session-log.ts <session.jsonl>");
    console.error("       cat session.jsonl | npx tsx scripts/convert-session-log.ts");
    process.exit(1);
  }

  const events = await convert(input);

  const meta: Record<string, unknown> = {};
  if (filePath) {
    const firstLine = fs.readFileSync(filePath, "utf-8").split("\n")[0];
    try {
      const session = JSON.parse(firstLine);
      if (session.type === "session") {
        meta.session_id = session.id;
        meta.started_at = session.timestamp;
        meta.cwd = session.cwd;
      }
    } catch {
      // ignore
    }
  }

  const output = {
    _meta: {
      converted_at: new Date().toISOString(),
      source: filePath || "stdin",
      total_events: events.length,
      breakdown: {
        reasoning: events.filter((e) => e.type === "reasoning").length,
        terminal_command: events.filter((e) => e.type === "terminal_command").length,
        code_edit: events.filter((e) => e.type === "code_edit").length,
      },
      ...meta,
    },
    events,
  };

  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
