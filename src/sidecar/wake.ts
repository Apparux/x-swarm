import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  atomicWriteFile, readWakeConsumerState, readWakeQueue, redactWakeSummary, resolveWakeDir,
  type WakeConsumerState, type WakeEvent,
} from '../orchestrator/wake-queue.ts';

const LOCK_STALE_MS = 5_000;
const MAX_DELIVERED_IDS = 512;
const AGENTAPI_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_SENDS = 4;

type LockHandle = { owns: () => boolean; release: () => void };

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function tryAcquireWakeLock(dir: string): LockHandle | null {
  const lock = join(dir, 'wake.lock');
  if (lstatSync(lock, { throwIfNoEntry: false })) {
    try {
      const entries = readdirSync(lock);
      if (entries.length > 0) {
        if (entries.length !== 1 || !/^[0-9a-f]{32}\.lock$/.test(entries[0])) return null;
        const prevFile = join(lock, entries[0]);
        if (Date.now() - lstatSync(prevFile).mtimeMs <= LOCK_STALE_MS) return null;
        const pid = JSON.parse(readFileSync(prevFile, 'utf8'))?.pid;
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || isPidAlive(pid)) return null;
        unlinkSync(prevFile);
      }
      rmdirSync(lock);
    } catch {
      return null;
    }
  }
  const token = randomBytes(16).toString('hex');
  const staging = `${lock}.${token}`;
  const markerName = `${token}.lock`;
  const marker = join(lock, markerName);
  const identity = JSON.stringify({ pid: process.pid, token });
  try {
    mkdirSync(staging, { mode: 0o700 });
    writeFileSync(join(staging, markerName), identity, { mode: 0o600, flag: 'wx' });
    renameSync(staging, lock);
  } catch {
    try { unlinkSync(join(staging, markerName)); } catch { /* ignore */ }
    try { rmdirSync(staging); } catch { /* ignore */ }
    return null;
  }
  const owns = () => {
    try { return readFileSync(marker, 'utf8') === identity; }
    catch { return false; }
  };
  const release = () => {
    if (!owns()) return;
    try { unlinkSync(marker); } catch { /* ignore */ }
    try { rmdirSync(lock); } catch { /* ignore */ }
  };
  return { owns, release };
}

export function detectAgentapiAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.ANTIGRAVITY_LS_ADDRESS && env.X_SWARM_WAKE_ENABLED !== '1') return false;
  if (env.X_SWARM_WAKE_AGENTAPI_BIN) {
    try { accessSync(env.X_SWARM_WAKE_AGENTAPI_BIN, constants.X_OK); return true; }
    catch { return false; }
  }
  const rawPath = env.PATH ?? '';
  const binName = process.platform === 'win32' ? 'agentapi.exe' : 'agentapi';
  for (const segment of rawPath.split(delimiter)) {
    if (!segment) continue;
    try {
      accessSync(join(segment, binName), constants.X_OK);
      return true;
    } catch { /* keep searching */ }
  }
  return false;
}

export function defaultAgentapiSend(
  conversationId: string,
  prompt: string,
  timeoutMs = AGENTAPI_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const bin = env.X_SWARM_WAKE_AGENTAPI_BIN || 'agentapi';
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(bin, ['send-message', conversationId, prompt], {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { ...env },
    }, err => {
      if (err) rejectPromise(new Error(redactWakeSummary(err.message, 200)));
      else resolvePromise();
    });
  });
}

function formatBatchPrompt(events: WakeEvent[]): string {
  const lines = events.map(ev => `- [${ev.kind}] @${ev.member_id} (swarm ${ev.swarm_id.slice(0, 8)}): ${redactWakeSummary(ev.summary, 400)}`);
  return [
    `[x-swarm auto-wake] 收到 ${events.length} 条后台协作通知：`,
    ...lines,
    '请调用 swarm_status / board_read 核对最新状态后继续推进。',
  ].join('\n').slice(0, 8000);
}

export type WakeConsumerOptions = {
  wakeDir?: string;
  debounceMs?: number;
  pollMs?: number;
  heartbeatMs?: number;
  sendFn?: (conversationId: string, prompt: string) => Promise<void>;
  detectAgentapiFn?: () => boolean;
  now?: () => number;
};

export function createWakeConsumer(options: WakeConsumerOptions = {}) {
  const dir = resolveWakeDir(options.wakeDir);
  const statePath = join(dir, 'consumer-state.json');
  const debounceMs = options.debounceMs ?? 1500;
  const pollMs = options.pollMs ?? 300;
  const heartbeatMs = options.heartbeatMs ?? 2000;
  const sendFn = options.sendFn ?? ((cid: string, prompt: string) => defaultAgentapiSend(cid, prompt));
  const agentapiAvailable = (options.detectAgentapiFn ?? (() => detectAgentapiAvailable()))();
  const nowFn = options.now ?? (() => Date.now());

  let lock: LockHandle | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  let lastHeartbeatAt = 0;
  let deliveredIds: string[] = [];
  let deliveredSet = new Set<string>();
  let deliveredCount = 0;
  let failedCount = 0;
  let lastFailure: string | null = null;

  const pending = new Map<string, { due: number; events: WakeEvent[] }>();
  const queuedIds = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();

  function persistState(stoppedAt: string | null = null) {
    if (!lock?.owns()) return;
    const state: WakeConsumerState = {
      pid: process.pid,
      heartbeat_at: new Date(nowFn()).toISOString(),
      stopped_at: stoppedAt,
      agentapi_available: agentapiAvailable,
      delivered_ids: deliveredIds.slice(-MAX_DELIVERED_IDS),
      delivered_count: deliveredCount,
      failed_count: failedCount,
      last_failure: lastFailure,
    };
    try { atomicWriteFile(statePath, JSON.stringify(state, null, 2) + '\n'); }
    catch { /* Best-effort heartbeat persistence. */ }
  }

  function markDelivered(ids: string[]) {
    for (const id of ids) {
      if (deliveredSet.has(id)) continue;
      deliveredSet.add(id);
      deliveredIds.push(id);
      deliveredCount++;
    }
    while (deliveredIds.length > MAX_DELIVERED_IDS) {
      const removed = deliveredIds.shift();
      if (removed) deliveredSet.delete(removed);
    }
  }

  async function deliver(conversationId: string, events: WakeEvent[]) {
    if (!agentapiAvailable || !events.length) return;
    try {
      await sendFn(conversationId, formatBatchPrompt(events));
      markDelivered(events.map(e => e.event_id));
      lastFailure = null;
    } catch (err) {
      failedCount++;
      lastFailure = redactWakeSummary(err instanceof Error ? err.message : String(err), 200);
      // Do not mark delivered so next poll can inspect/surface failure; wait before retrying by keeping lastFailure.
    } finally {
      persistState(null);
    }
  }

  function tick() {
    if (stopped || !lock?.owns()) return;
    const t = nowFn();
    if (t - lastHeartbeatAt >= heartbeatMs) {
      lastHeartbeatAt = t;
      persistState(null);
    }
    const queue = readWakeQueue(dir);
    for (const ev of queue) {
      if (deliveredSet.has(ev.event_id) || queuedIds.has(ev.event_id)) continue;
      let batch = pending.get(ev.conversation_id);
      if (!batch) {
        batch = { due: t + debounceMs, events: [] };
        pending.set(ev.conversation_id, batch);
      }
      queuedIds.add(ev.event_id);
      batch.events.push(ev);
    }
    for (const [conversationId, batch] of pending) {
      if (inFlight.size >= MAX_CONCURRENT_SENDS) break;
      if (inFlight.has(conversationId) || batch.due > t) continue;
      pending.delete(conversationId);
      const task = deliver(conversationId, batch.events).finally(() => {
        inFlight.delete(conversationId);
        for (const ev of batch.events) queuedIds.delete(ev.event_id);
      });
      inFlight.set(conversationId, task);
    }
  }

  function start(): boolean {
    if (lock) return true;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    lock = tryAcquireWakeLock(dir);
    if (!lock) return false;
    const previous = readWakeConsumerState(dir);
    if (previous) {
      deliveredIds = [...previous.delivered_ids];
      deliveredSet = new Set(deliveredIds);
      deliveredCount = previous.delivered_count;
      failedCount = previous.failed_count;
      lastFailure = previous.last_failure;
    }
    lastHeartbeatAt = nowFn();
    persistState(null);
    pollTimer = setInterval(tick, pollMs);
    pollTimer.unref?.();
    tick();
    return true;
  }

  async function flush() {
    tick();
    await Promise.allSettled([...inFlight.values()]);
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    await Promise.allSettled([...inFlight.values()]);
    if (lock?.owns()) {
      persistState(new Date(nowFn()).toISOString());
      lock.release();
    }
    lock = null;
  }

  return {
    dir,
    agentapiAvailable,
    start,
    tick,
    flush,
    stop,
    get running() { return Boolean(lock?.owns()) && !stopped; },
  };
}
