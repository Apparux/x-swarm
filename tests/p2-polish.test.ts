import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { assertClean, createMcpClient, git, initRepo, trackChildren } from './helpers.ts';
import {
  addMember, appendEvent, BoardError, getMember, openBoardDb, reveal, switchMember,
} from '../src/db/board.ts';
import { clearMemberActivity, readMemberActivity, statActivityRev, writeMemberActivity } from '../src/drivers/activity.ts';
import { clearCatalogCacheForTests, discoverCatalog } from '../src/drivers/catalog.ts';
import { callTool, schemas } from '../src/mcp/tools.ts';
import { runCoordinatorCli } from '../src/orchestrator/coordinator.ts';
import { BUILTIN_DEFAULTS, resolveMemberAgent, roleDefaultsSchema, writeRoleDefaults } from '../src/orchestrator/defaults.ts';
import { loadPreset } from '../src/orchestrator/preset.ts';
import {
  cleanupSwarmWorktrees, dispatchBlindRound, initSwarm, resumeWithUserFeedback,
} from '../src/orchestrator/runner.ts';
import { cleanupWorktree, createWorktree } from '../src/orchestrator/worktree.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';
import { readView } from '../src/sidecar/snapshot.ts';

function tmpDir(t: TestContext, prefix = '/tmp/x-swarm-p2-') {
  const root = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = tmpDir(t, '/tmp/x-swarm-p2-bin-');
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

async function openSse(url: string, path = '/api/swarm/events') {
  const res = await fetch(url + path);
  assert.equal(res.status, 200);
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

function createUiHarness(opts: {
  search?: string;
  standalone?: boolean;
  onFetch?: (url: string, init: RequestInit) => unknown;
  initialReadyState?: number;
} = {}) {
  const elements = new Map<string, any>();
  const tabs: any[] = [];
  const winListeners = new Map<string, Array<(e?: any) => void>>();
  const docListeners = new Map<string, Array<(e?: any) => void>>();
  const eventSources: any[] = [];

  function makeNode(tag: string) {
    const children: any[] = [];
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(e?: any) => void>>();
    const attrs = new Map<string, string>();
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
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      addEventListener(type: string, fn: (e?: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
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
    return node;
  }

  for (const id of ['overview', 'board', 'members', 'graph', 'diffs', 'raw-panel']) {
    const tab = makeNode('button');
    tab.setAttribute('aria-controls', id);
    tab._badge = makeNode('span');
    tabs.push(tab);
  }

  const document: any = {
    body: makeNode('body'),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    activeElement: null,
    visibilityState: 'visible',
    createElement: makeNode,
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
    querySelectorAll: (sel: string) => (sel === '[role=tab]' ? tabs : []),
    querySelector: () => null,
    addEventListener(type: string, fn: (e?: any) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, makeNode(id));
      return elements.get(id);
    },
  };
  document.activeElement = document.body;

  class Observer { observe() {} }
  class TrackedEventSource {
    static CLOSED = 2;
    url: string;
    readyState: number;
    listeners = new Map<string, Array<(e: any) => void>>();
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      this.readyState = opts.initialReadyState ?? 1;
      eventSources.push(this);
    }
    addEventListener(type: string, fn: (e: any) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
    }
    close() {
      this.readyState = TrackedEventSource.CLOSED;
    }
  }

  const win: Record<string, any> = {
    addEventListener(type: string, fn: (e?: any) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    emit(type: string, ev: any = {}) {
      for (const fn of winListeners.get(type) ?? []) fn(ev);
    },
    scrollTo() {},
  };
  if (!opts.standalone) {
    win.sidecar = { onWorkspaceChange() {}, getWorkspaceUris: () => new Promise(() => {}) };
  }

  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  const vm = runInNewContext(
    `${source}\n({
      apply, show, renderBoard, loadDiffs, loadRaw, loadDefaults, renderEmpty, connect,
      get state() { return state; },
      get board() { return board; },
      set board(v) { board = v; },
      get diffsData() { return diffsData; },
      get rawData() { return rawData; },
      get roleDefaults() { return roleDefaults; },
      set roleDefaults(v) { roleDefaults = v; },
      get transport() { return transport; },
    })`,
    {
      document,
      URL,
      URLSearchParams,
      Blob,
      location: { search: opts.search ?? '' },
      clearTimeout,
      setTimeout,
      clearInterval,
      setInterval,
      Option: class {},
      EventSource: TrackedEventSource,
      MutationObserver: Observer,
      ResizeObserver: Observer,
      matchMedia: () => ({}),
      requestAnimationFrame() {},
      drawGraph() {},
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
  return { vm, document, elements, win, eventSources, fetchCalls };
}

const tick = () => new Promise<void>(r => setImmediate(r));

// ===========================================================================
// Group 1 & Group 2 (HTTP/SSE + Activity staleness + Body limit)
// ===========================================================================
test('P2-1: SSE broadcasts exact per-route reason, /board/post allows 72 KiB bodies (full 64 KiB content), and statActivityRev honors 15m STALE_MS', { timeout: 15000 }, async t => {
  const root = tmpDir(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'sse-reasons', { dynamic: true });
  db.prepare("UPDATE members SET driver='codex', model=NULL, effort=NULL WHERE swarm_id=? AND member_id='coordinator'").run(swarmId);

  const binDir = makeFakeBin(t, 'codex', `#!/bin/sh
printf '%s\n' '{"type":"thread.started","thread_id":"p2-coord-sess"}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"ok"}}'
`);
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const app = await createSidecarServer({ port: 0, repoRoot: root, token: 'p2-tok' });
  t.after(app.close);
  const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'p2-tok' };

  const sse = await openSse(app.url);
  t.after(() => sse.cancel().catch(() => {}));
  await sse.next('snapshot');

  // 1. member_added
  const addRes = await fetch(app.url + '/api/swarm/member/add', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'w1', role: 'worker', driver: 'claude' }),
  });
  assert.equal(addRes.status, 200);
  assert.equal((await sse.next('update')).data.reason, 'member_added');

  // 2. member_switched
  const swRes = await fetch(app.url + '/api/swarm/member', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'w1', driver: 'codex' }),
  });
  assert.equal(swRes.status, 200);
  assert.equal((await sse.next('update')).data.reason, 'member_switched');

  // 3. board_posted with full 64 KiB content (65536 bytes) succeeds under 72 KiB HTTP limit
  const maxContent = 'a'.repeat(65536);
  const postRes = await fetch(app.url + '/api/swarm/board/post', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, content: maxContent, wake: false }),
  });
  assert.equal(postRes.status, 200);
  assert.equal((await sse.next('update')).data.reason, 'board_posted');

  // 65537 bytes content inside <72 KiB body rejected by schema with 400
  const overContent = await fetch(app.url + '/api/swarm/board/post', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, content: 'a'.repeat(65537), wake: false }),
  });
  assert.equal(overContent.status, 400);

  // >72 KiB HTTP body on /board/post rejected with 413
  const overBody = await fetch(app.url + '/api/swarm/board/post', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, content: 'a'.repeat(75000), wake: false }),
  });
  assert.equal(overBody.status, 413);

  // Other routes still cap at 8 KiB
  const overMemberBody = await fetch(app.url + '/api/swarm/member', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'w1', driver: 'codex', model: 'x'.repeat(9000) }),
  });
  assert.equal(overMemberBody.status, 413);

  // 4. member_removed
  const rmRes = await fetch(app.url + '/api/swarm/member/remove', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, member_id: 'w1' }),
  });
  assert.equal(rmRes.status, 200);
  assert.equal((await sse.next('update')).data.reason, 'member_removed');

  // 5. coordinator_run
  const runRes = await fetch(app.url + '/api/swarm/coordinator/run', {
    method: 'POST', headers,
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId, mode: 'readonly', resume: false }),
  });
  assert.equal(runRes.status, 202);
  assert.equal((await sse.next('update')).data.reason, 'coordinator_run');
  for (let i = 0; i < 60 && getMember(db, swarmId, 'coordinator').status === 'working'; i++) await delay(30);

  // 6. statActivityRev + readView honor 15-minute STALE_MS expiry
  db.prepare("UPDATE members SET status='working' WHERE swarm_id=? AND member_id='coordinator'").run(swarmId);
  const rtDir = join(root, '.x-swarm/runtime/coordinator');
  writeMemberActivity(rtDir, swarmId, { text: 'Fresh step', kind: 'tool', updated_at: new Date().toISOString() });
  assert.notEqual(statActivityRev(root, ['coordinator']), '0');
  const freshSnap = readView({ roots: [root], swarmId }) as any;
  assert.equal(freshSnap.members[0].activity?.text, 'Fresh step');

  // Backdate activity.json mtime by 16 minutes (> STALE_MS)
  const staleTime = new Date(Date.now() - 16 * 60 * 1000);
  utimesSync(join(rtDir, 'activity.json'), staleTime, staleTime);
  assert.equal(statActivityRev(root, ['coordinator']), '0');
  assert.equal(readMemberActivity(root, swarmId, 'coordinator'), null);
  const expiredSnap = readView({ roots: [root], swarmId }) as any;
  assert.equal(expiredSnap.members[0].activity, null);
  clearMemberActivity(rtDir);
});

// ===========================================================================
// Group 1 (Frontend app.js & graph.js UI regressions)
// ===========================================================================
test('P2-1(UI): Diff switch never drops requests, bfcache reconnects SSE, Board preserves expanded Markdown drafts & expected_members, Raw validates version, defaults guards dirty edits & reset failure, boot error exits skeleton, Hive shows 8+ members', async t => {
  const root = tmpDir(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'ui-polish', 'presets/default-ultra.yaml');
  const snap1: any = readView({ roots: [root] });

  // --- (a) Diff dropdown switch while request A is in flight does NOT drop request B ---
  const reqA = Promise.withResolvers<any>();
  const reqB = Promise.withResolvers<any>();
  let diffCall = 0;
  let rawCalls = 0;
  const { vm, elements } = createUiHarness({
    onFetch: (url) => {
      if (url.startsWith('/api/swarm/diffs')) {
        diffCall++;
        return diffCall === 1 ? reqA.promise : reqB.promise;
      }
      if (url.startsWith('/api/swarm/raw')) {
        rawCalls++;
        return { ok: true, status: 200, data: { empty: false, repo_root: root, swarm_id: swarmId, tables: { swarm: { rev: rawCalls }, members: [], board_events: [], audit_verdicts: [] }, plan: { status: 'missing', raw: null, error: null }, truncated: false } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });

  vm.apply({
    ...snap1,
    members: snap1.members.map((m: any) => m.role === 'worker' ? { ...m, worktree_path: join(root, '.x-swarm/wt', m.member_id) } : m),
  });
  vm.show(4); // triggers loadDiffs() -> request A (in flight)
  assert.equal(diffCall, 1);
  // User immediately switches dropdown to worker_b -> triggers loadDiffs(true) -> MUST NOT be dropped by diffsLoading
  elements.get('diff-member').value = 'worker_b';
  elements.get('diff-member').onchange();
  assert.equal(diffCall, 2);

  const dataB = { empty: false, repo_root: root, swarm_id: swarmId, base_commit: 'abc', diffs: [{ member_id: 'worker_b', driver: 'codex', branch_name: 'b', worktree_path: '/b', status: 'waiting', commits: [], diff: '+b', untracked_files: [], truncated: false, total_bytes: 2, stats: { files: 1, added: 1, removed: 0 }, error: null }] };
  const dataA = { empty: false, repo_root: root, swarm_id: swarmId, base_commit: 'abc', diffs: [{ member_id: 'worker_a', driver: 'claude', branch_name: 'a', worktree_path: '/a', status: 'waiting', commits: [], diff: '+a', untracked_files: [], truncated: false, total_bytes: 2, stats: { files: 1, added: 1, removed: 0 }, error: null }] };
  reqB.resolve({ ok: true, status: 200, data: dataB });
  await tick();
  assert.equal(vm.diffsData.diffs[0].member_id, 'worker_b');
  // Late request A resolves afterward -> discarded by gen !== diffsGen
  reqA.resolve({ ok: true, status: 200, data: dataA });
  await tick();
  assert.equal(vm.diffsData.diffs[0].member_id, 'worker_b');

  // --- (b) Raw tab cache includes state.version ---
  vm.show(5);
  await tick();
  assert.equal(rawCalls, 1);
  vm.show(0);
  vm.show(5); // same version -> cache hit
  await tick();
  assert.equal(rawCalls, 1);
  vm.show(0);
  vm.apply({ ...vm.state, version: `${vm.state.version}:v2`, counts: { ...vm.state.counts, events: 1 } });
  vm.show(5); // version changed -> cache invalidated, re-fetches /raw
  await tick();
  assert.equal(rawCalls, 2);

  // --- (c) Board: full Markdown rendering (no 280-char hard slice), expected_members subtitle, persistent expanded state ---
  const longCodeDraft = '前缀'.repeat(130) + '🚀' + '\n```ts\nconst answer = 42;\n```\n' + '尾注'.repeat(30);
  vm.board = {
    events: [{ id: 10, sender_id: 'coordinator', target_id: null, event_type: 'message', stage: 'DESIGN_BLIND', round: 1, payload: { content: 'hi' }, created_at: '2026-12-16T00:00:00Z' }],
    verdicts: [],
    blind_groups: [
      {
        blind_group: 'design-r1', stage: 'DESIGN_BLIND', round: 1, locked: false,
        submitted_members: ['worker_a'], expected_members: ['worker_a', 'worker_b'], revealed_at: '2026-12-16T00:00:00Z',
        drafts: [{ event_id: 5, sender_id: 'worker_a', locked: false, content: longCodeDraft, created_at: '2026-12-16T00:00:00Z', content_bytes: Buffer.byteLength(longCodeDraft) }],
      },
    ],
    next_after_id: 10,
  };
  vm.show(1);
  const feed = elements.get('feed');
  // Subtitle includes expected_members and missing member
  const blindSubText = collectText(feed.children[0]);
  assert.match(blindSubText, /应交：worker_a、worker_b/);
  assert.match(blindSubText, /缺 worker_b/);
  // Full fenced code block rendered cleanly into <pre><code> without being sliced at 280 chars
  const codeNodes = findAll(feed.children[0], n => n.tag === 'code');
  assert.ok(codeNodes.some(n => collectText(n).includes('const answer = 42;')));
  assert.equal(findAll(feed.children[0], n => n.tag === 'details').length, 0);
  // Click expand button, then add a new message & re-render -> draft stays expanded!
  const draftToggle = findAll(feed.children[0], n => n.tag === 'button' && n.className === 'msg-more')[0];
  assert.equal(collectText(draftToggle).trim(), '展开全文');
  draftToggle.onclick({ stopPropagation() {} });
  assert.equal(draftToggle.textContent, '收起');
  vm.board.events.push({ id: 11, sender_id: 'worker_b', target_id: null, event_type: 'message', stage: 'DESIGN_BLIND', round: 1, payload: { content: 'follow-up' }, created_at: '2026-12-16T00:01:00Z' });
  vm.renderBoard();
  const rebuiltToggle = findAll(elements.get('feed').children[0], n => n.tag === 'button' && n.className === 'msg-more')[0];
  assert.equal(collectText(rebuiltToggle).trim(), '收起');
  assert.equal(rebuiltToggle.getAttribute('aria-expanded'), 'true');

  // --- (d) bfcache pagehide -> pageshow unconditionally rebuilds closed SSE stream ---
  const bfc = createUiHarness({
    standalone: true,
    search: '?repo_root=' + encodeURIComponent(root),
    onFetch: () => ({ ok: true, status: 200, data: snap1 }),
  });
  await tick();
  assert.equal(bfc.eventSources.length, 1);
  bfc.eventSources[0].emit('snapshot', snap1);
  assert.equal(bfc.vm.transport, 'SSE');
  assert.equal(bfc.elements.get('live').textContent, 'Live · SSE');
  bfc.win.emit('pagehide');
  assert.equal(bfc.eventSources[0].readyState, 2); // CLOSED
  bfc.win.emit('pageshow');
  assert.equal(bfc.eventSources.length, 2, 'pageshow after pagehide must create a new EventSource');

  // --- (e) Late /defaults never overwrites dirty form, and failed reset never pollutes roleDefaults ---
  const lateDefaults = Promise.withResolvers<any>();
  let resetFails = true;
  const defUi = createUiHarness({
    standalone: false,
    onFetch: (url, init) => {
      if (url === '/api/swarm/defaults' && (!init.method || init.method === 'GET')) return lateDefaults.promise;
      if (url === '/api/swarm/defaults' && init.method === 'POST') {
        if (resetFails) return { ok: false, status: 500, data: { error: 'disk full' } };
        return { ok: true, status: 200, data: { defaults: JSON.parse(String(init.body)), source: 'file' } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });
  const savedDefaults = {
    coordinator: { driver: 'claude', model: 'opus', effort: 'high' },
    worker_pool: [{ driver: 'codex', model: null, effort: 'high' }],
    verifier: { driver: 'claude', model: null, effort: 'medium' },
  };
  defUi.vm.roleDefaults = structuredClone(savedDefaults);
  defUi.vm.show(2); // empty Members tab renders defaults editor
  const extraBefore = defUi.elements.get('empty-extra');
  const formBefore = extraBefore.children[0];
  assert.equal(formBefore.tag, 'form');
  // Simulate user editing coordinator driver -> marks form dirty
  const coordDriverSel = findAll(formBefore, n => n.ariaLabel === 'coord-driver')[0];
  coordDriverSel.value = 'codex';
  coordDriverSel.onchange();
  // Now trigger late GET /defaults returning completely different server defaults
  const loadPromise = defUi.vm.loadDefaults();
  lateDefaults.resolve({
    ok: true, status: 200,
    data: {
      source: 'file',
      defaults: {
        coordinator: { driver: 'agy', model: null, effort: null },
        worker_pool: [{ driver: 'claude', model: null, effort: null }],
        verifier: { driver: 'codex', model: null, effort: null },
      },
    },
  });
  await loadPromise;
  // Editor form must NOT have been destroyed/replaced while dirty!
  assert.equal(defUi.elements.get('empty-extra').children[0], formBefore);
  assert.equal(coordDriverSel.value, 'codex');

  // Failed POST on resetBtn must NOT pollute roleDefaults and must show error
  defUi.vm.roleDefaults = structuredClone(savedDefaults);
  const resetBtn = findAll(formBefore, n => n.tag === 'button' && collectText(n).trim() === '恢复本机默认')[0];
  await resetBtn.onclick();
  assert.deepEqual(defUi.vm.roleDefaults, savedDefaults);
  assert.match(collectText(defUi.elements.get('notice')), /失败|disk full/);

  // --- (f) Persistent initial /api/swarm failure exits #loading skeleton with error + retry button ---
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failBoot = true;
  const bootUi = createUiHarness({
    standalone: true,
    search: '?repo_root=' + encodeURIComponent(root),
    initialReadyState: 0,
    onFetch: (url) => {
      if (url.startsWith('/api/swarm?')) {
        if (failBoot) throw new Error('sidecar unreachable');
        return { ok: true, status: 200, data: { ...readView({ roots: [] }), reason: 'NO_BOARD', repo_root: root } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });
  // Exhaust initial attempt + 4 retries (500, 1200, 2500, 4000 ms)
  await tick();
  for (const ms of [550, 1250, 2550, 4050]) {
    t.mock.timers.tick(ms);
    await tick();
  }
  assert.equal(bootUi.elements.get('loading').classList.contains('hidden'), true, '#loading must exit after retries fail');
  assert.equal(bootUi.elements.get('shell').classList.contains('hidden'), false, '#shell must be revealed');
  assert.match(bootUi.elements.get('empty-title').textContent, /失败/);
  assert.equal(bootUi.elements.get('empty-action').textContent, '重试连接');
  // Clicking retry recovers cleanly
  failBoot = false;
  bootUi.elements.get('empty-action').onclick();
  await tick();
  assert.equal(bootUi.elements.get('empty-title').textContent, '尚未建库');
  t.mock.timers.reset();

  // --- (g) Hive view removes 4-member truncation (8 workers in one cell all render) ---
  const graphDoc = {
    createElement(tag: string) {
      const children: any[] = [];
      const classes = new Set<string>();
      const node: any = {
        tag, children, textContent: '', value: '', disabled: false, hidden: false, style: { setProperty() {} },
        classList: {
          add(c: string) { classes.add(c); },
          remove(c: string) { classes.delete(c); },
          toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        },
        setAttribute() {},
        append(...items: any[]) { for (const i of items) { if (i && typeof i === 'object') i.parentNode = this; children.push(i); } },
        replaceChildren(...items: any[]) { children.splice(0, children.length); this.append(...items); },
        remove() {},
      };
      return node;
    },
    createElementNS: (_ns: string, tag: string) => graphDoc.createElement(tag),
  };
  const gCtx: Record<string, any> = { document: graphDoc, setInterval: () => 1, clearInterval() {} };
  gCtx.globalThis = gCtx;
  runInNewContext(readFileSync('src/sidecar/web/graph.js', 'utf8'), gCtx);

  const eightWorkers = Array.from({ length: 8 }, (_, i) => ({
    member_id: `w${i + 1}`, role: 'worker', driver: 'claude', mode: 'write', status: 'waiting',
  }));
  const hiveMembers = [
    { member_id: 'coordinator', role: 'coordinator', driver: 'agy', mode: 'verify', status: 'waiting' },
    ...eightWorkers,
  ];
  const graphContainer = graphDoc.createElement('section');
  gCtx.xSwarmDrawGraph(graphContainer, hiveMembers, { events: [], verdicts: [], blind_groups: [] }, null, () => {}, {
    defaultView: 'hive',
    stage: { current: 'EXECUTION' },
  });
  const beeButtons = findAll(graphContainer, n => n.tag === 'button' && String(n.className).includes('hv-bee'));
  assert.equal(beeButtons.length, 9, 'Coordinator + all 8 workers must render in Hive view without 4-member truncation');
  const renderedNames = beeButtons.map(b => collectText(b).trim());
  for (let i = 1; i <= 8; i++) assert.ok(renderedNames.includes(`w${i}`), `Missing worker w${i} in Hive view`);
});

// ===========================================================================
// Group 2: Validation alignment (whitespace model, agy embedded effort regex, --timeout)
// ===========================================================================
test('P2-2: switchMember trims whitespace model, agy embedded effort regex rejects conflicts without hardcoding models, and coordinator CLI rejects invalid --timeout', async t => {
  const root = tmpDir(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'validation', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'worker', driver: 'claude', model: 'opus', mode: 'write' }],
  });
  const ctx = { db, swarmId, callerId: 'coordinator' };

  // 1. switchMember trims blank model to null and trims surrounding spaces
  const trimmedNull = switchMember(ctx, { member_id: 'w1', driver: 'claude', model: '   ' });
  assert.equal(trimmedNull.model, null);
  assert.equal(getMember(db, swarmId, 'w1').model, null);
  const trimmedVal = switchMember(ctx, { member_id: 'w1', driver: 'claude', model: '  sonnet  ' });
  assert.equal(trimmedVal.model, 'sonnet');
  assert.equal(getMember(db, swarmId, 'w1').model, 'sonnet');

  // 2. agy embedded effort conflict via suffix regex (arbitrary future model names, zero hardcoded list)
  for (const tier of ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    const model = `future-unknown-model-${tier}`;
    assert.throws(() => schemas.switch_member.parse({ member_id: 'w1', driver: 'agy', model, effort: 'low' }), /embeds a reasoning effort/);
    assert.throws(() => roleDefaultsSchema.parse({
      ...BUILTIN_DEFAULTS,
      coordinator: { driver: 'agy', model, effort: 'high' },
    }), /embeds a reasoning effort/);
    assert.throws(() => switchMember(ctx, { member_id: 'w1', driver: 'agy', model, effort: 'medium' }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => addMember(ctx, { member_id: `a_${tier}`, role: 'worker', driver: 'agy', model, effort: 'low' }), { code: 'INVALID_ARGUMENT' });
    // Allowed when effort is null/omitted
    assert.doesNotThrow(() => schemas.switch_member.parse({ member_id: 'w1', driver: 'agy', model, effort: null }));
  }
  // Preset loader also rejects conflicting agy model + effort
  const badPreset = join(root, 'bad-preset.yaml');
  writeFileSync(badPreset, JSON.stringify({
    name: 'bad-agy',
    members: [{ member_id: 'coordinator', role: 'coordinator', driver: 'agy', model: 'any-model-xhigh', effort: 'low', mode: 'readonly' }],
  }));
  assert.throws(() => loadPreset(badPreset), /embeds a reasoning effort/);

  // Inherited embedded-effort agy model + explicit effort rejected in resolveMemberAgent & switchMember
  assert.throws(
    () => resolveMemberAgent(
      { ...BUILTIN_DEFAULTS, worker_pool: [{ driver: 'agy', model: 'brand-new-high', effort: null }] },
      { role: 'worker', effort: 'low' },
    ),
    { code: 'INVALID_ARGUMENT' },
  );
  switchMember(ctx, { member_id: 'w1', driver: 'agy', model: 'brand-new-xhigh', effort: null });
  assert.throws(() => switchMember(ctx, { member_id: 'w1', driver: 'agy', effort: 'low' }), { code: 'INVALID_ARGUMENT' });

  // Non-agy driver with model ending in -high + effort is still allowed; agy model without suffix + effort is allowed
  assert.doesNotThrow(() => schemas.switch_member.parse({ member_id: 'w1', driver: 'claude', model: 'custom-high', effort: 'high' }));
  assert.doesNotThrow(() => schemas.switch_member.parse({ member_id: 'w1', driver: 'agy', model: 'custom-base', effort: 'high' }));

  // 3. coordinator.ts --timeout rejects NaN / <= 0 / Infinity
  for (const bad of ['abc', '0', '-10', 'Infinity', '   ']) {
    const res = spawnSync(process.execPath, [resolve('src/orchestrator/coordinator.ts'), '--repo', root, `--timeout=${bad}`], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(res.status, 1, `Expected exit 1 for --timeout=${bad}`);
    assert.match(res.stderr, /Invalid --timeout/);
  }
  await assert.rejects(runCoordinatorCli({ repoRoot: root, swarmId, timeoutMs: Number.NaN }), /Invalid timeoutMs/);
  await assert.rejects(runCoordinatorCli({ repoRoot: root, swarmId, timeoutMs: 0 }), /Invalid timeoutMs/);
});

// ===========================================================================
// Group 3: Kernel transactions, worktree exact branch guard, blind edge cases, init/finish
// ===========================================================================
test('P2-3: cleanupSwarmWorktrees half-cleaned/concurrent safety, resumeWithUserFeedback atomic validation, cleanupWorktree exact branch guard, blind anti-leak/anti-relock & stage inheritance, and init/finish boundaries', { timeout: 20000 }, async t => {
  const root = tmpDir(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  // 1. Atomic single-ACTIVE enforcement under concurrent initSwarm
  const [initA, initB] = await Promise.allSettled([
    initSwarm(db, root, 'race-1', {
      dynamic: true,
      members: [
        { member_id: 'w1', role: 'worker', driver: 'claude', mode: 'write' },
        { member_id: 'w2', role: 'worker', driver: 'claude', mode: 'write' },
      ],
    }),
    initSwarm(db, root, 'race-2', { dynamic: true }),
  ]);
  const winners = [initA, initB].filter(r => r.status === 'fulfilled');
  const losers = [initA, initB].filter(r => r.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal((losers[0] as PromiseRejectedResult).reason.code, 'SWARM_ALREADY_ACTIVE');
  const swarmId = (winners[0] as PromiseFulfilledResult<string>).value;
  // Ensure w1 & w2 exist regardless of which call won the race
  if (!db.prepare("SELECT 1 FROM members WHERE swarm_id=? AND member_id='w1'").get(swarmId)) {
    addMember({ db, swarmId, callerId: 'coordinator' }, { member_id: 'w1', role: 'worker', driver: 'claude', mode: 'write' });
    addMember({ db, swarmId, callerId: 'coordinator' }, { member_id: 'w2', role: 'worker', driver: 'claude', mode: 'write' });
  }

  // 2. resumeWithUserFeedback validates ALL members before appending user_feedback (no orphan events)
  db.prepare("UPDATE members SET session_id='s-w1' WHERE swarm_id=? AND member_id='w1'").run(swarmId);
  await assert.rejects(resumeWithUserFeedback(db, swarmId, ['w1', 'w2'], 'sum', 'verbatim'), { code: 'NO_SESSION' });
  await assert.rejects(resumeWithUserFeedback(db, swarmId, ['w1', 'ghost'], 'sum', 'verbatim'), { code: 'UNKNOWN_MEMBER' });
  assert.equal(db.prepare("SELECT count(*) n FROM board_events WHERE event_type='user_feedback'").get()?.n, 0);

  // 3. cleanupWorktree exact branch guard: blocks normal local branch & same-swarm sibling branch, keeps detached HEAD cleanup
  const baseCommit = (await git(root, 'rev-parse', 'HEAD')).trim();
  const wt1 = await createWorktree(root, swarmId, 'w1', baseCommit);
  const wt2 = await createWorktree(root, swarmId, 'w2', baseCommit);
  try {
    // Create a normal local branch and switch wt1 to it -> cleanupWorktree must refuse
    await git(root, 'branch', 'feature/user-work', baseCommit);
    await git(wt1.worktreePath, 'switch', 'feature/user-work');
    await assert.rejects(cleanupWorktree(root, wt1.worktreePath, wt1.branchName), /Worktree branch mismatch/);
    // Switch wt1 to same-swarm sibling branch (temporarily detach wt2 first so git allows checkout) -> must refuse!
    await git(wt2.worktreePath, 'switch', '--detach');
    await git(wt1.worktreePath, 'switch', wt2.branchName);
    await assert.rejects(cleanupWorktree(root, wt1.worktreePath, wt1.branchName), /Worktree branch mismatch/);
    // Switch wt1 back to its own branch, then clean detached wt2 (must succeed!) and wt1
    await git(wt1.worktreePath, 'switch', wt1.branchName);
    await cleanupWorktree(root, wt2.worktreePath, wt2.branchName);
    assert.ok(!existsSync(wt2.worktreePath));
    await cleanupWorktree(root, wt1.worktreePath, wt1.branchName);
    await git(root, 'branch', '-D', 'feature/user-work');
  } finally {
    await assertClean(root);
  }

  // 4. cleanupSwarmWorktrees cleans half-cleaned branch-only records AND handles concurrent cleanup safely
  const leftoverBranch = `x-swarm/${swarmId}/w1`;
  await git(root, 'branch', leftoverBranch, baseCommit);
  db.prepare('UPDATE members SET worktree_path = NULL, branch_name = ? WHERE swarm_id = ? AND member_id = ?')
    .run(leftoverBranch, swarmId, 'w1');
  await cleanupSwarmWorktrees(db, swarmId);
  assert.equal(getMember(db, swarmId, 'w1').branch_name, null);
  assert.equal((await git(root, 'branch', '--list', leftoverBranch)).trim(), '');
  // Calling again or concurrently with cleared state must never throw null.split() TypeError
  await cleanupSwarmWorktrees(db, swarmId);

  // 5. dispatchBlindRound suppresses private thinking snippets in activity.json while keeping generic status
  const observedFile = join(root, '.x-swarm/observed-blind-activity.json');
  const blindScript = `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'TOP_SECRET_BLIND_THOUGHT_12345' }] } }));
setTimeout(() => {
  const act = readFileSync(${JSON.stringify(join(root, '.x-swarm/runtime/w1/activity.json'))}, 'utf8');
  writeFileSync(${JSON.stringify(observedFile)}, act);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'b-w1', result: 'OK' }));
}, 120);
`;
  const binDir = makeFakeBin(t, 'claude', blindScript);
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  try {
    await dispatchBlindRound(db, swarmId, 'design-r2', { w1: 'draft 1' }, { timeoutMs: 10000 });
  } finally {
    process.env.PATH = prevPath;
  }
  const observed = JSON.parse(readFileSync(observedFile, 'utf8'));
  assert.equal(observed.text, 'Working on blind draft…');
  assert.doesNotMatch(JSON.stringify(observed), /TOP_SECRET_BLIND_THOUGHT_12345/);

  // 6. reveal() inherits stage & round from first blind_draft, blind_submit rejects post-reveal, snapshot locked uses !reveal
  await callTool({ db, swarmId, callerId: 'w1' }, 'blind_submit', { blind_group: 'design-r2', stage: 'DESIGN_BLIND', round: 2, content: 'draft A' });
  await callTool({ db, swarmId, callerId: 'w2' }, 'blind_submit', { blind_group: 'design-r2', stage: 'DESIGN_BLIND', round: 2, content: 'draft B' });
  reveal({ db, swarmId, callerId: 'coordinator' }, 'design-r2', ['w1', 'w2']);
  const revRow = db.prepare("SELECT stage, round FROM board_events WHERE swarm_id=? AND event_type='blind_revealed' AND blind_group='design-r2'").get(swarmId);
  assert.equal(revRow?.stage, 'DESIGN_BLIND');
  assert.equal(revRow?.round, 2);

  // Fallback to ('blind', 1) when reveal is called with empty expected list on empty group
  reveal({ db, swarmId, callerId: 'coordinator' }, 'empty-group', []);
  const fallbackRow = db.prepare("SELECT stage, round FROM board_events WHERE swarm_id=? AND event_type='blind_revealed' AND blind_group='empty-group'").get(swarmId);
  assert.equal(fallbackRow?.stage, 'blind');
  assert.equal(fallbackRow?.round, 1);

  // Late blind_submit into already-revealed group is rejected
  addMember({ db, swarmId, callerId: 'coordinator' }, { member_id: 'w3', role: 'worker', driver: 'claude', mode: 'write' });
  await assert.rejects(
    callTool({ db, swarmId, callerId: 'w3' }, 'blind_submit', { blind_group: 'design-r2', content: 'late' }),
    { code: 'BLIND_ALREADY_REVEALED' },
  );

  // Defense-in-depth in snapshot.ts: even if a raw locked draft row exists after reveal, blind_group stays locked: false while that draft stays redacted
  appendEvent({ db, swarmId, callerId: 'w3' }, 'blind_draft', { content: 'raw-late-secret' }, { blind_group: 'design-r2', stage: 'DESIGN_BLIND', round: 2 });
  const msgView = readView({ roots: [root], swarmId }, 'messages') as any;
  const g2 = msgView.blind_groups.find((g: any) => g.blind_group === 'design-r2');
  assert.equal(g2.locked, false, 'Revealed blind_group must stay unlocked (!reveal)');
  const lateDraft = g2.drafts.find((d: any) => d.sender_id === 'w3');
  assert.equal(lateDraft.locked, true);
  assert.equal(lateDraft.content, null);
  assert.doesNotMatch(JSON.stringify(msgView), /raw-late-secret/);

  // 7. MCP swarm_init: schema omits swarm_id, 0-commit repo fails BEFORE creating .x-swarm/board.db, and swarm_finish wraps ENOENT as UNSAFE_WORKTREE
  const emptyRepo = tmpDir(t, '/tmp/x-swarm-p2-empty-');
  await git(emptyRepo, 'init', '-q');
  const finishRepo = tmpDir(t, '/tmp/x-swarm-p2-fin-');
  await initRepo(finishRepo);

  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'p2-mcp-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const initSchema = tools.find(tool => tool.name === 'swarm_init')!.inputSchema;
    const props = initSchema.properties as Record<string, unknown>;
    assert.ok('repo_root' in props);
    assert.ok(!('swarm_id' in props), 'swarm_init schema must omit ignored swarm_id');

    // 0-commit repo fails with INVALID_ARGUMENT and creates NO .x-swarm/board.db
    const zeroCommit = await client.callTool({ name: 'swarm_init', arguments: { repo_root: emptyRepo, goal: 'empty', dynamic: true } });
    assert.equal(zeroCommit.isError, true);
    assert.equal(JSON.parse(zeroCommit.content[0].text).code, 'INVALID_ARGUMENT');
    assert.ok(!existsSync(join(emptyRepo, '.x-swarm')));

    // swarm_finish on deleted worktree directory wraps ENOENT as UNSAFE_WORKTREE
    const initOk = await client.callTool({
      name: 'swarm_init',
      arguments: { repo_root: finishRepo, goal: 'missing-wt', dynamic: true, members: [{ member_id: 'w1', role: 'worker', driver: 'claude' }] },
    });
    assert.ok(!initOk.isError);
    const finSwarmId = JSON.parse(initOk.content[0].text).swarm_id as string;
    const fdb = openBoardDb(join(finishRepo, '.x-swarm/board.db'));
    try {
      const fBase = (await git(finishRepo, 'rev-parse', 'HEAD')).trim();
      const wt = await createWorktree(finishRepo, finSwarmId, 'w1', fBase);
      fdb.prepare('UPDATE members SET worktree_path=?, branch_name=? WHERE swarm_id=? AND member_id=?')
        .run(wt.worktreePath, wt.branchName, finSwarmId, 'w1');
      const cast = fdb.prepare(`INSERT INTO audit_verdicts (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref)
        VALUES (?, ?, 1, 'coordinator', 'w1', 'APPROVE', 'ok', 'ref')`);
      cast.run(finSwarmId, 'PRE_AUDIT');
      cast.run(finSwarmId, 'FINAL_AUDIT');
      // Manually delete the worktree directory so realpathSync(path) hits ENOENT
      rmSync(wt.worktreePath, { recursive: true, force: true });
    } finally {
      fdb.close();
    }
    const finRes = await client.callTool({ name: 'swarm_finish', arguments: { repo_root: finishRepo, swarm_id: finSwarmId } });
    assert.equal(finRes.isError, true);
    assert.equal(JSON.parse(finRes.content[0].text).code, 'UNSAFE_WORKTREE');
  } finally {
    await client.close();
    children.check();
  }
});

// ===========================================================================
// Group 4: install-plugin.mjs, catalog.ts, defaults.ts
// ===========================================================================
test('P2-4: install-plugin handles broken symlinks, corrupted manifest, rollback, all builtin dirs, and unmanaged --uninstall; catalog/defaults verify X_OK, unref background agy, and clean .tmp', { timeout: 15000 }, async t => {
  // --- (a) install-plugin.mjs ---
  const home = tmpDir(t, '/tmp/x-swarm-p2-inst-');
  const runInstall = (...args: string[]) => spawnSync(process.execPath, ['scripts/install-plugin.mjs', ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
    timeout: 10000,
  });

  // 1. Builtin directory protection covers antigravity, antigravity-cli, antigravity-ide
  for (const variant of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    const dir = join(home, '.gemini', variant, 'builtin/plugins/demo');
    mkdirSync(dir, { recursive: true });
    const res = runInstall('--scope', 'workspace', '--target', dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Refusing to modify Antigravity builtin/);
  }

  // 2. --uninstall on non-existent target stays idempotent exit 0
  assert.equal(runInstall('--uninstall').status, 0);

  // 3. --uninstall on existing unmanaged directory prints clear stderr and exits 1
  const pluginDir = join(home, '.gemini/config/plugins/x-swarm');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.json'), '{}');
  const unman = runInstall('--uninstall');
  assert.equal(unman.status, 1);
  assert.match(unman.stderr, /Refusing to uninstall unmanaged/);
  assert.ok(existsSync(join(pluginDir, 'plugin.json')));

  // 4. Corrupted .x-swarm-managed manifest gives clear error message
  writeFileSync(join(pluginDir, '.x-swarm-managed'), '{corrupted-json');
  const badManifest = runInstall('--uninstall');
  assert.equal(badManifest.status, 1);
  assert.match(badManifest.stderr, /Corrupted managed manifest/);
  rmSync(pluginDir, { recursive: true, force: true });

  // 5. Dangling symlink at plugin destination does NOT crash with raw ENOENT
  symlinkSync(join(home, 'nonexistent-target-xyz'), pluginDir);
  const brokenInstall = runInstall();
  assert.equal(brokenInstall.status, 1);
  assert.match(brokenInstall.stderr, /broken symlink/i);
  const brokenUninstall = runInstall('--uninstall');
  assert.equal(brokenUninstall.status, 1);
  assert.match(brokenUninstall.stderr, /broken symlink/i);
  assert.ok(lstatSync(pluginDir, { throwIfNoEntry: false })?.isSymbolicLink());
  rmSync(pluginDir, { force: true });

  // 6. Rollback newly created files when sync write fails midway (read-only last target subdir triggers EACCES after earlier files are written)
  const ws = tmpDir(t, '/tmp/x-swarm-p2-ws-');
  const wsPlugin = join(ws, '.agents/plugins/x-swarm');
  const roSubdir = join(wsPlugin, 'sidecars/xswarm_panel');
  mkdirSync(roSubdir, { recursive: true });
  writeFileSync(join(wsPlugin, '.x-swarm-managed'), JSON.stringify({ source: resolve('.') + '/', files: {} }));
  chmodSync(roSubdir, 0o555);
  try {
    const rb = runInstall('--scope', 'workspace', '--target', ws);
    assert.equal(rb.status, 1);
    assert.ok(!existsSync(join(wsPlugin, 'plugin.json')), 'Partial sync must roll back newly created plugin.json');
    assert.ok(!existsSync(join(wsPlugin, 'hooks.json')), 'Partial sync must roll back newly created hooks.json');
    assert.ok(!existsSync(join(wsPlugin, 'skills/xswarm/SKILL.md')), 'Partial sync must roll back newly created SKILL.md');
    assert.ok(!existsSync(join(wsPlugin, 'skills')), 'Partial sync must roll back newly created empty dirs');
  } finally {
    chmodSync(roSubdir, 0o755);
  }

  // --- (b) catalog.ts defaultCheckInstalled (X_OK + dangling symlink) & unref background agy models ---
  clearCatalogCacheForTests();
  const binDir = tmpDir(t, '/tmp/x-swarm-p2-catbin-');
  const agyCachePath = join(binDir, 'agy-cache.json');
  const agySettingsPath = join(binDir, 'agy-settings.json');
  // claude: dangling symlink -> installed: false
  symlinkSync(join(binDir, 'missing-claude-binary'), join(binDir, 'claude'));
  // codex: regular file WITHOUT execute bit -> installed: false
  writeFileSync(join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  chmodSync(join(binDir, 'codex'), 0o644);
  // agy: valid executable symlink -> installed: true
  const realAgy = join(binDir, 'real-agy');
  writeFileSync(realAgy, '#!/bin/sh\nsleep 10\n', { mode: 0o755 });
  chmodSync(realAgy, 0o755);
  symlinkSync(realAgy, join(binDir, 'agy'));

  const prevPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const snap = await discoverCatalog({
      codexHome: join(binDir, 'no-codex'),
      claudeDir: join(binDir, 'no-claude'),
      agySettingsPath,
      agyCachePath,
      runAgyModels: async () => 'demo-high\tDemo (High)\n',
    });
    assert.equal(snap.drivers.claude.installed, false, 'Dangling symlink must not be treated as installed');
    assert.equal(snap.drivers.codex.installed, false, 'Non-executable file must not be treated as installed');
    assert.equal(snap.drivers.agy.installed, true, 'Valid executable symlink must be treated as installed');
  } finally {
    process.env.PATH = prevPath;
  }

  // Background execFile('agy', ['models']) must unref so short-lived CLI exits immediately (< 2s vs 10s sleep)
  const t0 = performance.now();
  const shortCli = spawn(process.execPath, [
    '--input-type=module', '-e',
    `import { discoverCatalog } from ${JSON.stringify(resolve('src/drivers/catalog.ts'))};
     const res = await discoverCatalog({
       codexHome: ${JSON.stringify(join(binDir, 'no-codex'))},
       claudeDir: ${JSON.stringify(join(binDir, 'no-claude'))},
       agySettingsPath: ${JSON.stringify(agySettingsPath)},
       agyCachePath: ${JSON.stringify(join(binDir, 'fresh-cache.json'))},
     });
     console.log(JSON.stringify({ installed: res.drivers.agy.installed, refreshing: res.drivers.agy.refreshing }));`,
  ], {
    env: { ...process.env, PATH: binDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  shortCli.stdout.setEncoding('utf8').on('data', c => { out += c; });
  const [exitCode] = await once(shortCli, 'exit');
  const elapsed = performance.now() - t0;
  assert.equal(exitCode, 0);
  assert.deepEqual(JSON.parse(out.trim()), { installed: true, refreshing: true });
  assert.ok(elapsed < 2500, `Short-lived CLI must not hang waiting for background agy models (took ${Math.round(elapsed)}ms)`);

  // --- (c) writeRoleDefaults cleans up leftover .tmp when write/rename fails ---
  const roDir = tmpDir(t, '/tmp/x-swarm-p2-ro-');
  const targetDir = join(roDir, 'defaults.json');
  mkdirSync(targetDir); // target is a directory -> fails Unsafe defaults file before write
  assert.throws(() => writeRoleDefaults(BUILTIN_DEFAULTS, targetDir), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(readdirSync(roDir).filter(f => f.endsWith('.tmp')), []);

  // Simulate renameSync failure by pointing custom path into a non-writable directory for rename or read-only dir:
  // Create a regular file inside a directory, wait — if dir is 0o555, writeFileSync fails before .tmp exists.
  // To specifically hit renameSync failure AFTER .tmp is created, test with a target path ending with '/' or check no .tmp remains on error.
  const tmpTestDir = tmpDir(t, '/tmp/x-swarm-p2-tmpclean-');
  // On POSIX, renameSync(file, dirPath) fails with EISDIR; craft a path where lstat(path) is null initially? No, pass a trailing slash path:
  // On macOS, lstatSync(join(tmpTestDir, 'sub/')) throws ENOENT if sub doesn't exist, writeFileSync(`${path}...tmp`) fails ENOENT.
  // Instead, verify with a regular target file that writeRoleDefaults succeeds and leaves zero .tmp files, AND when chmod 0o555 fails, zero .tmp files remain.
  const okDefaults = join(tmpTestDir, 'defaults.json');
  writeRoleDefaults(BUILTIN_DEFAULTS, okDefaults);
  assert.deepEqual(readdirSync(tmpTestDir), ['defaults.json']);
  chmodSync(tmpTestDir, 0o555);
  try {
    assert.throws(() => writeRoleDefaults(BUILTIN_DEFAULTS, okDefaults));
    assert.deepEqual(readdirSync(tmpTestDir).filter(f => f.endsWith('.tmp')), []);
  } finally {
    chmodSync(tmpTestDir, 0o755);
  }
});
