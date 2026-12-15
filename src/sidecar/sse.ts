import type { IncomingMessage, ServerResponse } from 'node:http';
import { readView, type Selection } from './snapshot.ts';

type Watch = { clients: Set<ServerResponse>; lastVersion: string; timer: NodeJS.Timeout; heartbeat: NodeJS.Timeout };
const frame = (event: string, value: unknown) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
const fingerprint = (s: { repo_root: string | null; reason?: string | null; version?: string }) =>
  JSON.stringify([s.repo_root, s.reason]) + ':' + s.version;
// Non-empty versions end in the plan's mtime:size:ino tuple.
const boardVersion = (v: string) => v.endsWith(':empty') ? v : v.split(':').slice(0, -3).join(':');

const ping = ': ping\n\n';
function send(res: ServerResponse, message: string) {
  // Large plans may fill one write. Drop stalled clients rather than queue unbounded updates.
  if (res.writableNeedDrain && (message === ping || res.writableLength > 256 * 1024)) res.destroy();
  else res.write(message);
}

export function createHub() {
  const watches = new Map<string, Watch>();
  let count = 0;

  function refresh(key: string, writtenRoot?: string) {
    const w = watches.get(key)!;
    try {
      const selection: Selection = JSON.parse(key);
      const probe = readView(selection, writtenRoot ? 'snapshot' : 'version');
      if (writtenRoot ? probe.repo_root !== writtenRoot : fingerprint(probe) === w.lastVersion) return;
      const swarm = writtenRoot ? probe : readView(selection);
      const next = fingerprint(swarm);
      const reason = writtenRoot ? 'member_switched' : boardVersion(next) === boardVersion(w.lastVersion) ? 'plan_change' : 'db_change';
      const message = frame('update', { reason, swarm });
      w.lastVersion = next;
      for (const res of w.clients) send(res, message);
    } catch {
      // A replaced/unsafe board must not leave the previous workspace looking live.
      for (const res of w.clients) res.end();
    }
  }

  function subscribe(req: IncomingMessage, res: ServerResponse, selection: Selection) {
    if (count >= 32) return res.writeHead(503).end();
    const key = JSON.stringify(selection), snapshot = readView(selection);
    if (!watches.has(key)) {
      const clients = new Set<ServerResponse>();
      const timer = setInterval(() => refresh(key), 1000);
      const heartbeat = setInterval(() => { for (const client of clients) send(client, ping); }, 20_000);
      watches.set(key, { clients, lastVersion: fingerprint(snapshot), timer, heartbeat });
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
    notify(root: string) { for (const key of watches.keys()) refresh(key, root); },
    close() {
      for (const watch of watches.values()) {
        clearInterval(watch.timer);
        clearInterval(watch.heartbeat);
        for (const res of watch.clients) res.end();
        watch.clients.clear();
      }
      watches.clear();
      count = 0;
    },
  };
}
