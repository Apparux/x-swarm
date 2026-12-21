import { appendFileSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactWakeSummary } from '../orchestrator/wake-queue.ts';
import type { DriverName } from './types.ts';

export type TranscriptKind = 'system' | 'thinking' | 'tool_call' | 'tool_result' | 'assistant' | 'error';

export type TranscriptEntry = {
  idx: number;
  ts: string;
  run_id: string;
  kind: TranscriptKind;
  title?: string;
  tool?: string;
  text: string;
};

const MAX_ENTRY_CHARS = 8192;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;

function safeClip(raw: unknown, maxChars = MAX_ENTRY_CHARS): string {
  const str = typeof raw === 'string' ? raw : raw == null ? '' : (() => {
    try { return JSON.stringify(raw); } catch { return String(raw); }
  })();
  return str
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]')
    .replace(/\b(authorization|cookie|x-api-key|api[-_]?key|access[-_]?token|client[-_]?secret)(["']?\s*[:=]\s*["']?)(?!Bearer\s)[^\s,;"']{4,}/gi, '$1$2[redacted]')
    .slice(0, maxChars);
}

export function transcriptFilePath(runtimeDir: string, swarmId: string): string {
  const safeSwarm = swarmId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(runtimeDir, 'transcripts', `${safeSwarm}.jsonl`);
}

export function extractTranscriptEntryFromLine(
  driver: DriverName,
  line: string,
  runId: string,
): Omit<TranscriptEntry, 'idx'> | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let ev: Record<string, any>;
  try { ev = JSON.parse(trimmed); } catch { return null; }
  const ts = new Date().toISOString();

  if (driver === 'codex') {
    if (ev.type === 'thread.started') {
      return { ts, run_id: runId, kind: 'system', title: '会话启动', text: `thread_id=${String(ev.thread_id ?? '')}` };
    }
    if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
      const item = ev.item;
      if (item.type === 'reasoning') {
        const text = safeClip(item.text ?? item.summary ?? '');
        return text ? { ts, run_id: runId, kind: 'thinking', title: 'Thinking', text } : null;
      }
      if (item.type === 'command_execution') {
        const out = item.aggregated_output ? `\n${safeClip(item.aggregated_output, 4000)}` : '';
        return {
          ts,
          run_id: runId,
          kind: 'tool_call',
          tool: 'command_execution',
          title: redactWakeSummary(String(item.command ?? 'command'), 120),
          text: safeClip(`$ ${item.command ?? ''}${out}`),
        };
      }
      if (item.type === 'file_change') {
        return {
          ts,
          run_id: runId,
          kind: 'tool_call',
          tool: 'file_change',
          title: 'File change',
          text: safeClip(item.changes ?? item.path ?? ''),
        };
      }
      if (item.type === 'mcp_tool_call') {
        const tool = String(item.tool ?? item.name ?? 'mcp_tool');
        return {
          ts,
          run_id: runId,
          kind: item.status === 'failed' ? 'error' : 'tool_call',
          tool,
          title: tool,
          text: safeClip(item.error ?? item.arguments ?? ''),
        };
      }
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        return { ts, run_id: runId, kind: 'assistant', title: item.phase ?? 'Response', text: safeClip(item.text) };
      }
    }
    if (ev.type === 'error' || ev.type === 'turn.failed') {
      return { ts, run_id: runId, kind: 'error', title: ev.type, text: safeClip(ev.error ?? ev.message ?? ev) };
    }
    return null;
  }

  if (driver === 'claude') {
    if (ev.type === 'system' && ev.subtype === 'init') {
      return { ts, run_id: runId, kind: 'system', title: '会话启动', text: `session_id=${String(ev.session_id ?? '')}` };
    }
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          return { ts, run_id: runId, kind: 'tool_call', tool: block.name, title: block.name, text: safeClip(block.input ?? '') };
        }
        if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          return { ts, run_id: runId, kind: 'thinking', title: 'Thinking', text: safeClip(block.thinking) };
        }
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          return { ts, run_id: runId, kind: 'assistant', title: 'Assistant', text: safeClip(block.text) };
        }
      }
    }
    if (ev.type === 'result' && (ev.is_error || ev.subtype !== 'success')) {
      return { ts, run_id: runId, kind: 'error', title: String(ev.subtype ?? 'error'), text: safeClip(ev.result ?? ev.error ?? '') };
    }
    return null;
  }

  if (driver === 'agy') {
    if (ev.event === 'init') {
      return { ts, run_id: runId, kind: 'system', title: '会话启动', text: `conversation_id=${String(ev.conversation_id ?? '')}` };
    }
    if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const step = ev.step_update;
      if (step.step_type === 'tool') {
        const tool = String(step.tool_info?.name ?? step.tool_name ?? 'tool');
        return { ts, run_id: runId, kind: 'tool_call', tool, title: tool, text: safeClip(step.tool_info?.parameters ?? '') };
      }
      if (step.step_type === 'thinking' || step.step_type === 'reasoning' || step.step_type === 'thought') {
        const text = safeClip(step.thinking ?? step.thought ?? step.reasoning ?? step.text_delta ?? '');
        return text ? { ts, run_id: runId, kind: 'thinking', title: 'Thinking', text } : null;
      }
    }
    if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
      if (ev.result.status !== 'SUCCESS') {
        return { ts, run_id: runId, kind: 'error', title: String(ev.result.status ?? 'ERROR'), text: safeClip(ev.result.error ?? '') };
      }
      if (typeof ev.result.response === 'string' && ev.result.response.trim()) {
        return { ts, run_id: runId, kind: 'assistant', title: 'Response', text: safeClip(ev.result.response) };
      }
    }
  }
  return null;
}

export function createTranscriptWriter(
  runtimeDir: string,
  swarmId: string,
  runId: string,
  opts: { blind?: boolean } = {},
) {
  const dir = join(runtimeDir, 'transcripts');
  const file = transcriptFilePath(runtimeDir, swarmId);
  let nextIdx = 0;
  let bytes = 0;
  let ready = false;
  let blindPlaceholderWritten = false;

  const init = () => {
    if (ready) return;
    ready = true;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info?.isFile() && info.nlink === 1) {
        bytes = info.size;
        const existing = readFileSync(file, 'utf8');
        nextIdx = existing.split('\n').filter(Boolean).length;
      }
    } catch { /* Best-effort telemetry file. */ }
  };

  const append = (entry: Omit<TranscriptEntry, 'idx'>) => {
    init();
    if (bytes >= MAX_TRANSCRIPT_BYTES) return;
    const record: TranscriptEntry = {
      idx: nextIdx++,
      ts: entry.ts || new Date().toISOString(),
      run_id: entry.run_id || runId,
      kind: entry.kind,
      ...(entry.title ? { title: redactWakeSummary(entry.title, 120) } : {}),
      ...(entry.tool ? { tool: redactWakeSummary(entry.tool, 80) } : {}),
      text: safeClip(entry.text),
    };
    const line = JSON.stringify(record) + '\n';
    try {
      appendFileSync(file, line, { mode: 0o600 });
      bytes += Buffer.byteLength(line, 'utf8');
    } catch { /* Never break agent dispatch on transcript write failure. */ }
  };

  const writeLine = (driver: DriverName, line: string) => {
    if (opts.blind) {
      if (!blindPlaceholderWritten) {
        blindPlaceholderWritten = true;
        append({ ts: new Date().toISOString(), run_id: runId, kind: 'system', title: 'Blind draft', text: '[blind draft in progress — content redacted until reveal]' });
      }
      return;
    }
    const parsed = extractTranscriptEntryFromLine(driver, line, runId);
    if (parsed) append(parsed);
  };

  const writeFinal = (kind: 'assistant' | 'error', text: string, title?: string) => {
    if (opts.blind) {
      if (!blindPlaceholderWritten) {
        blindPlaceholderWritten = true;
        append({ ts: new Date().toISOString(), run_id: runId, kind: 'system', title: 'Blind draft', text: '[blind draft completed — content redacted until reveal]' });
      }
      return;
    }
    if (!text.trim()) return;
    append({ ts: new Date().toISOString(), run_id: runId, kind, title, text });
  };

  return { file, writeLine, writeFinal, append };
}

const VALID_MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_SWARM_ID_RE = /^[a-zA-Z0-9_-]+$/;

export function readMemberTranscript(
  repoRoot: string,
  swarmId: string,
  memberId: string,
  opts: { afterIndex?: number; beforeIndex?: number; tail?: boolean; limit?: number; kind?: TranscriptKind } = {},
): { entries: TranscriptEntry[]; total: number; next_after_index: number; has_more: boolean } {
  if (!VALID_MEMBER_ID_RE.test(memberId) || !VALID_SWARM_ID_RE.test(swarmId)) {
    return { entries: [], total: 0, next_after_index: -1, has_more: false };
  }
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 60)));
  const file = transcriptFilePath(join(repoRoot, '.x-swarm', 'runtime', memberId), swarmId);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.nlink !== 1 || info.size > MAX_READ_BYTES) {
    return { entries: [], total: 0, next_after_index: -1, has_more: false };
  }
  const all: TranscriptEntry[] = [];
  try {
    const raw = readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed?.idx === 'number' && typeof parsed?.kind === 'string' && typeof parsed?.text === 'string') {
          all.push(parsed as TranscriptEntry);
        }
      } catch { /* Skip malformed line. */ }
    }
  } catch {
    return { entries: [], total: 0, next_after_index: -1, has_more: false };
  }

  const filtered = opts.kind ? all.filter(e => e.kind === opts.kind) : all;
  let slice: TranscriptEntry[];
  let hasMore = false;
  if (typeof opts.beforeIndex === 'number') {
    const eligible = filtered.filter(e => e.idx < opts.beforeIndex!);
    hasMore = eligible.length > limit;
    slice = eligible.slice(Math.max(0, eligible.length - limit));
  } else if (typeof opts.afterIndex === 'number') {
    const eligible = filtered.filter(e => e.idx > opts.afterIndex!);
    hasMore = eligible.length > limit;
    slice = eligible.slice(0, limit);
  } else if (opts.tail !== false) {
    hasMore = filtered.length > limit;
    slice = filtered.slice(Math.max(0, filtered.length - limit));
  } else {
    hasMore = filtered.length > limit;
    slice = filtered.slice(0, limit);
  }
  return {
    entries: slice,
    total: filtered.length,
    next_after_index: slice.length ? slice[slice.length - 1].idx : (opts.afterIndex ?? -1),
    has_more: hasMore,
  };
}
