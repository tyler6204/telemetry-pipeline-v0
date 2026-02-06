// session-converter.ts
//
// converts openclaw .jsonl session logs into our trace event format.
// used by both the standalone script and the cli import command.

import * as fs from 'fs';
import * as readline from 'readline';
import { Readable } from 'stream';

// MARK: Types

export interface CodeEditEvent {
  type: 'code_edit';
  timestamp: string;
  data: {
    file_path: string;
    diff: string;
    description?: string;
  };
}

export interface TerminalCommandEvent {
  type: 'terminal_command';
  timestamp: string;
  data: {
    command: string;
    stdout?: string;
    stderr?: string;
    exit_code: number;
    cwd?: string;
  };
}

export interface ReasoningEvent {
  type: 'reasoning';
  timestamp: string;
  data: {
    thought: string;
    category?: string;
  };
}

export type TraceEvent = CodeEditEvent | TerminalCommandEvent | ReasoningEvent;

// MARK: Session Log Shapes

interface SessionLogLine {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: SessionMessage;
  cwd?: string;
  [key: string]: unknown;
}

interface SessionMessage {
  role: 'user' | 'assistant' | 'toolResult';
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
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: ContentBlock[];
  details?: ToolResultDetails;
  isError?: boolean;
}

// MARK: Conversion Helpers

interface PendingCall {
  name: string;
  arguments: Record<string, unknown>;
  timestamp: string;
}

function toISO(ts: string | number | undefined): string {
  if (!ts) return new Date().toISOString();
  if (typeof ts === 'number') return new Date(ts).toISOString();
  return ts;
}

// auto-classify what kind of reasoning this is based on keywords
export function classifyReasoning(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes('hypothesis') || lower.includes('i think') || lower.includes('i suspect'))
    return 'hypothesis';
  if (lower.includes('confirmed') || lower.includes('verified') || lower.includes('looks correct'))
    return 'verification';
  if (lower.includes('found') || lower.includes('the issue') || lower.includes('root cause'))
    return 'observation';
  if (lower.includes('let me') || lower.includes("i'll") || lower.includes('next step'))
    return 'planning';
  return 'general';
}

// reconstruct a diff from the tool call args
export function buildEditDiff(args: Record<string, unknown>): string {
  const path = (args.path || args.file_path || '') as string;
  const oldStr = (args.old_string || args.oldText || '') as string;
  const newStr = (args.new_string || args.newText || '') as string;

  if (oldStr || newStr) {
    const lines: string[] = [`--- a/${path}`, `+++ b/${path}`, `@@ @@`];
    if (oldStr) {
      for (const l of oldStr.split('\n')) lines.push(`-${l}`);
    }
    if (newStr) {
      for (const l of newStr.split('\n')) lines.push(`+${l}`);
    }
    return lines.join('\n');
  }
  // full file write, just show a preview
  const content = (args.content || '') as string;
  const preview = content.length > 200 ? content.slice(0, 200) + '…' : content;
  return `--- /dev/null\n+++ b/${path}\n@@ new file @@\n+${preview.split('\n').join('\n+')}`;
}

// MARK: Main Conversion Pipeline

// stream through a jsonl file line by line, pull out the stuff we care about
export async function convertSessionLog(input: Readable): Promise<TraceEvent[]> {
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

    if (parsed.type !== 'message' || !parsed.message) continue;

    const msg = parsed.message;
    const lineTs = toISO(parsed.timestamp || msg.timestamp);

    // MARK: Assistant Messages
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          const text = block.text.trim();
          if (text.length < 20) continue;
          if (text.startsWith('✅')) continue;

          events.push({
            type: 'reasoning',
            timestamp: lineTs,
            data: {
              thought: text,
              category: classifyReasoning(text),
            },
          });
        }

        if (block.type === 'toolCall' && block.id && block.name) {
          pendingCalls.set(block.id, {
            name: block.name,
            arguments: (block.arguments || {}) as Record<string, unknown>,
            timestamp: lineTs,
          });
        }
      }
    }

    // MARK: Tool Results
    if (msg.role === 'toolResult') {
      const trMsg = msg as ToolResultMessage;
      const callId = trMsg.toolCallId;
      const pending = pendingCalls.get(callId);
      if (!pending) continue;
      pendingCalls.delete(callId);

      const toolName = pending.name;
      const args = pending.arguments;
      const details = trMsg.details as ToolResultDetails | undefined;
      const ts = pending.timestamp;

      if (toolName === 'exec') {
        const command = (args.command || '') as string;
        if (!command) continue;

        let stdout = '';
        const stderr = '';
        let exitCode = 0;
        let cwd: string | undefined;

        if (details) {
          exitCode = details.exitCode ?? 0;
          stdout = details.aggregated ?? '';
          cwd = details.cwd as string | undefined;
        }
        if (!stdout && trMsg.content?.length) {
          const textBlock = trMsg.content.find((b) => b.type === 'text');
          if (textBlock?.text) {
            stdout = textBlock.text;
          }
        }

        events.push({
          type: 'terminal_command',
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

      if (toolName === 'write') {
        const filePath = (args.path || args.file_path || '') as string;
        if (!filePath) continue;

        events.push({
          type: 'code_edit',
          timestamp: ts,
          data: {
            file_path: filePath,
            diff: buildEditDiff(args),
            description: `Create/overwrite file ${filePath.split('/').pop()}`,
          },
        });
      }

      if (toolName === 'edit') {
        const filePath = (args.path || args.file_path || '') as string;
        if (!filePath) continue;

        let description = `Edit ${filePath.split('/').pop()}`;
        if (details?.diff) {
          description += ` (${details.diff.split('\n').filter((l: string) => l.startsWith('+') || l.startsWith('-')).length} lines changed)`;
        }

        events.push({
          type: 'code_edit',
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

// MARK: Metadata Extraction

export interface SessionMeta {
  session_id?: string;
  started_at?: string;
  cwd?: string;
}

// grab session id and other meta from the first line of the log file
export function extractSessionMeta(filePath: string): SessionMeta {
  const meta: SessionMeta = {};
  try {
    const firstLine = fs.readFileSync(filePath, 'utf-8').split('\n')[0];
    const session = JSON.parse(firstLine);
    if (session.type === 'session') {
      meta.session_id = session.id;
      meta.started_at = session.timestamp;
      meta.cwd = session.cwd;
    }
  } catch {
    // ignore
  }
  return meta;
}
