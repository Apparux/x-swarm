import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEffortLevel, type DriverName, type EffortLevel, type LiveActivity } from './types.ts';

const MAX_TEXT = 120;
const MAX_ACTIVITY_BYTES = 4096;
const MAX_RUN_META_BYTES = 4096;
const MAX_LAST_RUN_BYTES = 512 * 1024;
const STALE_MS = 15 * 60 * 1000;

function compactPath(raw: unknown) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const parts = s.split(/[/\\]+/).filter(Boolean);
  if (parts.length <= 2) return s;
  return `…/${parts.slice(-2).join('/')}`;
}

function clip(raw: unknown, max = MAX_TEXT) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s;
}

function firstLine(raw: unknown, max = 84) {
  const line = String(raw ?? '')
    .split('\n')
    .map(l => l.replace(/^\s*(?:[#>*`-]+|\*\*)\s*/, '').replace(/\*\*/g, '').trim())
    .find(Boolean);
  return line ? clip(line, max) : '';
}

function canonicalTool(name: string) {
  const raw = String(name || '').trim();
  if (raw.startsWith('mcp__x_swarm__')) return raw.slice('mcp__x_swarm__'.length);
  if (raw.startsWith('mcp_x-swarm_control_')) return raw.slice('mcp_x-swarm_control_'.length);
  return raw;
}

export function formatToolActivity(toolName: string, params?: Record<string, unknown> | null): LiveActivity {
  const name = canonicalTool(toolName);
  const lower = name.toLowerCase();
  const p = params ?? {};
  const path = compactPath(p.Path ?? p.path ?? p.file_path ?? p.TargetFile ?? p.AbsolutePath ?? p.SearchPath ?? p.DirectoryPath);
  const cmd = clip(p.CommandLine ?? p.command ?? p.cmd, 64);
  const pattern = clip(p.pattern ?? p.Query ?? p.query ?? p.Pattern, 56);

  let text: string;
  if (lower === 'read' || lower === 'read_file' || lower === 'view_file') {
    text = path ? `Reading ${path}` : 'Reading file';
  } else if (lower === 'edit' || lower === 'edit_file' || lower === 'write' || lower === 'write_file' || lower === 'write_to_file' || lower === 'replace_file_content' || lower === 'multi_replace_file_content') {
    text = path ? `Editing ${path}` : 'Editing file';
  } else if (lower === 'bash' || lower === 'run_command' || lower === 'command_execution') {
    text = cmd ? `Running ${cmd}` : 'Running command';
  } else if (lower === 'grep' || lower === 'grep_search' || lower === 'glob' || lower === 'find_by_name' || lower === 'web_search' || lower === 'search_web') {
    text = pattern ? `Searching ${pattern}` : (path ? `Scanning ${path}` : 'Searching workspace');
  } else {
    text = name ? `Calling ${name}` : 'Running tool';
  }
  return { text: clip(text, MAX_TEXT), kind: 'tool', updated_at: new Date().toISOString() };
}

export function extractActivityFromLine(driver: DriverName, line: string): LiveActivity | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let ev: Record<string, any>;
  try { ev = JSON.parse(trimmed); } catch { return null; }

  if (driver === 'codex') {
    if (ev.type === 'thread.started') {
      return { text: 'Starting session…', kind: 'thinking', updated_at: new Date().toISOString() };
    }
    if (ev.type === 'turn.started') {
      return { text: 'Thinking…', kind: 'thinking', updated_at: new Date().toISOString() };
    }
    if ((ev.type === 'item.started' || ev.type === 'item.completed') && ev.item && typeof ev.item === 'object') {
      const item = ev.item;
      if (item.type === 'command_execution') {
        return formatToolActivity('command_execution', { command: item.command });
      }
      if (item.type === 'file_change') {
        const firstPath = Array.isArray(item.changes) ? item.changes[0]?.path : item.path;
        return formatToolActivity('edit_file', { path: firstPath });
      }
      if (item.type === 'mcp_tool_call') {
        return formatToolActivity(String(item.tool ?? item.name ?? 'mcp_tool'), item.arguments);
      }
      if (item.type === 'web_search') {
        return formatToolActivity('web_search', { query: item.query });
      }
      if (item.type === 'reasoning') {
        const summary = firstLine(item.text ?? item.summary);
        if (summary) return { text: summary, kind: 'thinking', updated_at: new Date().toISOString() };
      }
    }
    return null;
  }

  if (driver === 'claude') {
    if (ev.type === 'system' && ev.subtype === 'init') {
      return { text: 'Starting session…', kind: 'thinking', updated_at: new Date().toISOString() };
    }
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      for (let i = ev.message.content.length - 1; i >= 0; i--) {
        const block = ev.message.content[i];
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          return formatToolActivity(block.name, block.input);
        }
        if (block?.type === 'thinking') {
          const summary = firstLine(block.thinking);
          if (summary) return { text: summary, kind: 'thinking', updated_at: new Date().toISOString() };
        }
      }
    }
    return null;
  }

  if (driver === 'agy') {
    if (ev.event === 'init') {
      return { text: 'Starting session…', kind: 'thinking', updated_at: new Date().toISOString() };
    }
    if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const step = ev.step_update;
      if (step.step_type === 'tool') {
        const name = String(step.tool_info?.name ?? step.tool_name ?? 'tool');
        return formatToolActivity(name, step.tool_info?.parameters);
      }
      if (step.subagent_info) {
        const role = Array.isArray(step.subagent_info.subagents) ? step.subagent_info.subagents[0]?.role : '';
        return {
          text: clip(role ? `Delegating to ${role}` : 'Running subagent', MAX_TEXT),
          kind: 'tool',
          updated_at: new Date().toISOString(),
        };
      }
      if (step.step_type === 'agent_response' && step.state === 'ACTIVE') {
        const summary = firstLine(step.text_delta);
        return { text: summary || 'Writing response…', kind: 'thinking', updated_at: new Date().toISOString() };
      }
      if (
        step.step_type === 'thinking' || step.step_type === 'reasoning' || step.step_type === 'thought' ||
        step.thinking != null || step.thought != null || step.reasoning != null ||
        step.state === 'ACTIVE'
      ) {
        const summary = firstLine(step.thinking ?? step.thought ?? step.reasoning ?? step.text_delta ?? step.summary);
        return { text: summary || 'Thinking…', kind: 'thinking', updated_at: new Date().toISOString() };
      }
    }
    return null;
  }

  return null;
}

export function extractSessionIdFromLine(driver: DriverName, line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let ev: Record<string, any>;
  try { ev = JSON.parse(trimmed); } catch { return null; }

  if (driver === 'codex') {
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id.trim()) {
      return ev.thread_id.trim();
    }
    return null;
  }
  if (driver === 'claude') {
    if (typeof ev.session_id === 'string' && ev.session_id.trim()) {
      return ev.session_id.trim();
    }
    return null;
  }
  if (driver === 'agy') {
    if (ev.event === 'init' && typeof ev.conversation_id === 'string' && ev.conversation_id.trim()) {
      return ev.conversation_id.trim();
    }
    if (ev.event === 'result' && typeof ev.result?.conversation_id === 'string' && ev.result.conversation_id.trim()) {
      return ev.result.conversation_id.trim();
    }
    return null;
  }
  return null;
}

export function activityFilePath(runtimeDir: string) {
  return join(runtimeDir, 'activity.json');
}

export function writeMemberActivity(runtimeDir: string, swarmId: string, activity: LiveActivity) {
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const file = activityFilePath(runtimeDir);
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ swarm_id: swarmId, ...activity }));
    renameSync(tmp, file);
  } catch { /* Non-fatal telemetry write. */ }
}

export function clearMemberActivity(runtimeDir: string) {
  try { rmSync(activityFilePath(runtimeDir), { force: true }); } catch { /* Ignore cleanup failure. */ }
}

export function readMemberActivity(repoRoot: string, swarmId: string, memberId: string): LiveActivity | null {
  try {
    const file = join(repoRoot, '.x-swarm', 'runtime', memberId, 'activity.json');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info || !info.isFile() || info.nlink !== 1 || info.size > MAX_ACTIVITY_BYTES) return null;
    if (Date.now() - info.mtimeMs > STALE_MS) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.swarm_id !== swarmId || typeof parsed.text !== 'string' || !parsed.text.trim()) return null;
    return {
      text: clip(parsed.text, MAX_TEXT),
      kind: parsed.kind === 'thinking' ? 'thinking' : 'tool',
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : info.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

export function statActivityRev(repoRoot: string, workingMemberIds: string[]): string {
  if (!workingMemberIds.length) return '0';
  const parts: string[] = [];
  const nowMs = Date.now();
  for (const id of workingMemberIds) {
    try {
      const info = lstatSync(join(repoRoot, '.x-swarm', 'runtime', id, 'activity.json'), { throwIfNoEntry: false });
      if (info?.isFile() && info.nlink === 1 && info.size <= MAX_ACTIVITY_BYTES && nowMs - info.mtimeMs <= STALE_MS) {
        parts.push(`${id}=${Math.floor(info.mtimeMs)}.${info.size}`);
      }
    } catch { /* ignore */ }
  }
  return parts.length ? parts.join(',') : '0';
}

export function statLastRunRev(repoRoot: string, errorMemberIds: string[]): string {
  if (!errorMemberIds.length) return '0';
  const parts: string[] = [];
  for (const id of errorMemberIds) {
    try {
      const info = lstatSync(join(repoRoot, '.x-swarm', 'runtime', id, 'last-run.json'), { throwIfNoEntry: false });
      if (info?.isFile() && info.nlink === 1 && info.size <= MAX_LAST_RUN_BYTES) {
        parts.push(`${id}=${Math.floor(info.mtimeMs)}.${info.size}`);
      }
    } catch { /* ignore */ }
  }
  return parts.length ? parts.join(',') : '0';
}

export type EffortSource = 'explicit' | 'embedded' | 'config' | 'model_default' | 'unknown';

export type MemberRunMeta = {
  pid: number;
  swarm_id: string;
  run_id: string | null;
  started_at: number | null;
  timeout_ms: number | null;
  driver?: DriverName | null;
  model?: string | null;
  effort?: EffortLevel | null;
  effective_effort?: EffortLevel | null;
  effort_source?: EffortSource | null;
};

function isDriverName(value: unknown): value is DriverName {
  return value === 'agy' || value === 'claude' || value === 'codex';
}

function isEffortSource(value: unknown): value is EffortSource {
  return value === 'explicit' || value === 'embedded' || value === 'config' || value === 'model_default' || value === 'unknown';
}

export function readMemberRunMeta(repoRoot: string, swarmId: string, memberId: string): MemberRunMeta | null {
  try {
    const file = join(repoRoot, '.x-swarm', 'runtime', memberId, 'run.pid');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info || !info.isFile() || info.nlink !== 1 || info.size > MAX_RUN_META_BYTES) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.swarm_id !== swarmId || typeof parsed?.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    const meta: MemberRunMeta = {
      pid: parsed.pid,
      swarm_id: swarmId,
      run_id: typeof parsed.run_id === 'string' && parsed.run_id.trim() ? parsed.run_id : null,
      started_at: typeof parsed.started_at === 'number' && Number.isFinite(parsed.started_at) ? parsed.started_at : null,
      timeout_ms: typeof parsed.timeout_ms === 'number' && Number.isFinite(parsed.timeout_ms) ? parsed.timeout_ms : null,
    };
    if (isDriverName(parsed.driver)) meta.driver = parsed.driver;
    if (typeof parsed.model === 'string' && parsed.model.trim()) meta.model = parsed.model.trim();
    else if (parsed.model === null) meta.model = null;
    if (isEffortLevel(parsed.effort)) meta.effort = parsed.effort;
    else if (parsed.effort === null) meta.effort = null;
    if (isEffortLevel(parsed.effective_effort)) meta.effective_effort = parsed.effective_effort;
    else if (parsed.effective_effort === null) meta.effective_effort = null;
    if (isEffortSource(parsed.effort_source)) meta.effort_source = parsed.effort_source;
    return meta;
  } catch {
    return null;
  }
}

export type PersistedRunRecord = {
  swarm_id: string;
  member_id: string;
  run_id: string;
  started_at: number;
  finished_at: number;
  timeout_ms: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
};

export function writeLastRunRecord(runtimeDir: string, record: PersistedRunRecord) {
  const file = join(runtimeDir, 'last-run.json');
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    mkdirSync(runtimeDir, { recursive: true });
    let serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_LAST_RUN_BYTES && record.ok && record.result && typeof record.result.text === 'string') {
      const capped = Buffer.from(record.result.text, 'utf8');
      let end = Math.min(capped.length, 256 * 1024);
      while (end > 0 && (capped[end] & 0xc0) === 0x80) end--;
      const trimmedRecord: PersistedRunRecord = {
        ...record,
        result: { ...record.result, text: capped.toString('utf8', 0, end) + '\n…[truncated in last-run cache]' },
      };
      serialized = JSON.stringify(trimmedRecord);
    }
    writeFileSync(tmp, serialized, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export function readLastRunRecord(repoRoot: string, swarmId: string, memberId: string): PersistedRunRecord | null {
  try {
    const file = join(repoRoot, '.x-swarm', 'runtime', memberId, 'last-run.json');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info || !info.isFile() || info.nlink !== 1 || info.size > MAX_LAST_RUN_BYTES) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.swarm_id !== swarmId || parsed?.member_id !== memberId || typeof parsed?.run_id !== 'string') return null;
    return parsed as PersistedRunRecord;
  } catch {
    return null;
  }
}
