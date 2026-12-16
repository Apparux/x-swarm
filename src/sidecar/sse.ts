import { lstatSync, watch as watchFs, type FSWatcher } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Selection } from './snapshot.ts';

type ReadViewFn = typeof import('./snapshot.ts').readView;
type Watch = {
  clients: Set<ServerResponse>;
  lastVersion: string;
  timer: NodeJS.Timeout;
  heartbeat: NodeJS.Timeout;
  debounce: NodeJS.Timeout | null;
  watchedDir: string | null;
  watcher: FSWatcher | null;
  watchedRuntimeDir: string | null;
  runtimeWatcher: FSWatcher | null;
};

const frame = (event: string, value: unknown) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
const fingerprint = (s: { repo_root: string | null; reason?: string | null; version?: string }) =>
  JSON.stringify([s.repo_root, s.reason]) + ':' + s.version;
// Non-empty versions end in the plan's mtime:size:ino tuple.
const boardVersion = (v: string) => v.endsWith(':empty') ? v : v.split(':').slice(0, -3).join(':');

const ping = ': ping\n\n';
function send(res: ServerResponse, message: string) {
  if (res.destroyed || res.closed || res.writableEnded) return;
  // Large plans may fill one write. Drop stalled clients rather than queue unbounded updates.
  if (res.writableNeedDrain && (message === ping || res.writableLength > 256 * 1024)) res.destroy();
  else res.write(message);
}

function closeRuntimeWatcher(w: Watch) {
  if (w.runtimeWatcher) {
    try { w.runtimeWatcher.close(); } catch { /* ignore */ }
    w.runtimeWatcher = null;
    w.watchedRuntimeDir = null;
  }
}

function closeWatcher(w: Watch) {
  if (w.debounce) {
    clearTimeout(w.debounce);
    w.debounce = null;
  }
  if (w.watcher) {
    try { w.watcher.close(); } catch { /* ignore */ }
    w.watcher = null;
    w.watchedDir = null;
  }
  closeRuntimeWatcher(w);
}

export function createHub() {
  const watches = new Map<string, Watch>();
  let count = 0;
  let readViewFn: ReadViewFn | null = null;

  function scheduleRefresh(key: string, w: Watch) {
    if (!watches.has(key) || w.debounce) return;
    w.debounce = setTimeout(() => {
      w.debounce = null;
      if (watches.has(key)) refresh(key);
    }, 45);
  }

  function ensureFsWatch(key: string, w: Watch, repoRoot: string | null) {
    const dir = repoRoot ? join(repoRoot, '.x-swarm') : null;
    if (!dir) {
      closeWatcher(w);
      return;
    }
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory()) {
      closeWatcher(w);
      return;
    }
    const trigger = () => scheduleRefresh(key, w);
    if (w.watchedDir !== dir || !w.watcher) {
      closeWatcher(w);
      try {
        // Non-recursive on .x-swarm root: covers board.db/-wal/plan.json without watching .x-swarm/wt/* build storms.
        w.watcher = watchFs(dir, { persistent: false, recursive: false }, trigger);
        w.watcher.on('error', () => closeWatcher(w));
        w.watchedDir = dir;
      } catch {
        w.watcher = null;
        w.watchedDir = null;
      }
    }
    const runtimeDir = join(dir, 'runtime');
    const runtimeInfo = lstatSync(runtimeDir, { throwIfNoEntry: false });
    if (!runtimeInfo?.isDirectory()) {
      closeRuntimeWatcher(w);
      return;
    }
    if (w.watchedRuntimeDir === runtimeDir && w.runtimeWatcher) return;
    closeRuntimeWatcher(w);
    try {
      w.runtimeWatcher = watchFs(runtimeDir, { persistent: false, recursive: true }, trigger);
      w.runtimeWatcher.on('error', () => closeRuntimeWatcher(w));
      w.watchedRuntimeDir = runtimeDir;
    } catch {
      try {
        w.runtimeWatcher = watchFs(runtimeDir, { persistent: false, recursive: false }, trigger);
        w.runtimeWatcher.on('error', () => closeRuntimeWatcher(w));
        w.watchedRuntimeDir = runtimeDir;
      } catch {
        w.runtimeWatcher = null;
        w.watchedRuntimeDir = null;
      }
    }
  }

  function refresh(key: string, writtenRoot?: string, explicitReason?: string) {
    const w = watches.get(key);
    if (!w || !readViewFn) return;
    if (writtenRoot && w.debounce) {
      clearTimeout(w.debounce);
      w.debounce = null;
    }
    try {
      const selection: Selection = JSON.parse(key);
      const probe = readViewFn(selection, writtenRoot ? 'snapshot' : 'version');
      ensureFsWatch(key, w, probe.repo_root ?? null);
      if (writtenRoot ? probe.repo_root !== writtenRoot : fingerprint(probe) === w.lastVersion) return;
      const swarm = writtenRoot ? probe : readViewFn(selection);
      const next = fingerprint(swarm);
      const reason = writtenRoot
        ? (explicitReason ?? 'member_switched')
        : boardVersion(next) === boardVersion(w.lastVersion) ? 'plan_change' : 'db_change';
      const message = frame('update', { reason, swarm });
      w.lastVersion = next;
      for (const res of w.clients) send(res, message);
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'DATABASE_BUSY') return;
      // A replaced/unsafe board must not leave the previous workspace looking live.
      for (const res of w.clients) res.end();
    }
  }

  function subscribe(req: IncomingMessage, res: ServerResponse, selection: Selection, readView: ReadViewFn) {
    if (req.destroyed || res.destroyed || res.closed || res.writableEnded) return;
    readViewFn = readView;
    if (count >= 32) return res.writeHead(503).end();
    const key = JSON.stringify(selection), snapshot = readView(selection);
    if (req.destroyed || res.destroyed || res.closed || res.writableEnded) return;
    if (!watches.has(key)) {
      const clients = new Set<ServerResponse>();
      const timer = setInterval(() => refresh(key), 1000);
      const heartbeat = setInterval(() => { for (const client of clients) send(client, ping); }, 20_000);
      const w: Watch = {
        clients, lastVersion: fingerprint(snapshot), timer, heartbeat, debounce: null,
        watchedDir: null, watcher: null, watchedRuntimeDir: null, runtimeWatcher: null,
      };
      watches.set(key, w);
      ensureFsWatch(key, w, snapshot.repo_root ?? null);
    }
    const watch = watches.get(key)!;
    watch.clients.add(res);
    count++;
    function remove() {
      if (!watch.clients.delete(res)) return;
      count--;
      if (!watch.clients.size) {
        clearInterval(watch.timer);
        clearInterval(watch.heartbeat);
        closeWatcher(watch);
        watches.delete(key);
      }
    }
    // On modern Node the incoming GET can be complete while its response is still streaming.
    req.on('close', () => { if (!req.complete || res.destroyed) remove(); });
    res.on('close', remove).on('error', remove);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    send(res, frame('snapshot', snapshot));
  }

  return {
    subscribe, get connections() { return count; }, get activeWatches() { return watches.size; },
    notify(root: string, reason = 'member_switched') { for (const key of watches.keys()) refresh(key, root, reason); },
    close() {
      for (const watch of watches.values()) {
        clearInterval(watch.timer);
        clearInterval(watch.heartbeat);
        closeWatcher(watch);
        for (const res of watch.clients) res.end();
        watch.clients.clear();
      }
      watches.clear();
      count = 0;
    },
  };
}
