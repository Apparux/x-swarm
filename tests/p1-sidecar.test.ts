import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { initRepo } from './helpers.ts';
import { appendEvent, BoardError, castVerdict, getMember, immediate, openBoardDb } from '../src/db/board.ts';
import { clearMemberActivity, writeMemberActivity } from '../src/drivers/activity.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';
import { readView, shutdownBackgroundTasks, triggerCoordinatorTurn } from '../src/sidecar/snapshot.ts';
import { createHub } from '../src/sidecar/sse.ts';

function tmpRepo(t: TestContext, prefix = '/tmp/x-swarm-p1-') {
  const root = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-p1-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

async function openSse(url: string, path = '/api/swarm/events') {
  const res = await fetch(url + path);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body!.getReader();
  let buffer = '';
  async function next(expectedEvent?: string) {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done, 'SSE stream closed unexpectedly');
      buffer += Buffer.from(chunk.value).toString();
    }
    const end = buffer.indexOf('\n\n');
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    if (frame.startsWith(':')) return next(expectedEvent);
    const [nameLine, dataLine] = frame.split('\n');
    const event = nameLine.replace(/^event:\s*/, '');
    if (expectedEvent) assert.equal(event, expectedEvent);
    return { event, data: JSON.parse(dataLine.slice(6)) };
  }
  return { next, cancel: () => reader.cancel() };
}

function getDeadPid() {
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(res.pid && res.pid > 0);
  return res.pid;
}

// ---------------------------------------------------------------------------
// Item 1: POST /api/swarm/coordinator/run mode restriction, TOCTOU lock,
// cross-active-swarm & dead run.pid check, pre-launch failure reset
// ---------------------------------------------------------------------------
test('P1-1: coordinator/run rejects write mode, eliminates double-click TOCTOU, handles cross-swarm busy & dead run.pid, and resets on pre-launch error', { timeout: 10000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'coord-hardening', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'worker', driver: 'codex', mode: 'write' }],
  });
  db.prepare("UPDATE members SET driver='codex', model=NULL, effort=NULL WHERE swarm_id=? AND member_id='coordinator'").run(swarmId);

  const countFile = join(root, '.x-swarm/fake-codex-runs.txt');
  const binDir = makeFakeBin(t, 'codex', `#!/bin/sh
[ "$1" = "features" ] && exit 1
echo run >> "${countFile}"
sleep 0.25
printf '%s\n' '{"type":"thread.started","thread_id":"fake-coord-sess"}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"ok"}}'
`);
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const app = await createSidecarServer({ port: 0, repoRoot: root, token: 'p1-tok' });
  t.after(app.close);
  const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'p1-tok' };

  // 1a. Reject mode: "write" with 400 and keep coordinator idle.
  const writeAttempt = await fetch(app.url + '/api/swarm/coordinator/run', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'write' }),
  });
  assert.equal(writeAttempt.status, 400);
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'waiting');

  // 1b. Concurrent double-click: strictly one 202 and one 409 MEMBER_BUSY, single CLI launch.
  const [r1, r2] = await Promise.all([
    fetch(app.url + '/api/swarm/coordinator/run', {
      method: 'POST', headers,
      body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'verify', instruction: 'step 1' }),
    }),
    fetch(app.url + '/api/swarm/coordinator/run', {
      method: 'POST', headers,
      body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'verify', instruction: 'step 2' }),
    }),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [202, 409]);
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'working');

  // Wait for the fake codex CLI run to complete and transition back to waiting.
  for (let i = 0; i < 60 && getMember(db, swarmId, 'coordinator').status === 'working'; i++) await delay(30);
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'waiting');
  assert.equal(getMember(db, swarmId, 'coordinator').session_id, 'fake-coord-sess');
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);

  // 1c. Cross-active-swarm busy check & dead run.pid recovery.
  const swarm2 = await initSwarm(db, root, 'other-active', { dynamic: true, allowMultipleActive: true });
  db.prepare("UPDATE members SET status='working' WHERE swarm_id=? AND member_id='coordinator'").run(swarm2);
  // Without dead run.pid, swarm1 is blocked by swarm2's working coordinator.
  const blocked = await fetch(app.url + '/api/swarm/coordinator/run', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'readonly' }),
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'MEMBER_BUSY');

  // Write a dead run.pid for swarm2 -> swarm1 recovers swarm2 to 'error' and proceeds with 202.
  const rtCoord = join(root, '.x-swarm/runtime/coordinator');
  mkdirSync(rtCoord, { recursive: true });
  writeFileSync(join(rtCoord, 'run.pid'), JSON.stringify({ pid: getDeadPid(), swarm_id: swarm2 }));
  const recovered = await fetch(app.url + '/api/swarm/coordinator/run', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'readonly', resume: false }),
  });
  assert.equal(recovered.status, 202);
  assert.equal(getMember(db, swarm2, 'coordinator').status, 'error');
  for (let i = 0; i < 60 && getMember(db, swarmId, 'coordinator').status === 'working'; i++) await delay(30);
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'waiting');

  // 1d. Pre-launch async error (swarm halted right after sync 202 reservation) resets status to 'error' in finally.
  triggerCoordinatorTurn({ repo_root: root, swarm_id: swarmId, mode: 'verify', resume: false });
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'working');
  db.prepare("UPDATE swarms SET status='HALTED', halted_reason='manual halt' WHERE id=?").run(swarmId);
  await shutdownBackgroundTasks(2000);
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'error');
});

// ---------------------------------------------------------------------------
// Item 2: Standalone CLI auto-token, clickable ?token= URL, --repo-root boundary,
// and backwards-compatible createSidecarServer({ port: 0 })
// ---------------------------------------------------------------------------
test('P1-2: standalone CLI generates random token URL, enforces --repo-root on POSTs, and keeps control plane usable', { timeout: 10000 }, async t => {
  const repoA = tmpRepo(t, '/tmp/x-swarm-repoA-');
  const repoB = tmpRepo(t, '/tmp/x-swarm-repoB-');
  await initRepo(repoA);
  await initRepo(repoB);
  const dbA = openBoardDb(join(repoA, '.x-swarm/board.db'));
  const dbB = openBoardDb(join(repoB, '.x-swarm/board.db'));
  t.after(() => { if (dbA.isOpen) dbA.close(); if (dbB.isOpen) dbB.close(); });
  const swarmA = await initSwarm(dbA, repoA, 'goal-A', 'presets/default-ultra.yaml');
  const swarmB = await initSwarm(dbB, repoB, 'goal-B', 'presets/default-ultra.yaml');

  const linkDir = tmpRepo(t, '/tmp/x-swarm-link-');
  const repoASymlink = join(linkDir, 'alias-a');
  symlinkSync(repoA, repoASymlink);

  const env = { ...process.env };
  delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete env.X_SWARM_SIDECAR_PORT;
  delete env.X_SWARM_REPO_ROOT;
  env.X_SWARM_DEFAULTS_PATH = join(repoA, 'standalone-defaults.json');

  const child = spawn(process.execPath, [resolve('src/sidecar/server.ts'), '--port', '0', '--repo-root', repoA], {
    cwd: resolve('sidecars/xswarm_panel'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await exited;
    }
  });

  const [chunk] = await Promise.race([
    once(child.stdout, 'data'),
    exited.then(() => { throw new Error('Standalone sidecar failed to start'); }),
  ]);
  const line = String(chunk);
  const match = line.match(/(http:\/\/127\.0\.0\.1:\d+)\/\?token=([a-f0-9]{32,})/);
  assert.ok(match, `Expected clickable tokenized URL in stdout, got: ${line}`);
  const [, baseUrl, cliToken] = match;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Sidecar-Token': cliToken };

  // Missing or wrong token rejected with 401.
  const noTok = await fetch(baseUrl + '/api/swarm/member', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, member_id: 'worker_a', driver: 'codex' }),
  });
  assert.equal(noTok.status, 401);

  const badTok = await fetch(baseUrl + '/api/swarm/member', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'wrong-token' },
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, member_id: 'worker_a', driver: 'codex' }),
  });
  assert.equal(badTok.status, 401);

  // Cross-repo POSTs targeting repoB are rejected with 403 FORBIDDEN_REPO across all repo-scoped control routes.
  const crossRoutes: Array<[string, Record<string, unknown>]> = [
    ['/api/swarm/member', { repo_root: repoB, swarm_id: swarmB, member_id: 'worker_a', driver: 'agy' }],
    ['/api/swarm/member/add', { repo_root: repoB, swarm_id: swarmB, member_id: 'rogue', role: 'worker' }],
    ['/api/swarm/member/remove', { repo_root: repoB, swarm_id: swarmB, member_id: 'worker_b' }],
    ['/api/swarm/board/post', { repo_root: repoB, swarm_id: swarmB, content: 'cross repo' }],
    ['/api/swarm/coordinator/run', { repo_root: repoB, swarm_id: swarmB, mode: 'verify' }],
  ];
  for (const [route, payload] of crossRoutes) {
    const res = await fetch(baseUrl + route, { method: 'POST', headers: authHeaders, body: JSON.stringify(payload) });
    assert.equal(res.status, 403, `Expected 403 for cross-repo ${route}`);
    assert.equal((await res.json()).error, 'FORBIDDEN_REPO');
  }
  assert.equal(getMember(dbB, swarmB, 'worker_a').driver, 'claude');
  assert.equal(dbB.prepare('SELECT count(*) n FROM board_events').get()?.n, 0);

  // Allowed repo (including canonical symlink path) succeeds with the printed token.
  const okSwitch = await fetch(baseUrl + '/api/swarm/member', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ repo_root: repoASymlink, swarm_id: swarmA, member_id: 'worker_a', driver: 'codex' }),
  });
  assert.equal(okSwitch.status, 200);
  assert.equal(getMember(dbA, swarmA, 'worker_a').driver, 'codex');

  const okPost = await fetch(baseUrl + '/api/swarm/board/post', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, content: 'standalone hello', wake: false }),
  });
  assert.equal(okPost.status, 200);

  const okDefaults = await fetch(baseUrl + '/api/swarm/defaults', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({
      coordinator: { driver: 'agy', model: null, effort: null },
      worker_pool: [{ driver: 'claude', model: null, effort: null }],
      verifier: { driver: 'codex', model: null, effort: null },
    }),
  });
  assert.equal(okDefaults.status, 200);

  // Conflict status mapping: BLIND_PENDING and MEMBER_ID_REUSED return 409 Conflict.
  appendEvent({ db: dbA, swarmId: swarmA, callerId: 'worker_b' }, 'blind_draft', { content: 'secret' }, { blind_group: 'g-conflict' });
  const blindBlock = await fetch(baseUrl + '/api/swarm/member/remove', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, member_id: 'worker_b' }),
  });
  assert.equal(blindBlock.status, 409);
  assert.equal((await blindBlock.json()).error, 'BLIND_PENDING');

  const rmOk = await fetch(baseUrl + '/api/swarm/member/remove', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, member_id: 'worker_a' }),
  });
  assert.equal(rmOk.status, 200);
  const reuseBlock = await fetch(baseUrl + '/api/swarm/member/add', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ repo_root: repoA, swarm_id: swarmA, member_id: 'worker_a', role: 'worker' }),
  });
  assert.equal(reuseBlock.status, 409);
  assert.equal((await reuseBlock.json()).error, 'MEMBER_ID_REUSED');

  // Existing programmatic signature createSidecarServer({ port: 0 }) stays intact.
  const direct = await createSidecarServer({ port: 0 });
  t.after(direct.close);
  assert.equal((await fetch(direct.url + '/api/swarm')).status, 200);
});

// ---------------------------------------------------------------------------
// Item 3: Transient DATABASE_BUSY never kicks SSE clients; unsafe error still closes
// ---------------------------------------------------------------------------
test('P1-3: transient DATABASE_BUSY skips refresh without disconnecting SSE clients, while real board updates still arrive', { timeout: 8000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'busy-sse', 'presets/default-ultra.yaml');

  // 3a. Real SQLite exclusive lock triggers DATABASE_BUSY inside refresh() without closing SSE stream.
  const app = await createSidecarServer({ port: 0, repoRoot: root, token: 'tok' });
  t.after(app.close);
  const client = await openSse(app.url);
  t.after(() => client.cancel().catch(() => {}));
  const initial = await client.next('snapshot');
  assert.equal(initial.data.swarm.id, swarmId);

  // Acquire a real SQLite exclusive lock + commit to WAL so probeCache misses and readView() hits SQLITE_BUSY (5).
  db.exec('PRAGMA locking_mode = EXCLUSIVE;');
  appendEvent({ db, swarmId, callerId: 'worker_a' }, 'message', { content: 'during-exclusive-lock' });
  try {
    assert.throws(() => readView({ roots: [root] }, 'version'), { code: 'DATABASE_BUSY' });
    // Trigger refresh while SQLite holds exclusive lock -> sse.ts must skip instead of calling res.end().
    app.hub.notify(root);
    assert.equal(app.hub.connections, 1);
  } finally {
    db.exec('PRAGMA locking_mode = NORMAL;');
    db.prepare('SELECT 1 FROM swarms LIMIT 1').get();
  }
  assert.equal(app.hub.connections, 1);
  app.hub.notify(root);
  const after = await client.next('update');
  assert.equal(after.data.swarm.counts.events, 1);

  // 3b. Direct hub check: DATABASE_BUSY keeps stream alive, non-busy BoardError closes stream.
  const hub = createHub();
  let mode: 'ok' | 'busy' | 'unsafe' = 'ok';
  let ver = 'v1';
  const spyReadView = ((() => {
    if (mode === 'busy') throw new BoardError('DATABASE_BUSY', 'locked');
    if (mode === 'unsafe') throw new BoardError('INVALID_ARGUMENT', 'Unsafe SQLite file');
    return { empty: false, reason: null, repo_root: root, version: `${ver}:0:missing:0:0` };
  }) as unknown) as typeof readView;

  const srv = createServer((req, res) => hub.subscribe(req, res, { roots: [root] }, spyReadView));
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { hub.close(); srv.close(); srv.closeAllConnections(); });
  const { port } = srv.address() as { port: number };
  const s = await openSse(`http://127.0.0.1:${port}`);
  await s.next('snapshot');

  mode = 'busy';
  hub.notify(root);
  assert.equal(hub.connections, 1);

  mode = 'ok';
  ver = 'v2';
  hub.notify(root);
  const upd = await s.next('update');
  assert.equal(upd.data.swarm.version, 'v2:0:missing:0:0');

  mode = 'unsafe';
  hub.notify(root);
  for (let i = 0; i < 40 && hub.connections > 0; i++) await delay(15);
  assert.equal(hub.connections, 0);
  await s.cancel().catch(() => {});
});

// ---------------------------------------------------------------------------
// Item 4: Cold-start disconnect during lazyBackend never leaks SSE slots/timers/watchers
// ---------------------------------------------------------------------------
test('P1-4: destroyed/closed requests during cold start never leak SSE slots, timers, or watchers', { timeout: 8000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  await initSwarm(db, root, 'cold-abort', 'presets/default-ultra.yaml');

  // 4a. Unit-level: 40 aborted/destroyed req/res pairs entering hub.subscribe() leave 0 connections & 0 watches.
  const hub = createHub();
  t.after(() => hub.close());
  for (let i = 0; i < 40; i++) {
    const fakeReq = { destroyed: i % 2 === 0, complete: false, on() {} } as unknown as IncomingMessage;
    const fakeRes = {
      destroyed: i % 2 === 1,
      closed: i % 3 === 0,
      writableEnded: false,
      on() { return this; },
      writeHead() { throw new Error('must not write to destroyed response'); },
      write() { throw new Error('must not write to destroyed response'); },
    } as unknown as ServerResponse;
    hub.subscribe(fakeReq, fakeRes, { roots: [root] }, readView);
  }
  assert.equal(hub.connections, 0);
  assert.equal(hub.activeWatches, 0);

  // 4b. Real child process with lazyBackend: 35 immediate aborts at cold boot never exhaust the 32-stream cap.
  const child = spawn(process.execPath, [resolve('src/sidecar/server.ts'), '--port', '0', '--repo-root', root], {
    cwd: resolve('sidecars/xswarm_panel'),
    env: { ...process.env, ANTIGRAVITY_SIDECAR_WEB_PORT: '0', ANTIGRAVITY_SIDECAR_UI_TOKEN: 'cold-tok' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await exited;
    }
  });
  const [line] = await once(child.stdout, 'data');
  const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];

  await Promise.all(Array.from({ length: 35 }, () => {
    const ac = new AbortController();
    const p = fetch(url + '/api/swarm/events', { signal: ac.signal }).catch(() => {});
    ac.abort();
    return p;
  }));
  await delay(100);

  const live = await openSse(url);
  const snap = await live.next('snapshot');
  assert.equal(snap.data.swarm.goal, 'cold-abort');
  await live.cancel();
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
});

// ---------------------------------------------------------------------------
// Item 5: fs.watch avoids .x-swarm/wt/* storm, closes old watcher on repo switch,
// and keeps ~45ms real-time .x-swarm/runtime/<id>/activity.json updates
// ---------------------------------------------------------------------------
test('P1-5: fs.watch ignores .x-swarm/wt/* storms, closes watcher on repo switch, and pushes runtime activity.json fast', { timeout: 10000 }, async t => {
  const repoA = tmpRepo(t, '/tmp/x-swarm-watchA-');
  const repoB = tmpRepo(t, '/tmp/x-swarm-watchB-'); // no .x-swarm directory
  await initRepo(repoA);
  const db = openBoardDb(join(repoA, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, repoA, 'watch-scope', 'presets/default-ultra.yaml');
  mkdirSync(join(repoA, '.x-swarm/wt/worker_a/build'), { recursive: true });
  mkdirSync(join(repoA, '.x-swarm/runtime/worker_a'), { recursive: true });

  // 5a. Worktree writes inside .x-swarm/wt/* must NOT trigger fs.watch refreshes; switching to repoB closes repoA's watcher.
  const hub = createHub();
  let activeRoot = repoA;
  let probes = 0;
  const spyReadView = ((sel: { roots: string[] }, view?: 'snapshot' | 'version' | 'messages' | 'raw') => {
    probes++;
    return readView({ roots: [activeRoot] }, view);
  }) as typeof readView;

  const srv = createServer((req, res) => hub.subscribe(req, res, { roots: [repoA] }, spyReadView));
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { hub.close(); srv.close(); srv.closeAllConnections(); });
  const { port } = srv.address() as { port: number };

  const stream = await openSse(`http://127.0.0.1:${port}`);
  t.after(() => stream.cancel().catch(() => {}));
  await stream.next('snapshot');
  // Let initial macOS FSEvents settle before burst writing to wt/.
  await delay(180);
  const beforeWtBurst = probes;
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(repoA, `.x-swarm/wt/worker_a/build/chunk-${i}.js`), `export const n = ${i};\n`);
  }
  await delay(250);
  assert.equal(probes, beforeWtBurst, 'Writes under .x-swarm/wt/* must not wake fs.watch');

  // Switch active repo to repoB (which has NO .x-swarm dir) and trigger one refresh so ensureFsWatch closes repoA's watcher.
  activeRoot = repoB;
  hub.notify(repoB);
  await delay(120);
  const afterSwitch = probes;
  writeFileSync(join(repoA, '.x-swarm/plan.json'), '{}');
  await delay(250);
  assert.equal(probes, afterSwitch, 'Old repoA watcher must be closed immediately after switching to repoB without .x-swarm');
  await stream.cancel();
  hub.close();

  // 5b. Real-time activity.json updates in .x-swarm/runtime/<id>/ arrive via runtime watcher well under 1s poll timer.
  rmSync(join(repoA, '.x-swarm/runtime'), { recursive: true, force: true });
  rmSync(join(repoA, '.x-swarm/plan.json'), { force: true });
  const app = await createSidecarServer({ port: 0, repoRoot: repoA, token: 'tok' });
  t.after(app.close);
  db.prepare("UPDATE members SET status='working' WHERE swarm_id=? AND member_id='worker_a'").run(swarmId);

  const live = await openSse(app.url);
  t.after(() => live.cancel().catch(() => {}));
  await live.next('snapshot');

  // Create .x-swarm/runtime after SSE is already connected -> root watcher detects runtime dir, attaches runtimeWatcher.
  const rtDir = join(repoA, '.x-swarm/runtime/worker_a');
  writeMemberActivity(rtDir, swarmId, { text: 'First step', kind: 'tool', updated_at: new Date().toISOString() });
  const firstUpdate = await live.next('update');
  assert.equal(firstUpdate.data.swarm.members.find((m: any) => m.member_id === 'worker_a')?.activity?.text, 'First step');

  // Let runtimeWatcher attach and settle, then measure a subsequent activity.json update latency (< 500ms vs 1000ms poll).
  await delay(150);
  const start = performance.now();
  writeMemberActivity(rtDir, swarmId, { text: 'Running unit tests', kind: 'tool', updated_at: new Date().toISOString() });
  const secondUpdate = await live.next('update');
  const elapsed = performance.now() - start;
  assert.equal(secondUpdate.data.swarm.members.find((m: any) => m.member_id === 'worker_a')?.activity?.text, 'Running unit tests');
  assert.ok(elapsed < 500, `Expected fast runtime fs.watch push (<500ms), got ${Math.round(elapsed)}ms`);
  clearMemberActivity(rtDir);
  await live.cancel();
});

// ---------------------------------------------------------------------------
// Items 1(UI), 2(UI), 6 & 7: Frontend app.js VM regression tests
// ---------------------------------------------------------------------------
function createRichPane(opts: {
  search?: string;
  standalone?: boolean;
  onFetch?: (url: string, init: RequestInit) => unknown;
  onDrawGraph?: () => void;
} = {}) {
  const elements = new Map<string, any>();
  const created: any[] = [];
  const tabs: any[] = [];

  function makeNode(tag: string) {
    const children: any[] = [];
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(e?: any) => void>>();
    const node: any = {
      tag,
      tagName: tag.toUpperCase(),
      children,
      parentNode: null,
      textContent: '',
      className: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      dataset: {},
      style: { setProperty() {} },
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        contains: (c: string) => classes.has(c),
      },
      attributes: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); },
      getAttribute(k: string) { return this.attributes.get(k) ?? null; },
      addEventListener(type: string, fn: (e?: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        for (const fn of listeners.get(type) ?? []) fn({ target: this, ...ev });
        const prop = this[`on${type}`];
        if (typeof prop === 'function') prop({ target: this, ...ev });
      },
      append(...items: any[]) {
        for (const item of items) {
          if (item && typeof item === 'object') item.parentNode = this;
          children.push(item);
        }
      },
      replaceChildren(...items: any[]) {
        for (const old of children) if (old && typeof old === 'object') old.parentNode = null;
        children.splice(0, children.length);
        this.append(...items);
      },
      contains(target: any) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      hasChildNodes: () => children.length > 0,
      querySelector(sel: string) {
        if (sel === '.tab-count') return this._badge ?? null;
        return null;
      },
      querySelectorAll: () => [],
      blur() { if (document.activeElement === this) document.activeElement = document.body; },
    };
    created.push(node);
    return node;
  }

  const controls = ['overview', 'board', 'members', 'graph', 'diffs', 'raw-panel'];
  for (const id of controls) {
    const tab = makeNode('button');
    tab.setAttribute('aria-controls', id);
    tab._badge = makeNode('span');
    tabs.push(tab);
  }

  const document: any = {
    body: makeNode('body'),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    activeElement: null,
    createElement: makeNode,
    querySelectorAll(sel: string) {
      return sel === '[role=tab]' ? tabs : [];
    },
    querySelector: () => null,
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, makeNode(id));
      return elements.get(id);
    },
  };
  document.activeElement = document.body;

  class Observer { observe() {} }
  class FakeEventSource {
    static CLOSED = 2;
    readyState = 1;
    addEventListener() {}
    close() { this.readyState = 2; }
  }
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  const win: Record<string, any> = { addEventListener() {}, scrollTo() {} };
  if (!opts.standalone) {
    win.sidecar = { onWorkspaceChange() {}, getWorkspaceUris: () => new Promise(() => {}) };
  }
  const vm = runInNewContext(
    `${source}\n({
      apply, show, renderMembers, renderMemberTools, loadDiffs, renderDiffs, request,
      get state() { return state; },
      get diffsDirty() { return diffsDirty; },
      get dirtyMembers() { return dirtyMembers; },
      get catalogListenersSize() { return catalogListeners.size; },
      get showAddMember() { return showAddMember; },
      set showAddMember(v) { showAddMember = v; },
      set board(v) { board = v; },
    })`,
    {
      document,
      URL,
      URLSearchParams,
      location: { search: opts.search ?? '' },
      clearTimeout,
      setTimeout,
      clearInterval,
      setInterval,
      Option: class {},
      EventSource: FakeEventSource,
      MutationObserver: Observer,
      ResizeObserver: Observer,
      matchMedia: () => ({}),
      requestAnimationFrame() {},
      drawGraph() { opts.onDrawGraph?.(); },
      getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
      window: win,
      fetch: async (url: string, init: RequestInit = {}) => {
        fetchCalls.push({ url, init });
        const result = opts.onFetch ? await opts.onFetch(url, init) : { ok: true, status: 200, data: {} };
        const status = (result as any)?.status ?? 200;
        const ok = (result as any)?.ok ?? (status >= 200 && status < 300);
        const data = (result as any)?.data ?? result ?? {};
        return { ok, status, json: async () => data };
      },
    },
  );
  return { vm, document, elements, created, fetchCalls };
}

function collectText(node: any): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  return [node.textContent || '', ...(node.children ?? []).map(collectText)].join(' ');
}

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, pred, out);
  return out;
}

test('P1-1(UI) & P1-2(UI): standalone browser forwards ?token= header on all POSTs and coordinator run button stays disabled after 202 until SSE update', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  await initSwarm(db, root, 'ui-run', 'presets/default-ultra.yaml');
  const snap = readView({ roots: [root] });

  let failRun = false;
  const { vm, elements, fetchCalls } = createRichPane({
    search: '?token=standalone-abc-999',
    standalone: true,
    onFetch: (url) => {
      if (url === '/api/swarm/coordinator/run' && failRun) {
        return { ok: false, status: 500, data: { error: 'Board unavailable' } };
      }
      if (url === '/api/swarm/coordinator/run') {
        return { ok: true, status: 202, data: { driver: 'agy', resumed: false, started: true } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });

  // Standalone token header sent on POST requests even without window.sidecar.fetch.
  await vm.request('/member', { method: 'POST', body: '{}' });
  const lastCall = fetchCalls.at(-1)!;
  assert.equal((lastCall.init.headers as Record<string, string>)['X-Sidecar-Token'], 'standalone-abc-999');

  vm.apply(snap);
  vm.show(2);
  const coordRunForm = findAll(elements.get('member-list'), n => n.tag === 'form' && n.className === 'coord-run')[0];
  const coordRunBtn = findAll(coordRunForm, n => n.tag === 'button')[0];
  assert.equal(coordRunBtn.disabled, false);

  // 202 success keeps button disabled (does NOT flip back to false using stale `reason`).
  await coordRunForm.onsubmit({ preventDefault() {} });
  assert.equal(coordRunBtn.disabled, true);
  assert.equal((fetchCalls.at(-1)!.init.headers as Record<string, string>)['X-Sidecar-Token'], 'standalone-abc-999');

  // Re-render on fresh idle SSE snapshot restores a fresh enabled button; error restores button immediately.
  vm.apply({ ...snap, version: `${snap.version}:reloaded` });
  const freshForm = findAll(elements.get('member-list'), n => n.tag === 'form' && n.className === 'coord-run')[0];
  const freshBtn = findAll(freshForm, n => n.tag === 'button')[0];
  failRun = true;
  await freshForm.onsubmit({ preventDefault() {} });
  assert.equal(freshBtn.disabled, false);
});

test('P1-6 & P1-7: activity-only heartbeat skips Graph/Diff rebuild, Diff preserves open details, Members flushes on focusout, reset cleans editors, and HALTED copy is accurate', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'ui-stability', 'presets/default-ultra.yaml');
  db.prepare("UPDATE members SET status='working', worktree_path=? WHERE swarm_id=? AND member_id IN ('worker_a','worker_b')")
    .run(join(root, '.x-swarm/wt/fake'), swarmId);

  let graphDraws = 0;
  let diffFetches = 0;
  const mockDiffs = {
    empty: false, reason: null, repo_root: root, swarm_id: swarmId, base_commit: 'abcdef1234',
    diffs: [
      { member_id: 'worker_a', driver: 'claude', branch_name: 'x-swarm/a', worktree_path: '/wt/a', status: 'working', commits: [], diff: 'diff --git a/a b/a\n+line1', untracked_files: [], truncated: false, total_bytes: 120, stats: { files: 1, added: 1, removed: 0 }, error: null },
      { member_id: 'worker_b', driver: 'codex', branch_name: 'x-swarm/b', worktree_path: '/wt/b', status: 'working', commits: [], diff: 'diff --git a/b b/b\n+line2', untracked_files: [], truncated: false, total_bytes: 120, stats: { files: 1, added: 1, removed: 0 }, error: null },
    ],
  };

  const { vm, document, elements } = createRichPane({
    onDrawGraph: () => { graphDraws++; },
    onFetch: (url) => {
      if (url.startsWith('/api/swarm/diffs')) {
        diffFetches++;
        return { ok: true, status: 200, data: mockDiffs };
      }
      if (url.startsWith('/api/swarm/messages')) {
        return { ok: true, status: 200, data: { empty: false, events: [], verdicts: [], blind_groups: [], truncated: false, next_after_id: 0 } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });

  const baseSnap: any = readView({ roots: [root] });
  const withActivity = (step: string, rev: string) => ({
    ...baseSnap,
    version: `${baseSnap.version}:act-${rev}`,
    members: baseSnap.members.map((m: any) => m.member_id === 'worker_a'
      ? { ...m, activity: { text: step, kind: 'tool', updated_at: '2026-12-16T00:00:00Z' } }
      : m),
  });

  // 6a. Activity-only heartbeat does NOT rebuild Graph and does NOT mark diffsDirty.
  vm.apply(withActivity('Step 1', '1'));
  vm.board = { events: [], verdicts: [], blind_groups: [], next_after_id: 0 };
  vm.show(3);
  assert.equal(graphDraws, 1);

  // Switch to Diff first to load initial diffs, then back to Graph.
  vm.show(4);
  await new Promise(r => setImmediate(r));
  assert.equal(diffFetches, 1);
  assert.equal(vm.diffsDirty, false);

  // Open worker_a's diff <details>, leave worker_b closed.
  const detailsBefore = findAll(elements.get('diff-list'), n => n.tag === 'details');
  assert.equal(detailsBefore.length, 2);
  assert.equal(detailsBefore[0].open, false);
  detailsBefore[0].open = true;
  detailsBefore[0].ontoggle();

  // Back on Graph tab: 4 pure activity heartbeats cause ZERO extra graphDraws and keep diffsDirty=false.
  vm.show(3);
  assert.equal(graphDraws, 2);
  for (let i = 2; i <= 5; i++) {
    vm.apply(withActivity(`Step ${i}`, String(i)));
  }
  assert.equal(graphDraws, 2, 'Activity-only heartbeats must not rebuild Graph');
  assert.equal(vm.diffsDirty, false, 'Activity-only heartbeats must not set diffsDirty');

  // Switch to Diff tab: activity heartbeats on Diff tab cause ZERO extra /diffs fetches.
  vm.show(4);
  await new Promise(r => setImmediate(r));
  assert.equal(diffFetches, 1);
  vm.apply(withActivity('Step 6', '6'));
  await new Promise(r => setImmediate(r));
  assert.equal(diffFetches, 1);

  // Real structural change (worker_a finishes -> status='waiting') refreshes Diff AND preserves worker_a details.open=true.
  const statusChanged = {
    ...baseSnap,
    version: `${baseSnap.version}:done`,
    counts: { ...baseSnap.counts, working: 1 },
    members: baseSnap.members.map((m: any) => m.member_id === 'worker_a' ? { ...m, status: 'waiting', activity: null } : m),
  };
  vm.apply(statusChanged);
  await new Promise(r => setImmediate(r));
  assert.equal(diffFetches, 2);
  const detailsAfter = findAll(elements.get('diff-list'), n => n.tag === 'details');
  assert.equal(detailsAfter[0].open, true, 'worker_a expanded diff <details> must persist across refresh');
  assert.equal(detailsAfter[1].open, false, 'worker_b collapsed diff <details> must remain collapsed');

  // Overview still receives live activity updates immediately.
  vm.show(0);
  vm.apply(withActivity('Reading snapshot.ts', 'ov1'));
  assert.match(collectText(elements.get('overview')), /Reading snapshot\.ts/);

  // 6b. Members tab: focus inside editing input defers re-render without clearing dirtyMembers, then focusout flushes it.
  vm.show(2);
  const memberList = elements.get('member-list');
  const inputs = findAll(memberList, n => n.tag === 'input' || n.tag === 'select');
  const firstInput = inputs[0];
  const secondInput = inputs[1];
  assert.ok(firstInput && secondInput);
  document.activeElement = firstInput;

  const updatedStatusSnap = {
    ...statusChanged,
    version: `${baseSnap.version}:focus-update`,
    members: statusChanged.members.map((m: any) => m.member_id === 'worker_a' ? { ...m, status: 'error' } : m),
  };
  vm.apply(updatedStatusSnap);
  assert.equal(vm.dirtyMembers, true, 'dirtyMembers must stay true when renderMembers defers due to editingInside');
  assert.doesNotMatch(collectText(memberList), /\berror\b/);

  // Moving focus to another input inside #member-list must keep editing intact and keep dirtyMembers=true.
  document.activeElement = secondInput;
  memberList.dispatch('focusout', { target: firstInput, relatedTarget: secondInput });
  assert.equal(vm.dirtyMembers, true);

  // Blur outside #member-list triggers focusout flush.
  document.activeElement = document.body;
  memberList.dispatch('focusout', { target: secondInput, relatedTarget: document.body });
  assert.equal(vm.dirtyMembers, false);
  assert.match(collectText(memberList), /\berror\b/);

  // 6c. apply() reset branch cleans catalogListeners and clears member-tools._renderedKey (no blank toolbar on reconnect).
  elements.get('toggle-add-member').onclick();
  assert.equal(vm.showAddMember, true);
  assert.ok(elements.get('member-tools').children.length > 0);
  const steadyListeners = vm.catalogListenersSize;
  assert.ok(steadyListeners > 0);

  // Repeated disconnect/reconnect cycles on Members tab must neither leak listeners nor leave member-tools blank.
  for (let i = 0; i < 3; i++) {
    vm.apply(null);
    assert.equal(elements.get('member-tools')._renderedKey, '');
    assert.equal(vm.catalogListenersSize, 1, 'Only empty-state defaults editor listener should remain while on empty Members tab');
    vm.apply(updatedStatusSnap);
    assert.ok(elements.get('member-tools').children.length > 0, 'Reconnecting to same swarm must re-render member-tools instead of blank toolbar');
    assert.equal(vm.catalogListenersSize, steadyListeners, 'Reconnecting must not leak catalogListeners');
  }
  // Reset while on Overview leaves 0 catalogListeners.
  vm.show(0);
  vm.apply(null);
  assert.equal(vm.catalogListenersSize, 0, 'apply(null) reset off Members tab must leave zero catalogListeners');
  vm.apply(updatedStatusSnap);

  // 7. HALTED alert banner copy does not contradict locked Members state.
  for (const round of [1, 2, 3]) {
    castVerdict({ db, swarmId, callerId: 'coordinator' }, {
      stage: 'PRE_AUDIT', round, verdict: 'ACCEPT_FIX', target_member_id: 'worker_a', reason: 'still failing',
    });
  }
  const haltedSnap = readView({ roots: [root] });
  vm.show(0);
  vm.apply(haltedSnap);
  const overviewText = collectText(elements.get('overview'));
  assert.match(overviewText, /HALTED · 已触发熔断门禁/);
  assert.doesNotMatch(overviewText, /在 Members 中切换厂商重做/);
  assert.match(overviewText, /新建 Swarm|清理/);
});
