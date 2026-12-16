import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { initRepo } from './helpers.ts';
import { appendEvent, getMember, immediate, openBoardDb } from '../src/db/board.ts';
import { clearMemberActivity, writeMemberActivity } from '../src/drivers/activity.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';

async function serve(t: TestContext, repoRoot?: string) {
  const app = await createSidecarServer({ port: 0, repoRoot, token: 'test-only' });
  t.after(app.close);
  return app;
}
function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-http-'));
  let db: ReturnType<typeof openBoardDb>;
  t.after(() => { db?.close(); rmSync(root, { recursive: true }); });
  return { root, open: () => db = openBoardDb(join(root, '.x-swarm/board.db')) };
}
const token = { 'X-Sidecar-Token': 'test-only' };

test('loopback only, browser assets, CSP, no HTML sinks, empty routes and invalid request boundaries', async t => {
  const { root } = workspace(t);
  const { server, url } = await serve(t, root);
  const address = server.address();
  assert.ok(address && typeof address !== 'string' && address.address === '127.0.0.1');
  for (const path of ['/', '/preload.js', '/bees.js', '/app.js', '/graph.js', '/styles.css']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200);
    const type = path === '/' ? 'html' : path.endsWith('.js') ? 'javascript' : 'css';
    assert.equal(res.headers.get('content-type'), `text/${type}; charset=utf-8`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const text = await res.text();
    if (path === '/') {
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src 'self'.*object-src 'none'/);
      assert.doesNotMatch(text, /http-equiv="Content-Security-Policy"/i);
      assert.match(text, /id="empty-desc"/);
      assert.doesNotMatch(text, /id="live"[^>]*>Offline</);
      assert.doesNotMatch(text, /type="module"/);
      assert.match(text, /<script src="\/graph\.js"><\/script>\s*<script src="\/app\.js"><\/script>/);
    }
    if (path === '/styles.css') {
      assert.match(text, /var\(--muted-foreground\b/);
      assert.doesNotMatch(text, /(?:^|[\s;{])--(muted|accent)\s*:/);
    }
    if (path === '/graph.js') {
      assert.doesNotMatch(text, /var\(--muted\)/);
      assert.doesNotMatch(text, /^\s*export\b/m);
    }
    if (path === '/app.js') assert.doesNotMatch(text, /^\s*import\b/m);
    if (path !== '/preload.js') assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML/);
  }
  for (const route of ['', '/messages', '/raw']) {
    const res = await fetch(url + '/api/swarm' + route);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).empty, true);
  }
  assert.equal((await fetch(url + '/api/swarm?repo_root=../other')).status, 400);
  assert.equal((await fetch(url + '/api/swarm/messages?limit=501')).status, 400);
  assert.equal((await fetch(url + '/api/swarm/events', { headers: { Origin: 'https://foreign.invalid' } })).status, 403);
  assert.ok(!existsSync(join(root, '.x-swarm')));
});

function rawRequest(port: number, method: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('accepts loopback gateway Host/X-Forwarded-Host while rejecting non-loopback or unproxied cross-port origins', async t => {
  const { root } = workspace(t);
  const { server } = await serve(t, root);
  const { port } = server.address() as { port: number };
  const gw = port === 59999 ? 59998 : 59999;
  const payload = JSON.stringify({ repo_root: root, member_id: 'worker_a', driver: 'agy' });
  assert.equal(await rawRequest(port, 'GET', '/api/swarm', { Host: `127.0.0.1:${gw}` }), 200);
  assert.equal(await rawRequest(port, 'POST', '/api/swarm/member', {
    ...token, Host: `LOCALHOST:${gw}`, Origin: `http://localhost:${gw}`,
  }, payload), 404);
  assert.equal(await rawRequest(port, 'POST', '/api/swarm/member', {
    ...token, Host: `127.0.0.1:${port}`, 'X-Forwarded-Host': `127.0.0.1:${gw}`, Origin: `http://127.0.0.1:${gw}`,
  }, payload), 404);
  assert.equal(await rawRequest(port, 'GET', '/api/swarm', { Host: `evil.invalid:${port}` }), 403);
  assert.equal(await rawRequest(port, 'GET', '/api/swarm', { Host: '127.0.0.1:99999' }), 403);
  assert.equal(await rawRequest(port, 'POST', '/api/swarm/member', {
    ...token, Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${gw}`,
  }, payload), 403);
});

test('multiple workspaces, pagination, capped Raw, same-origin/token checks and HTTP switch status codes', async t => {
  const other = workspace(t), { root, open } = workspace(t);
  const { url } = await serve(t, other.root);
  const api = url + '/api/swarm', query = `?workspace=${other.root}&workspace=${root}`;
  const input = { repo_root: root, member_id: 'worker_a', driver: 'codex', effort: null };
  const post = async (body: unknown, headers: Record<string, string> = token, suffix = '') =>
    fetch(api + '/member' + suffix, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await post(input)).status, 404);
  assert.ok(!existsSync(join(root, '.x-swarm')));
  await initRepo(root);
  const db = open();
  assert.equal((await (await fetch(api + query)).json()).reason, 'NO_SWARM');
  const swarmId = await initSwarm(db, root, 'initial', 'presets/default-ultra.yaml');
  immediate(db, () => {
    for (let i = 0; i < 501; i++) appendEvent({ db, swarmId, callerId: 'worker_a' }, 'message', { content: `#${i}` }, { stage: 'EXECUTION' });
  });
  const snapshot = await (await fetch(api + query)).json();
  assert.equal(snapshot.repo_root, root);
  assert.equal(snapshot.counts.events, 501);
  const page = await (await fetch(api + '/messages' + query + '&after_id=1&limit=2&event_type=message&stage=EXECUTION')).json();
  assert.equal(page.version, snapshot.version);
  assert.equal(page.next_after_id, 3);
  assert.equal(page.events[0].payload.content, '#1');
  assert.equal(page.truncated, true);
  const raw = await (await fetch(api + '/raw' + query)).json();
  assert.ok(raw.truncated && raw.tables.board_events.length === 500 && raw.tables.board_events[0].id === 501);
  assert.equal((await post(input, {})).status, 401);
  assert.equal((await post(input, { 'X-Sidecar-Token': 'incorrect' })).status, 401);
  for (const Origin of ['null', 'https://example.org', url + '0', 'http://localhost.evil.invalid']) {
    assert.equal((await post(input, { ...token, Origin })).status, 403);
  }
  assert.equal((await post('{')).status, 400);
  assert.equal((await post({ ...input, effort: 'bad' })).status, 400);
  assert.equal((await post({ ...input, driver: 'claude', effort: 'none' })).status, 400);
  assert.equal((await post({ ...input, driver: 'codex', effort: 'none' })).status, 400);
  assert.equal((await post({ ...input, driver: 'codex', effort: 'ultra' })).status, 200);
  assert.equal(getMember(db, swarmId, 'worker_a').effort, 'ultra');
  // Cross-vendor switch without explicit effort clears previous driver's incompatible effort.
  assert.equal((await post({ ...input, driver: 'claude', effort: undefined })).status, 200);
  assert.equal(getMember(db, swarmId, 'worker_a').effort, null);
  assert.equal((await post({ ...input, member_id: 'unknown' })).status, 404);
  assert.equal((await post({ ...input, swarm_id: 'unknown' })).status, 404);
  assert.equal((await post('中'.repeat(3000))).status, 413);
  assert.equal((await post(input, { Origin: url }, '?token=test-only')).status, 200);
  assert.equal(getMember(db, swarmId, 'worker_a').driver, 'codex');
  db.exec("UPDATE members SET status='working'");
  assert.equal((await post(input, { ...token, Origin: 'plugin://x-swarm' })).status, 409);
  for (const status of ['HALTED', 'COMPLETED']) {
    db.prepare('UPDATE swarms SET status=?').run(status);
    assert.equal((await post(input)).status, 409);
  }
});

test('defaults GET/POST and dynamic member add/remove rotate worker_pool and broadcast SSE updates', { timeout: 6000 }, async t => {
  const { root, open } = workspace(t);
  const prevEnv = process.env.X_SWARM_DEFAULTS_PATH;
  const defaultsPath = join(root, 'custom-defaults.json');
  process.env.X_SWARM_DEFAULTS_PATH = defaultsPath;
  t.after(() => { if (prevEnv === undefined) delete process.env.X_SWARM_DEFAULTS_PATH; else process.env.X_SWARM_DEFAULTS_PATH = prevEnv; });
  await initRepo(root);
  const db = open();
  const swarmId = await initSwarm(db, root, 'dynamic-http', { dynamic: true });
  const { url } = await serve(t, root);
  const initial = await (await fetch(url + '/api/swarm/defaults')).json();
  assert.equal(initial.source, 'builtin');
  assert.equal((await fetch(url + '/api/swarm/defaults', { method: 'POST', body: '{}' })).status, 401);
  const custom = {
    coordinator: { driver: 'agy', model: 'gemini-4-neon-xhigh', effort: null },
    worker_pool: [
      { driver: 'claude', model: 'opus', effort: 'high' },
      { driver: 'agy', model: 'gemini-4-neon-high', effort: null },
    ],
    verifier: { driver: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  };
  const saved = await fetch(url + '/api/swarm/defaults', { method: 'POST', headers: token, body: JSON.stringify(custom) });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).source, 'file');
  // Cross-vendor invalid effort in defaults returns 400 with descriptive message.
  const badDefaults = await fetch(url + '/api/swarm/defaults', {
    method: 'POST', headers: token,
    body: JSON.stringify({ ...custom, verifier: { driver: 'claude', model: 'opus', effort: 'none' } }),
  });
  assert.equal(badDefaults.status, 400);
  assert.match((await badDefaults.json()).message, /claude does not support effort/);
  // Catalog GET and authenticated POST refresh.
  const catRes = await fetch(url + '/api/swarm/catalog');
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.ok(cat.drivers.agy && cat.drivers.claude && cat.drivers.codex);
  assert.equal((await fetch(url + '/api/swarm/catalog/refresh', { method: 'POST', body: '{}' })).status, 401);
  const client = await stream(url);
  assert.equal((await client.next('snapshot')).members.length, 1);
  const addApi = await fetch(url + '/api/swarm/member/add', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'api', role: 'worker' }) });
  assert.equal(addApi.status, 200);
  assert.equal((await addApi.json()).driver, 'claude');
  assert.equal((await client.next('update')).swarm.members.length, 2);
  const addUi = await fetch(url + '/api/swarm/member/add', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'ui', role: 'worker' }) });
  assert.equal(addUi.status, 200);
  assert.equal((await addUi.json()).driver, 'agy');
  assert.equal((await client.next('update')).swarm.members.length, 3);
  assert.equal((await fetch(url + '/api/swarm/member/add', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'api', role: 'worker' }) })).status, 409);
  assert.equal((await fetch(url + '/api/swarm/member/remove', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'coordinator' }) })).status, 403);
  const rmUi = await fetch(url + '/api/swarm/member/remove', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'ui' }) });
  assert.equal(rmUi.status, 200);
  assert.equal((await client.next('update')).swarm.members.length, 2);
  await client.cancel();
});

test('member POST rejects an unbound or missing coordinator without changing the board', async t => {
  const { root, open } = workspace(t);
  await initRepo(root);
  const db = open(), swarmId = await initSwarm(db, root, 'roles', 'presets/default-ultra.yaml');
  const { url } = await serve(t, root);
  const before = getMember(db, swarmId, 'worker_a');
  const body = JSON.stringify({ repo_root: root, member_id: 'worker_a', driver: 'codex' });
  for (const [sql, status, error] of [
    ["UPDATE members SET role='worker'", 403, 'FORBIDDEN_ROLE'], ['DELETE FROM members', 404, 'UNKNOWN_MEMBER'],
  ] as const) {
    db.exec(`${sql} WHERE member_id='coordinator'`);
    const response = await fetch(url + '/api/swarm/member', { method: 'POST', headers: token, body });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, error);
    assert.deepEqual(getMember(db, swarmId, 'worker_a'), before);
    assert.equal(db.prepare('SELECT count(*) n FROM board_events').get()?.n, 0);
  }
});

async function stream(url: string) {
  const res = await fetch(url + '/api/swarm/events');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const reader = res.body!.getReader();
  let buffer = '';
  async function next(event: string) {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      buffer += Buffer.from(chunk.value).toString();
    }
    const end = buffer.indexOf('\n\n'), frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const [name, data] = frame.split('\n');
    assert.equal(name, `event: ${event}`);
    return JSON.parse(data.slice(6));
  }
  return { next, cancel: () => reader.cancel() };
}

test('SSE sees workspace creation, live WAL and plan within two seconds, then broadcasts the committed switch', { timeout: 9500 }, async t => {
  const { root, open } = workspace(t);
  const { url, hub } = await serve(t, root);
  const client = await stream(url);
  assert.equal((await client.next('snapshot')).reason, 'NO_BOARD');
  await initRepo(root);
  const db = open(), swarmId = await initSwarm(db, root, 'Live', 'presets/default-ultra.yaml');
  const update = async (reason: string, ms = 2000) => {
    const start = performance.now(), data = await client.next('update');
    assert.equal(data.reason, reason);
    assert.ok(performance.now() - start < ms);
    return data.swarm;
  };
  assert.equal((await update('db_change')).swarm.id, swarmId);
  appendEvent({ db, swarmId, callerId: 'worker_a' }, 'message', { content: 'new' });
  assert.equal((await update('db_change')).counts.events, 1);
  writeFileSync(join(root, '.x-swarm/plan.json'), '{}');
  assert.equal((await update('plan_change')).plan.status, 'invalid');
  const second = await stream(url);
  await second.next('snapshot');
  assert.equal(hub.activeWatches, 1);
  const res = await fetch(url + '/api/swarm/member', { method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'worker_a', driver: 'agy' }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).session_cleared, true);
  assert.equal((await update('member_switched', 500)).counts.events, 2);
  assert.equal((await second.next('update')).reason, 'member_switched');
  assert.equal(getMember(db, swarmId, 'worker_a').driver, 'agy');
  // Live activity.json changes trigger SSE updates and surface on working members without breaking plan_change
  db.prepare("UPDATE members SET status='working' WHERE swarm_id=? AND member_id='worker_a'").run(swarmId);
  await update('db_change');
  await second.next('update');
  const rtDir = join(root, '.x-swarm/runtime/worker_a');
  writeMemberActivity(rtDir, swarmId, { text: 'Running node --test', kind: 'tool', updated_at: new Date().toISOString() });
  const withAct = await update('db_change');
  await second.next('update');
  assert.equal(withAct.members.find((m: any) => m.member_id === 'worker_a')?.activity?.text, 'Running node --test');
  clearMemberActivity(rtDir);
  await Promise.all([client.cancel(), second.cancel()]);
  for (let i = 0; i < 50 && hub.connections; i++) await delay(10);
  assert.equal(hub.connections, 0);
  assert.equal(hub.activeWatches, 0);
});

test('SSE drops a stalled listener instead of buffering unlimited snapshots', { timeout: 4000 }, async t => {
  const { root, open } = workspace(t);
  await initRepo(root);
  await initSwarm(open(), root, 'x'.repeat(60000));
  const { server, hub, url } = await serve(t, root);
  // Hold the real response in the write queue, independent of the OS socket buffer size.
  server.prependOnceListener('request', (_, res) => res.cork());
  const connected = once(server, 'request');
  const disconnected = assert.rejects(fetch(url + '/api/swarm/events'), TypeError);
  await connected;
  assert.equal(hub.connections, 1);
  for (let i = 0; i < 8; i++) hub.notify(root);
  await disconnected;
  for (let i = 0; i < 50 && hub.connections; i++) await delay(10);
  assert.equal(hub.activeWatches, 0);
});

test('instance-wide cap rejects stream 33, shutdown releases all watches', async () => {
  const app = await createSidecarServer({ port: 0 });
  try {
    await Promise.all(Array.from({ length: 32 }, () => stream(app.url)));
    assert.equal(app.hub.connections, 32);
    assert.equal((await fetch(app.url + '/api/swarm/events?swarm_id=other')).status, 503);
  } finally { await app.close(); }
  assert.equal(app.hub.connections, 0);
  assert.equal(app.hub.activeWatches, 0);
});

const helper = '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper';
const loader = join(homedir(), '.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js');
async function launch(t: TestContext, runtime = process.execPath) {
  const args = runtime === helper ? ['--import=' + pathToFileURL(loader).href] : [];
  const child = spawn(runtime, [...args, resolve('src/sidecar/server.ts'), '--port', '0'], {
    cwd: 'sidecars/xswarm_panel', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: token['X-Sidecar-Token'] },
  });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill('SIGTERM'); });
  const [line] = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw Error('Startup failed'); })]);
  const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
  return { child, exited, url };
}

test('WAL writer contention returns 503 and never holds SIGTERM for two seconds', { timeout: 8000 }, async t => {
  const { root, open } = workspace(t);
  await initRepo(root);
  const db = open(), swarmId = await initSwarm(db, root, 'busy', 'presets/default-ultra.yaml');
  const before = getMember(db, swarmId, 'worker_a');
  const { child, exited, url } = await launch(t);
  const client = await stream(url);
  await client.next('snapshot');
  db.exec('BEGIN IMMEDIATE');
  try {
    const post = fetch(url + '/api/swarm/member', { method: 'POST', headers: token,
      body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'worker_a', driver: 'agy' }) });
    await delay(75); // Let the request reach the child's synchronous BEGIN before signalling it.
    const start = performance.now();
    child.kill('SIGTERM');
    const response = await post;
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'DATABASE_BUSY');
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - start < 2000);
  } finally { db.exec('ROLLBACK'); }
  assert.deepEqual(getMember(db, swarmId, 'worker_a'), before);
  assert.equal(db.prepare('SELECT count(*) n FROM board_events').get()?.n, 0);
});

for (const runtime of [process.execPath, ...(existsSync(helper) ? [helper] : [])]) {
  const host = runtime === helper;
  test(`${host ? 'Antigravity Helper + preload' : 'Node'} serves from sidecar cwd and exits with an open stream`, { timeout: 8000 }, async t => {
    const { child, exited, url } = await launch(t, runtime);
    const script = await fetch(url + '/preload.js');
    assert.equal(script.status, 200);
    if (host) assert.match(await script.text(), /getWorkspaceUris/);
    assert.equal((await fetch(url + '/api/swarm')).status, 200);
    const client = await stream(url);
    await client.next('snapshot');
    const start = performance.now();
    child.kill(host ? 'SIGINT' : 'SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - start < 2000);
  });
}

test('mobile/standalone fallback=recent resolves latest active workspace and candidate agent_pool POST works end-to-end', { timeout: 8000 }, async t => {
  const { root, open } = workspace(t);
  const prevDef = process.env.X_SWARM_DEFAULTS_PATH;
  const prevRecent = process.env.X_SWARM_RECENT_WORKSPACES_PATH;
  const defaultsPath = join(root, 'pool-defaults.json');
  const recentPath = join(root, 'recent-workspaces.json');
  process.env.X_SWARM_DEFAULTS_PATH = defaultsPath;
  process.env.X_SWARM_RECENT_WORKSPACES_PATH = recentPath;
  t.after(() => {
    if (prevDef === undefined) delete process.env.X_SWARM_DEFAULTS_PATH; else process.env.X_SWARM_DEFAULTS_PATH = prevDef;
    if (prevRecent === undefined) delete process.env.X_SWARM_RECENT_WORKSPACES_PATH; else process.env.X_SWARM_RECENT_WORKSPACES_PATH = prevRecent;
  });

  await initRepo(root);
  const db = open();
  const swarmId = await initSwarm(db, root, 'mobile-visible', { dynamic: true });
  // Server WITHOUT pinned repoRoot (like Antigravity Desktop / Mobile sidecar)
  const { url } = await serve(t);

  // Without fallback=recent, empty query stays NO_WORKSPACE (Desktop safety)
  const noFallback = await (await fetch(url + '/api/swarm')).json();
  assert.equal(noFallback.empty, true);
  assert.equal(noFallback.reason, 'NO_WORKSPACE');

  // With fallback=recent (sent by standalone/mobile top-level window), auto-attaches to the active swarm!
  const withFallback = await (await fetch(url + '/api/swarm?fallback=recent')).json();
  assert.equal(withFallback.empty, false);
  assert.equal(withFallback.swarm.id, swarmId);
  assert.equal(withFallback.swarm.goal, 'mobile-visible');

  // /api/swarm/workspaces lists the active workspace summary
  const wsList = await (await fetch(url + '/api/swarm/workspaces')).json();
  assert.equal(wsList.workspaces.length, 1);
  assert.equal(wsList.workspaces[0].repo_root, root);
  assert.equal(wsList.workspaces[0].active, true);

  // Save new candidate agent_pool via POST /api/swarm/defaults and add/switch member via profile_id
  const savePool = await fetch(url + '/api/swarm/defaults', {
    method: 'POST', headers: token,
    body: JSON.stringify({
      coordinator_profile_id: 'opus-lead',
      agent_pool: [
        { id: 'opus-lead', label: 'Opus 统筹', driver: 'claude', model: 'opus', effort: 'high', roles: ['coordinator', 'worker'], specialty: '统筹架构', enabled: true },
        { id: 'gemini-fe', label: 'Gemini 前端', driver: 'agy', model: 'gemini-4-neon-high', effort: null, roles: ['worker'], specialty: '前端 UI', enabled: true },
        { id: 'gpt-be', label: 'GPT 后端', driver: 'codex', model: null, effort: 'xhigh', roles: ['worker', 'verifier'], specialty: '后端与审查', enabled: true },
      ],
    }),
  });
  assert.equal(savePool.status, 200);
  const savedJson = await savePool.json();
  assert.equal(savedJson.defaults.coordinator.driver, 'claude');
  assert.equal(savedJson.defaults.agent_pool.length, 3);

  const addFe = await fetch(url + '/api/swarm/member/add', {
    method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'fe', role: 'worker', profile_id: 'gemini-fe' }),
  });
  assert.equal(addFe.status, 200);
  assert.equal((await addFe.json()).driver, 'agy');

  const swFe = await fetch(url + '/api/swarm/member', {
    method: 'POST', headers: token,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'fe', profile_id: 'gpt-be' }),
  });
  assert.equal(swFe.status, 200);
  assert.equal((await swFe.json()).driver, 'codex');
});
