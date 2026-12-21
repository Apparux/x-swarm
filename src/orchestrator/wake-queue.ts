import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const WAKE_QUEUE_MAX_BYTES = 128 * 1024;
export const WAKE_QUEUE_MAX_EVENTS = 256;
export const WAKE_STATE_MAX_BYTES = 256 * 1024;
export const WAKE_HEARTBEAT_STALE_MS = 10_000;
export const CONVERSATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type WakeEventKind = 'completed' | 'error' | 'mention';

export type WakeEvent = {
  event_id: string;
  created_at: string;
  repo_root: string;
  swarm_id: string;
  conversation_id: string;
  member_id: string;
  kind: WakeEventKind;
  summary: string;
};

export type LeadBinding = {
  swarm_id: string;
  conversation_id: string;
  bound_at: string;
};

export type WakeConsumerState = {
  pid: number;
  heartbeat_at: string;
  stopped_at: string | null;
  agentapi_available: boolean;
  delivered_ids: string[];
  delivered_count: number;
  failed_count: number;
  last_failure: string | null;
};

export type WakeHealth = {
  enabled: boolean;
  consumer_alive: boolean;
  agentapi_available: boolean;
  lead_bound: boolean;
  lead_conversation_id: string | null;
  ready: boolean;
  reason: string;
  backlog: number;
  delivered_count: number;
  failed_count: number;
  last_failure: string | null;
  heartbeat_at: string | null;
};

export function resolveWakeDir(overrideDir?: string): string {
  return overrideDir || process.env.X_SWARM_WAKE_DIR || join(homedir(), '.gemini', 'config', 'x-swarm', 'wake');
}

export function leadBindingPath(repoRoot: string): string {
  return join(repoRoot, '.x-swarm', 'wake', 'lead.json');
}

export function redactWakeSummary(text: string, maxChars = 600): string {
  return String(text ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]')
    .replace(/\b(authorization|cookie|x-api-key|api[-_]?key|access[-_]?token|client[-_]?secret)(["']?\s*[:=]\s*["']?)(?!Bearer\s)[^\s,;"']{4,}/gi, '$1$2[redacted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

export function readBoundedFile(path: string, limit: number): string | null | undefined {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (!before) return undefined;
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) return null;
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    fd = openSync(path, flags);
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) {
      return null;
    }
    const buf = Buffer.alloc(current.size);
    for (let offset = 0; offset < buf.length;) {
      const read = readSync(fd, buf, offset, buf.length - offset, offset);
      if (read === 0) return null;
      offset += read;
    }
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function atomicWriteFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export function bindLeadConversation(repoRoot: string, swarmId: string, conversationId: string): LeadBinding {
  const trimmed = conversationId.trim();
  if (!CONVERSATION_UUID_RE.test(trimmed)) {
    throw new Error(`Invalid conversation_id UUID: ${conversationId}`);
  }
  const binding: LeadBinding = {
    swarm_id: swarmId,
    conversation_id: trimmed,
    bound_at: new Date().toISOString(),
  };
  atomicWriteFile(leadBindingPath(repoRoot), JSON.stringify(binding, null, 2) + '\n');
  return binding;
}

export function readLeadBinding(repoRoot: string, swarmId?: string): LeadBinding | null {
  const raw = readBoundedFile(leadBindingPath(repoRoot), 4096);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.swarm_id === 'string'
      && typeof parsed?.conversation_id === 'string'
      && CONVERSATION_UUID_RE.test(parsed.conversation_id)
    ) {
      if (swarmId && parsed.swarm_id !== swarmId) return null;
      return {
        swarm_id: parsed.swarm_id,
        conversation_id: parsed.conversation_id,
        bound_at: typeof parsed.bound_at === 'string' ? parsed.bound_at : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearLeadBinding(repoRoot: string): void {
  try { rmSync(leadBindingPath(repoRoot), { force: true }); } catch { /* ignore */ }
}

export function readWakeQueue(wakeDir?: string): WakeEvent[] {
  const file = join(resolveWakeDir(wakeDir), 'queue.jsonl');
  const raw = readBoundedFile(file, WAKE_QUEUE_MAX_BYTES);
  if (!raw) return [];
  const events: WakeEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (
        typeof ev?.event_id === 'string'
        && typeof ev?.repo_root === 'string'
        && typeof ev?.swarm_id === 'string'
        && typeof ev?.conversation_id === 'string'
        && CONVERSATION_UUID_RE.test(ev.conversation_id)
        && typeof ev?.member_id === 'string'
        && (ev.kind === 'completed' || ev.kind === 'error' || ev.kind === 'mention')
        && typeof ev?.summary === 'string'
      ) {
        events.push(ev as WakeEvent);
      }
    } catch { /* Skip malformed trailing/corrupt line. */ }
  }
  return events;
}

export function enqueueWakeEvent(
  event: Omit<WakeEvent, 'event_id' | 'created_at' | 'summary'> & { event_id?: string; created_at?: string; summary: string },
  wakeDir?: string,
): WakeEvent {
  if (!CONVERSATION_UUID_RE.test(event.conversation_id)) {
    throw new Error(`Invalid wake conversation_id: ${event.conversation_id}`);
  }
  const dir = resolveWakeDir(wakeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = readWakeQueue(dir);
  const full: WakeEvent = {
    event_id: event.event_id ?? `wk_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`,
    created_at: event.created_at ?? new Date().toISOString(),
    repo_root: event.repo_root,
    swarm_id: event.swarm_id,
    conversation_id: event.conversation_id,
    member_id: event.member_id,
    kind: event.kind,
    summary: redactWakeSummary(event.summary),
  };
  const next = existing.filter(item => item.event_id !== full.event_id);
  next.push(full);
  while (next.length > WAKE_QUEUE_MAX_EVENTS) next.shift();
  let serialized = next.map(item => JSON.stringify(item)).join('\n') + '\n';
  while (Buffer.byteLength(serialized, 'utf8') > WAKE_QUEUE_MAX_BYTES && next.length > 1) {
    next.shift();
    serialized = next.map(item => JSON.stringify(item)).join('\n') + '\n';
  }
  atomicWriteFile(join(dir, 'queue.jsonl'), serialized);
  return full;
}

export function readWakeConsumerState(wakeDir?: string): WakeConsumerState | null {
  const file = join(resolveWakeDir(wakeDir), 'consumer-state.json');
  const raw = readBoundedFile(file, WAKE_STATE_MAX_BYTES);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (typeof parsed?.heartbeat_at !== 'string') return null;
    return {
      pid: parsed.pid,
      heartbeat_at: parsed.heartbeat_at,
      stopped_at: typeof parsed.stopped_at === 'string' ? parsed.stopped_at : null,
      agentapi_available: Boolean(parsed.agentapi_available),
      delivered_ids: Array.isArray(parsed.delivered_ids)
        ? parsed.delivered_ids.filter((x: unknown): x is string => typeof x === 'string').slice(-512)
        : [],
      delivered_count: Number.isInteger(parsed.delivered_count) ? parsed.delivered_count : 0,
      failed_count: Number.isInteger(parsed.failed_count) ? parsed.failed_count : 0,
      last_failure: typeof parsed.last_failure === 'string' ? parsed.last_failure : null,
    };
  } catch {
    return null;
  }
}

export function readWakeHealth(params: {
  repoRoot?: string | null;
  swarmId?: string | null;
  wakeDir?: string;
  nowMs?: number;
}): WakeHealth {
  const dir = resolveWakeDir(params.wakeDir);
  const state = readWakeConsumerState(dir);
  const queue = readWakeQueue(dir);
  const binding = params.repoRoot ? readLeadBinding(params.repoRoot, params.swarmId ?? undefined) : null;
  const deliveredSet = new Set(state?.delivered_ids ?? []);
  const backlog = queue.filter(e => !deliveredSet.has(e.event_id) && (!params.swarmId || e.swarm_id === params.swarmId)).length;
  const nowMs = params.nowMs ?? Date.now();
  const heartbeatMs = state ? Date.parse(state.heartbeat_at) : NaN;
  const consumerAlive = Boolean(
    state
    && state.stopped_at === null
    && Number.isFinite(heartbeatMs)
    && nowMs - heartbeatMs <= WAKE_HEARTBEAT_STALE_MS
    && isPidAlive(state.pid),
  );
  const agentapiAvailable = Boolean(state?.agentapi_available);
  const leadBound = Boolean(binding);
  const ready = consumerAlive && agentapiAvailable && leadBound;

  let reason = 'ready';
  if (!state) reason = 'consumer_not_started';
  else if (!consumerAlive) reason = 'consumer_stale';
  else if (!agentapiAvailable) reason = 'agentapi_unavailable';
  else if (!leadBound) reason = 'lead_not_bound';

  return {
    enabled: Boolean(state || process.env.ANTIGRAVITY_LS_ADDRESS || process.env.X_SWARM_WAKE_ENABLED === '1'),
    consumer_alive: consumerAlive,
    agentapi_available: agentapiAvailable,
    lead_bound: leadBound,
    lead_conversation_id: binding?.conversation_id ?? null,
    ready,
    reason,
    backlog,
    delivered_count: state?.delivered_count ?? 0,
    failed_count: state?.failed_count ?? 0,
    last_failure: state?.last_failure ?? null,
    heartbeat_at: state?.heartbeat_at ?? null,
  };
}
