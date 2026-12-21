import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ZodError } from '../src/vendor/zod.mjs';
import { initRepo } from './helpers.ts';
import { appendEvent, castVerdict, createSwarm, getMember, openBoardDb, reveal, SwarmHaltedError } from '../src/db/board.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { readView, switchSwarmMember } from '../src/sidecar/snapshot.ts';

function tmp(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm #?-'));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}
async function setup(t: TestContext) {
  const root = tmp(t), file = join(root, '.x-swarm/board.db');
  await initRepo(root);
  const db = openBoardDb(file);
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'test', 'presets/default-ultra.yaml');
  const selection = { roots: [root] };
  const snapshot = () => {
    const s = readView(selection);
    assert.ok('stage' in s && s.stage && s.circuit_breaker);
    return s;
  };
  return { root, file, db, swarmId, selection, snapshot, ctx: { db, swarmId, callerId: 'coordinator' } };
}

test('missing and linked paths stay empty; never create SQLite side files for a closed WAL board', async t => {
  const { root, file, db, selection } = await setup(t);
  db.close();
  assert.equal(readView(selection).empty, false);
  for (const suffix of ['-wal', '-shm']) assert.ok(!existsSync(file + suffix));
  writeFileSync(file + '-wal', '');
  for (const view of ['version', 'snapshot'] as const) assert.ok(readView(selection, view).empty);
  assert.ok(!existsSync(file + '-shm'));
  const other = tmp(t);
  for (const roots of [[], [join(other, 'missing')], [other]]) assert.equal(readView({ roots }).empty, true);
  assert.deepEqual(readdirSync(other), []);
  mkdirSync(join(other, '.git'));
  symlinkSync(join(root, '.x-swarm'), join(other, '.x-swarm'));
  assert.equal(readView({ roots: [other] }).empty, true);
  const linked = tmp(t);
  mkdirSync(join(linked, '.git'));
  mkdirSync(join(linked, '.x-swarm'));
  symlinkSync(file, join(linked, '.x-swarm/board.db'));
  assert.equal(readView({ roots: [linked] }).empty, true);
  assert.throws(() => switchSwarmMember({ repo_root: linked, driver: 'agy', member_id: 'worker_a' }));
  assert.throws(() => readView({ roots: ['../outside'] }), { code: 'INVALID_ARGUMENT' });
});

test('latest swarm and pinned selection; M2 gate ordering, revocation, worktrees and completion', async t => {
  const { db, ctx, root, selection, snapshot } = await setup(t);
  const current = () => snapshot().stage!.current;
  assert.equal(current(), 'INIT');
  appendEvent(ctx, 'blind_draft', { content: 'A' }, { blind_group: 'g' });
  assert.equal(current(), 'DESIGN_BLIND');
  const vote = (verdict: 'APPROVE' | 'ACCEPT_FIX', stage = 'PRE_AUDIT', callerId = 'coordinator') =>
    castVerdict({ ...ctx, callerId }, { stage, verdict, round: 1, reason: 'review', target_member_id: 'worker_a' });
  vote('APPROVE', 'PRE_AUDIT', 'v1');
  assert.equal(current(), 'PRE_AUDIT');
  vote('APPROVE');
  assert.equal(current(), 'EXECUTION');
  vote('ACCEPT_FIX');
  assert.equal(current(), 'PRE_AUDIT');
  db.exec("UPDATE members SET worktree_path='tree' WHERE member_id='worker_a'");
  assert.equal(snapshot().stage!.open_worktrees, 1);
  assert.equal(current(), 'EXECUTION');
  db.exec('UPDATE members SET worktree_path=NULL');
  vote('APPROVE', 'FINAL_AUDIT');
  vote('APPROVE');
  assert.equal(current(), 'FINAL_AUDIT');
  vote('APPROVE', 'FINAL_AUDIT');
  assert.equal(current(), 'READY_TO_FINISH');
  db.exec("UPDATE swarms SET status='COMPLETED'");
  assert.equal(current(), 'COMPLETED');
  await initSwarm(db, root, 'next');
  db.exec("UPDATE swarms SET updated_at='same'");
  assert.equal(current(), 'INIT');
  const pinned = readView({ ...selection, swarmId: ctx.swarmId });
  assert.ok('stage' in pinned && pinned.stage?.current === 'COMPLETED');
});

test('breaker counts distinct ACCEPT_FIX rounds and blocks switching when halted', async t => {
  const { ctx, snapshot, root } = await setup(t);
  for (const round of [1, 1, 2, 3]) castVerdict(ctx, {
    stage: 'PRE_AUDIT', round, verdict: 'ACCEPT_FIX', target_member_id: 'worker_a', reason: 'fix',
  });
  const breaker = snapshot().circuit_breaker!;
  assert.ok(breaker.halted && breaker.halted_reason);
  assert.deepEqual(breaker.stages[0].rounds, [1, 2, 3]);
  assert.equal(breaker.stages[0].accept_fix_rounds, breaker.limit);
  assert.throws(() => switchSwarmMember({ repo_root: root, member_id: 'worker_a', driver: 'agy' }), SwarmHaltedError);
});

test('blind payload and metadata stay out of pages, grouped drafts and Raw until reveal', async t => {
  const { ctx, selection } = await setup(t);
  const group = 'design-r1', workers = ['worker_a', 'worker_b'];
  const draft = (callerId: string, content: string) => appendEvent({ ...ctx, callerId }, 'blind_draft',
    { content, metadata: { secret: 'hidden' } }, { blind_group: group, stage: 'DESIGN_BLIND' });
  draft(workers[0], '蓝图');
  for (const view of ['messages', 'raw'] as const) {
    const data = readView(selection, view);
    assert.doesNotMatch(JSON.stringify(data), /蓝图|hidden/);
    if ('tables' in data && data.tables) {
      assert.deepEqual(JSON.parse(String(data.tables.board_events[0].payload_json)), { locked: true, content_bytes: 6 });
    } else {
      assert.ok('events' in data && data.events);
      assert.deepEqual(data.events[0].payload, { locked: true, blind_group: group, content_bytes: 6 });
      assert.equal(data.blind_groups[0].drafts[0].content, null);
      assert.deepEqual(data.blind_groups[0].expected_members, workers);
    }
  }
  draft(workers[1], 'B');
  reveal(ctx, group, workers);
  const data = readView(selection, 'messages', new URLSearchParams('limit=1&after_id=1'));
  assert.ok('events' in data && data.truncated && data.blind_groups);
  assert.equal(data.next_after_id, 2);
  const [pair] = data.blind_groups;
  assert.ok(pair.revealed_at && !pair.locked);
  assert.deepEqual(pair.drafts.map(d => d.content), ['蓝图', 'B']);
});

test('plan accepts 65536 bytes, rejects oversized, invalid fields, invalid JSON and links', async t => {
  const { root, snapshot } = await setup(t);
  const path = join(root, '.x-swarm/plan.json');
  const plan = { goal: { title: '目标' }, tasks: { worker_a: 'A' }, threads: [{ id: 'a', title: '设计', tasks: ['worker_a'] }] };
  const raw = JSON.stringify(plan);
  const exact = raw + ' '.repeat(65536 - Buffer.byteLength(raw));
  assert.equal(snapshot().plan.status, 'missing');
  writeFileSync(path, exact);
  assert.deepEqual(snapshot().plan.data, plan);
  writeFileSync(path, exact + ' ');
  assert.equal(snapshot().plan.status, 'too_large');
  for (const text of ['{', JSON.stringify({ ...plan, threads: [] }), JSON.stringify({ ...plan, status: 'working' })]) {
    writeFileSync(path, text);
    assert.equal(snapshot().plan.status, 'invalid');
    assert.equal(snapshot().plan.data, null);
  }
  rmSync(path);
  symlinkSync(join(root, 'base.txt'), path);
  assert.equal(snapshot().plan.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(readView({ roots: [root] }, 'raw')), /base\\n/);
});

test('switch does not initialize an existing file with no board schema', async t => {
  const root = tmp(t), file = join(root, '.x-swarm/board.db');
  await initRepo(root);
  mkdirSync(join(root, '.x-swarm'));
  writeFileSync(file, '');
  assert.throws(() => switchSwarmMember({ repo_root: root, member_id: 'worker_a', driver: 'agy' }), { code: 'UNKNOWN_SWARM' });
  assert.equal(readFileSync(file).length, 0);
});

test('only the latest swarm can read a plan written since its creation, including Raw', async t => {
  const { root, db, swarmId, snapshot, selection } = await setup(t);
  const path = join(root, '.x-swarm/plan.json');
  const plan = (title: string) => JSON.stringify({ goal: { title }, tasks: {}, threads: [{ id: 't', title, tasks: [] }] });
  db.exec("UPDATE swarms SET created_at='2020-01-01T00:00:00Z'");
  writeFileSync(path, plan('A'));
  const old = new Date('2021-01-01T00:00:00Z');
  utimesSync(path, old, old);
  assert.equal(snapshot().plan.data?.goal.title, 'A');
  db.prepare("UPDATE swarms SET status='COMPLETED' WHERE id=?").run(swarmId);
  await initSwarm(db, root, 'Goal B');
  const fresh = snapshot();
  assert.equal(fresh.plan.status, 'missing');
  assert.equal(fresh.swarm!.goal, 'Goal B');
  const raw = readView(selection, 'raw');
  assert.ok('tables' in raw && raw.tables && raw.plan.status === 'missing' && raw.plan.raw === null);
  writeFileSync(path, plan('B'));
  const current = snapshot();
  assert.notEqual(current.version, fresh.version);
  assert.equal(current.plan.data?.goal.title, 'B');
  for (const view of ['snapshot', 'raw'] as const) {
    const pinned = readView({ ...selection, swarmId }, view);
    assert.ok(!pinned.empty && 'plan' in pinned && pinned.plan?.status === 'missing');
    if ('tables' in pinned && pinned.tables) assert.equal(pinned.plan.raw, null);
  }
});

test('switch requires the bound coordinator and leaves the target and events intact on rejection', async t => {
  const { db, root, swarmId } = await setup(t);
  const before = getMember(db, swarmId, 'worker_a');
  const change = () => switchSwarmMember({ repo_root: root, swarm_id: swarmId, member_id: 'worker_a', driver: 'agy' });
  db.exec("UPDATE members SET role='worker' WHERE member_id='coordinator'");
  assert.throws(change, { code: 'FORBIDDEN_ROLE' });
  db.exec("DELETE FROM members WHERE member_id='coordinator'");
  assert.throws(change, { code: 'UNKNOWN_MEMBER' });
  assert.deepEqual(getMember(db, swarmId, 'worker_a'), before);
  assert.equal(db.prepare('SELECT count(*) n FROM board_events').get()?.n, 0);
});

test('switch reuses member schema, transactional busy check, driver/session rules and coordinator notice', async t => {
  const { db, root, swarmId } = await setup(t);
  const input = { repo_root: root, member_id: 'worker_a', driver: 'claude', model: 'opus' };
  const session = () => getMember(db, swarmId, 'worker_a').session_id;
  db.exec("UPDATE members SET session_id='abc'");
  for (const extra of [{ driver: 'invalid' }, { effort: 'invalid' }]) {
    assert.throws(() => switchSwarmMember({ ...input, ...extra }), ZodError);
  }
  assert.equal(switchSwarmMember(input).result.session_cleared, false);
  assert.equal(session(), 'abc');
  assert.equal(switchSwarmMember({ ...input, driver: 'agy' }).result.session_cleared, true);
  assert.equal(session(), null);
  assert.match(switchSwarmMember({ ...input, member_id: 'coordinator' }).result.notice!, /台账/);
  db.exec("UPDATE members SET status='working'");
  assert.throws(() => switchSwarmMember(input), { code: 'MEMBER_BUSY' });
  assert.equal(db.prepare("SELECT count(*) n FROM board_events WHERE event_type='member_switched'").get()?.n, 3);
  db.exec("UPDATE swarms SET repo_root='/other'");
  assert.throws(() => switchSwarmMember(input), { code: 'INVALID_ARGUMENT' });
  for (const view of ['snapshot', 'messages', 'raw', 'version'] as const) {
    assert.ok(readView({ roots: [root], swarmId }, view).empty);
  }
});

// Run the pane's own handlers with an inert DOM. SVG layout is outside these tests.
function pane(request: (url: string, body?: string) => unknown) {
  const controls: Record<string, any>[] = [], elements = new Map();
  function createElement(tag: string) {
    const children: unknown[] = [];
    const node = { tag, children, firstChild: {}, textContent: '', value: '', setAttribute() {},
      append(...items: unknown[]) { children.push(...items); }, replaceChildren(...items: unknown[]) { children.splice(0, children.length, ...items); },
      hasChildNodes: () => children.length > 0 };
    controls.push(node);
    return node;
  }
  const document = { documentElement: { dataset: {} }, createElement, querySelectorAll: () => [], querySelector() {},
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, createElement(id));
      return elements.get(id);
    } };
  class Observer { observe() {} }
  const source = readFileSync('src/sidecar/web/app.js', 'utf8').replace(/^import .*graph\.js';/, '');
  const ui = runInNewContext(`${source}\n({apply, show, applyCatalog, get board() { return board; }})`, {
    document, URLSearchParams, location: { search: '' }, clearTimeout, setTimeout, Option: class {},
    MutationObserver: Observer, ResizeObserver: Observer, matchMedia: () => ({}), requestAnimationFrame() {}, drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
    window: { addEventListener() {}, sidecar: { onWorkspaceChange() {}, getWorkspaceUris: () => new Promise(() => {}) } },
    fetch: (url: string, init: RequestInit) => ({ ok: true, json: () => request(url, init.body as string) }),
  });
  return { ui, controls };
}

test('Members dynamic catalog binds per-driver models, filters efforts per model, and syncs agy variants', async t => {
  const { snapshot } = await setup(t);
  const submitted: Array<Record<string, unknown>> = [];
  const { ui, controls } = pane((_, body) => { submitted.push(JSON.parse(body!)); return {}; });
  ui.applyCatalog({
    drivers: {
      agy: {
        driver: 'agy', installed: true, default_model: 'gemini-4-neon-xhigh', default_model_label: 'Gemini 4 Neon (XHigh)',
        default_effort: 'xhigh', cli_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], refreshing: false,
        source: 'agy models', updated_at: null, error: null,
        models: [
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', efforts: ['low', 'high', 'xhigh'], default_effort: 'high', embedded_effort: 'high', family: 'gemini-4-neon', variants: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high', xhigh: 'gemini-4-neon-xhigh' } },
          { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', efforts: ['low', 'high', 'xhigh'], default_effort: 'xhigh', embedded_effort: 'xhigh', family: 'gemini-4-neon', variants: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high', xhigh: 'gemini-4-neon-xhigh' }, is_default: true },
          { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [], default_effort: null, embedded_effort: null, family: null },
        ],
      },
      claude: {
        driver: 'claude', installed: true, default_model: 'fable', default_model_label: 'fable → gpt-6.3-astra',
        default_effort: 'xhigh', cli_efforts: ['low', 'medium', 'high', 'xhigh', 'max'], refreshing: false,
        source: '~/.claude/settings.json', updated_at: null, error: null,
        models: [
          { id: 'fable', label: 'fable → gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'xhigh', is_default: true },
          { id: 'opus', label: 'opus → gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
        ],
      },
      codex: {
        driver: 'codex', installed: true, default_model: 'gpt-6.3-astra', default_model_label: 'GPT-6.3-Astra',
        default_effort: 'high', cli_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], refreshing: false,
        source: '~/.codex/models_cache.json', updated_at: null, error: null,
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], default_effort: 'low', is_default: true },
          { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium' },
        ],
      },
    },
    generated_at: '2026-12-15T00:00:00Z',
  });
  const state = snapshot();
  ui.apply({ ...state, members: state.members.filter(m => m.member_id === 'worker_a') });
  const driver = controls.find(c => c.ariaLabel === 'driver')!;
  const modelSel = controls.find(c => c.ariaLabel === 'model-select')!;
  const effort = controls.find(c => c.ariaLabel === 'effort')!;
  const form = controls.find(c => c.tag === 'form')!;
  const optValues = (sel: Record<string, any>) => sel.children.map((o: { value: string }) => o.value);

  // Initial worker_a is claude: no 'none', no 'ultra'
  assert.deepEqual(optValues(effort), ['', 'low', 'medium', 'high', 'xhigh', 'max']);

  // Switch to codex: default gpt-6.3-astra exposes ultra and persistent, never 'none'
  driver.value = 'codex'; driver.onchange();
  assert.deepEqual(optValues(effort), ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  effort.value = 'ultra'; effort.onchange();
  await form.onsubmit({ preventDefault() {} });
  assert.equal(submitted.at(-1)!.effort, 'ultra');

  // Switch codex model to gpt-6-luna: ultra & persistent vanish and effort resets to default ''
  modelSel.value = 'gpt-6-luna'; modelSel.onchange();
  assert.deepEqual(optValues(effort), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(effort.value, '');

  // Switch to agy and pick gemini-4-neon-xhigh: effort shows exact family variants and switches model variant
  driver.value = 'agy'; driver.onchange();
  modelSel.value = 'gemini-4-neon-xhigh'; modelSel.onchange();
  assert.deepEqual(optValues(effort), ['low', 'high', 'xhigh']);
  assert.equal(effort.value, 'xhigh');
  effort.value = 'high'; effort.onchange();
  assert.equal(modelSel.value, 'gemini-4-neon-high');
  await form.onsubmit({ preventDefault() {} });
  assert.equal(submitted.at(-1)!.model, 'gemini-4-neon-high');
  assert.equal(submitted.at(-1)!.effort, null);

  // Pick agy orchestrator: effort control disabled with no tiers
  modelSel.value = 'gemini-pro-orchestrator-neon'; modelSel.onchange();
  assert.equal(effort.disabled, true);
  assert.deepEqual(optValues(effort), ['']);
});

test('Sidecar flags codex default low-fallback warning when config_effort is null and clears it on model/effort override', async t => {
  const { snapshot } = await setup(t);
  const { ui, controls } = pane(() => ({}));
  ui.applyCatalog({
    drivers: {
      agy: { driver: 'agy', installed: true, default_model: null, default_model_label: null, default_effort: null, config_effort: null, cli_efforts: ['low', 'high'], refreshing: false, source: 'fallback', updated_at: null, error: null, models: [] },
      claude: { driver: 'claude', installed: true, default_model: null, default_model_label: null, default_effort: null, config_effort: null, cli_efforts: ['low', 'high'], refreshing: false, source: 'fallback', updated_at: null, error: null, models: [] },
      codex: {
        driver: 'codex', installed: true, default_model: 'gpt-6.3-astra', default_model_label: 'GPT-6.3-Astra',
        default_effort: 'low', config_effort: null,
        cli_efforts: ['low', 'medium', 'high', 'xhigh'], refreshing: false,
        source: '~/.codex/models_cache.json + config.toml', updated_at: null, error: null,
        models: [
          { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'low', is_default: true },
          { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
        ],
      },
    },
    generated_at: '2026-12-16T00:00:00Z',
  });
  const state = snapshot();
  const codexWorker = { ...state.members.find(m => m.member_id === 'worker_b')!, effort: null, model: null };
  ui.apply({ ...state, members: [codexWorker] });
  const modelSel = controls.find(c => c.ariaLabel === 'model-select')!;
  const effort = controls.find(c => c.ariaLabel === 'effort')!;

  // Default option warns about low fallback on gpt-6.3-astra when config_effort is null
  assert.equal(effort.children[0].textContent, '默认 (将回退为 low ⚠)');
  assert.match(effort.title, /model_reasoning_effort.*low/);

  // Selecting explicit xhigh clears the warning tooltip
  effort.value = 'xhigh'; effort.onchange();
  assert.equal(effort.title, '');

  // Switching back to default restores warning
  effort.value = ''; effort.onchange();
  assert.match(effort.title, /model_reasoning_effort.*low/);

  // Switching model to gpt-6-luna (default medium) resolves model default cleanly without low warning
  modelSel.value = 'gpt-6-luna'; modelSel.onchange();
  assert.equal(effort.children[0].textContent, '默认 (medium)');
  assert.equal(effort.title, '');
});

test('Members submits null across drivers until the model is edited, then preserves the edit', async t => {
  const { snapshot } = await setup(t);
  const models: unknown[] = [];
  const { ui, controls } = pane((_, body) => { models.push(JSON.parse(body!).model); return {}; });
  const state = snapshot();
  ui.apply({ ...state, members: state.members.filter(m => m.member_id === 'worker_a') });
  const driver = controls.find(c => c.ariaLabel === 'driver')!, model = controls.find(c => c.ariaLabel === 'model')!;
  const form = controls.find(c => c.tag === 'form')!;
  const change = (name: string) => { driver.value = name; driver.onchange(); };
  change('codex');
  assert.equal(model.value, '');
  change('claude');
  assert.equal(model.value, 'opus');
  change('codex');
  await form.onsubmit({ preventDefault() {} });
  model.value = 'new-model';
  model.oninput();
  change('agy');
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(models, [null, 'new-model']);
});

const tick = () => new Promise<void>(done => setImmediate(done));

test('Board finishes delayed pages, coalesces updates, resumes by cursor and rereads locked drafts on reveal', async t => {
  const { ctx, selection, snapshot } = await setup(t);
  const cursors: number[] = [], release = Promise.withResolvers<void>(), appended = Promise.withResolvers<void>();
  const { ui } = pane(async url => {
    const q = new URL(url, 'http://localhost').searchParams;
    cursors.push(Number(q.get('after_id')));
    if (cursors.length === 1) q.set('limit', '1');
    const page = readView(selection, 'messages', q);
    if (cursors.length === 2) await release.promise;
    if (cursors.length === 3) await appended.promise;
    return page;
  });
  appendEvent(ctx, 'blind_draft', { content: 'draft' }, { blind_group: 'g' });
  appendEvent(ctx, 'message', { content: 'second' });
  ui.apply(snapshot());
  ui.show(2);
  assert.deepEqual(cursors, []);
  ui.show(1);
  await tick();
  for (const content of ['third', 'fourth']) {
    appendEvent(ctx, 'message', { content });
    ui.apply(snapshot());
  }
  assert.deepEqual(cursors, [0, 1]);
  release.resolve();
  await tick();
  assert.equal(ui.board.events.length, 2);
  assert.deepEqual(cursors, [0, 1, 2]);
  appended.resolve();
  await tick();
  assert.equal(ui.board.events.length, 4);
  assert.ok(ui.board.events[0].payload.locked);
  ui.show(0);
  reveal(ctx, 'g', ['coordinator']);
  ui.apply(snapshot());
  assert.deepEqual(cursors, [0, 1, 2]);
  ui.show(3);
  await tick();
  assert.deepEqual(cursors, [0, 1, 2, 0]);
  assert.equal(ui.board.events[0].payload.content, 'draft');
  assert.equal(ui.board.blind_groups[0].locked, false);
});

test('Board retries an empty reveal page from zero without another update and ignores stale empty pages', async t => {
  const { ctx, db, root, selection, snapshot } = await setup(t);
  const workers = ['worker_a', 'worker_b'], cursors: number[] = [];
  const empty = { empty: true, reason: 'NO_BOARD' }, stale = Promise.withResolvers<typeof empty>();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui, controls } = pane(url => {
    const q = new URL(url, 'http://localhost').searchParams;
    cursors.push(Number(q.get('after_id')));
    if (cursors.length === 2) return empty; // First read after reveal.
    if (cursors.length === 4) return stale.promise; // Old swarm's pending append.
    return readView({ ...selection, swarmId: q.get('swarm_id')! }, 'messages', q);
  });
  for (const callerId of workers) appendEvent({ ...ctx, callerId }, 'blind_draft', { content: `draft-${callerId}` }, { blind_group: 'g' });
  ui.apply(snapshot());
  ui.show(1);
  await tick();
  assert.ok(ui.board.blind_groups[0].locked);
  reveal(ctx, 'g', workers);
  ui.apply(snapshot());
  await tick();
  assert.deepEqual(cursors, [0, 0]);
  t.mock.timers.tick(500);
  await tick();
  assert.deepEqual(cursors, [0, 0, 0]);
  assert.equal(ui.board.blind_groups[0].locked, false);
  const feed = controls.find(c => c.tag === 'feed')!;
  for (const id of workers) assert.ok(JSON.stringify(feed.children).includes(`draft-${id}`));

  appendEvent(ctx, 'message', { content: 'old' });
  ui.apply(snapshot());
  await tick();
  db.prepare("UPDATE swarms SET status='COMPLETED' WHERE id=?").run(ctx.swarmId);
  const next = await initSwarm(db, root, 'next');
  ui.apply(snapshot());
  await tick();
  const current = ui.board;
  assert.equal(current.swarm_id, next);
  stale.resolve(empty);
  await tick();
  t.mock.timers.tick(2000);
  await tick();
  assert.deepEqual(cursors, [0, 0, 0, 3, 0]);
  assert.equal(ui.board, current);
});

test('Board preserves expanded drafts on plan-only updates and renders new messages', async t => {
  const { ctx, root, selection, snapshot } = await setup(t);
  appendEvent(ctx, 'blind_draft', { content: 'x'.repeat(300) }, { blind_group: 'g' });
  reveal(ctx, 'g', ['coordinator']);
  const { ui, controls } = pane(url => readView(selection, 'messages', new URL(url, 'http://localhost').searchParams));
  ui.apply(snapshot());
  ui.show(1);
  await tick();
  const feed = controls.find(c => c.tag === 'feed')!, article = feed.children[0];
  const toggleBtn = controls.find(c => c.tag === 'button' && c.className === 'msg-more')!;
  assert.equal(toggleBtn.children[0], '展开全文');
  toggleBtn.onclick({});
  assert.equal(toggleBtn.textContent, '收起');
  writeFileSync(join(root, '.x-swarm/plan.json'), JSON.stringify({ goal: { title: 'Updated' }, tasks: {},
    threads: [{ id: 't', title: 'Plan', tasks: ['worker_a'] }] }));
  ui.apply(snapshot());
  await tick();
  assert.equal(controls.find(c => c.tag === 'title')!.textContent, 'Updated');
  assert.equal(feed.children[0], article);
  assert.equal(toggleBtn.textContent, '收起');
  appendEvent(ctx, 'message', { content: 'new message' });
  ui.apply(snapshot());
  await tick();
  assert.match(JSON.stringify(feed.children), /new message/);
  assert.match(JSON.stringify(feed.children[0]), /clamped open/);
});

test('bootstrap connects without workspace push, renders NO_WORKSPACE as standby, and accepts file://localhost URIs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const urls: string[] = [], listeners = new Map<string, (e: { data: string }) => void>();
  let onWs: ((uris: string[]) => void) | undefined;
  const elements = new Map<string, Record<string, any>>();
  function createElement(tag: string) {
    const children: unknown[] = [];
    return { tag, children, textContent: '', className: '', value: '', setAttribute() {},
      append(...items: unknown[]) { children.push(...items); },
      replaceChildren(...items: unknown[]) { children.splice(0, children.length, ...items); },
      hasChildNodes: () => children.length > 0 };
  }
  const document = { documentElement: { dataset: {} }, createElement, querySelectorAll: () => [], querySelector() {},
    getElementById(id: string) { if (!elements.has(id)) elements.set(id, createElement(id)); return elements.get(id)!; } };
  class Observer { observe() {} }
  class FakeEventSource {
    static CLOSED = 2;
    readyState = 1;
    constructor(url: string) { urls.push(url); listeners.clear(); }
    addEventListener(type: string, fn: (e: { data: string }) => void) { listeners.set(type, fn); }
    close() { this.readyState = 2; }
  }
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  const vmApi = runInNewContext(`${source}\n({show})`, {
    document, URL, URLSearchParams, location: { search: '' }, clearTimeout, setTimeout, clearInterval, setInterval,
    Option: class {}, EventSource: FakeEventSource, MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => ({}), requestAnimationFrame() {}, drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
    window: { addEventListener() {}, sidecar: {
      onWorkspaceChange(fn: (uris: string[]) => void) { onWs = fn; },
      getWorkspaceUris: () => new Promise(() => {}),
    } },
    fetch: () => ({ ok: true, json: () => ({}) }),
  });
  assert.deepEqual(urls, []);
  t.mock.timers.tick(400);
  assert.deepEqual(urls, ['/api/swarm/events?']);
  listeners.get('snapshot')!({ data: JSON.stringify(readView({ roots: [] })) });
  assert.equal(elements.get('live')!.className, 'standby');
  assert.equal(elements.get('live')!.textContent, '待选工作区');
  assert.equal(elements.get('empty-title')!.textContent, '等待工作区');
  vmApi.show(2);
  assert.equal(elements.get('empty-title')!.textContent, 'Members · 可选 Agent 候选池');
  assert.equal(elements.get('empty-extra')!.hidden, false);
  assert.equal(elements.get('empty-extra')!.children[0].tag, 'form');
  vmApi.show(0);
  onWs!(['file://localhost/tmp/demo-repo', 'file://remote.invalid/tmp/ignored']);
  assert.equal(urls.at(-1), '/api/swarm/events?workspace=%2Ftmp%2Fdemo-repo');
  listeners.get('snapshot')!({ data: JSON.stringify({ ...readView({ roots: [] }), reason: 'NO_BOARD', repo_root: '/tmp/demo-repo' }) });
  assert.equal(elements.get('live')!.className, 'online');
  assert.equal(elements.get('live')!.textContent, 'Live · SSE');
  assert.equal(elements.get('empty-title')!.textContent, '尚未建库');
});

test('cold-start transient failures retry snapshot, defaults and catalog instead of stalling empty', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const elements = new Map<string, Record<string, any>>();
  function createElement(tag: string) {
    const children: unknown[] = [];
    const classes = new Set<string>();
    return {
      tag, children, textContent: '', className: '', value: '', setAttribute() {},
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        has: (c: string) => classes.has(c),
      },
      append(...items: unknown[]) { children.push(...items); },
      replaceChildren(...items: unknown[]) { children.splice(0, children.length, ...items); },
      hasChildNodes: () => children.length > 0,
    };
  }
  const document = { documentElement: { dataset: {} }, createElement, querySelectorAll: () => [], querySelector() {},
    getElementById(id: string) { if (!elements.has(id)) elements.set(id, createElement(id)); return elements.get(id)!; } };
  class Observer { observe() {} }
  class StalledEventSource {
    static CLOSED = 2;
    readyState = 0;
    addEventListener() {}
    close() { this.readyState = 2; }
  }
  const attempts = { snap: 0, defaults: 0, catalog: 0 };
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  runInNewContext(source, {
    document, URL, URLSearchParams, location: { search: '?repo_root=/tmp/cold-repo' },
    clearTimeout, setTimeout, clearInterval, setInterval,
    Option: class {}, EventSource: StalledEventSource, MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => ({}), requestAnimationFrame() {}, drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.05 0.05 0.05)', getPropertyValue: () => '#070708' }),
    window: { addEventListener() {} },
    fetch: async (url: string) => {
      if (url.startsWith('/api/swarm/defaults')) {
        if (++attempts.defaults === 1) throw new Error('gateway booting');
        return { ok: true, json: async () => ({ source: 'file', defaults: {
          coordinator: { driver: 'agy', model: null, effort: null },
          worker_pool: [{ driver: 'claude', model: null, effort: null }],
          verifier: { driver: 'codex', model: null, effort: null },
        } }) };
      }
      if (url.startsWith('/api/swarm/catalog')) {
        if (++attempts.catalog === 1) throw new Error('gateway booting');
        return { ok: true, json: async () => ({ drivers: {
          agy: { driver: 'agy', installed: true, default_model: null, default_model_label: null, default_effort: null, cli_efforts: ['high'], models: [], source: 'test', refreshing: false, updated_at: null, error: null },
          claude: { driver: 'claude', installed: true, default_model: null, default_model_label: null, default_effort: null, cli_efforts: ['high'], models: [], source: 'test', refreshing: false, updated_at: null, error: null },
          codex: { driver: 'codex', installed: true, default_model: null, default_model_label: null, default_effort: null, cli_efforts: ['high'], models: [], source: 'test', refreshing: false, updated_at: null, error: null },
        } }) };
      }
      if (++attempts.snap === 1) throw new Error('gateway booting');
      return { ok: true, json: async () => ({ ...readView({ roots: [] }), reason: 'NO_BOARD', repo_root: '/tmp/cold-repo' }) };
    },
  });
  await tick();
  assert.deepEqual(attempts, { snap: 1, defaults: 1, catalog: 1 });
  assert.equal(elements.get('loading'), undefined);
  t.mock.timers.tick(650);
  await tick();
  assert.deepEqual(attempts, { snap: 2, defaults: 2, catalog: 2 });
  assert.equal(elements.get('empty-title')!.textContent, '尚未建库');
  assert.equal(elements.get('loading')!.classList.has('hidden'), true);
});

test('mobile/subpath proxy resolves API & SSE under /gateway/sidecar-ui/... and uses fallback=recent when standalone', async () => {
  const fetched: string[] = [];
  const sseUrls: string[] = [];
  const elements = new Map<string, Record<string, any>>();
  function createElement(tag: string) {
    const children: unknown[] = [];
    const classes = new Set<string>();
    return {
      tag, children, textContent: '', className: '', value: '', setAttribute() {},
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        has: (c: string) => classes.has(c),
      },
      append(...items: unknown[]) { children.push(...items); },
      replaceChildren(...items: unknown[]) { children.splice(0, children.length, ...items); },
      querySelectorAll() { return []; }, querySelector() { return null; },
    };
  }
  const document = { documentElement: { dataset: {} }, createElement, querySelectorAll: () => [], querySelector() {},
    getElementById(id: string) { if (!elements.has(id)) elements.set(id, createElement(id)); return elements.get(id)!; } };
  class Observer { observe() {} }
  class ProxyEventSource {
    static CLOSED = 2;
    readyState = 1;
    constructor(url: string) { sseUrls.push(url); }
    addEventListener() {}
    close() { this.readyState = 2; }
  }
  const win: Record<string, unknown> = { addEventListener() {} };
  win.parent = win; // standalone top-level window (like mobile SafariWebViewSheet)
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  runInNewContext(source, {
    document, URL, URLSearchParams,
    location: { pathname: '/gateway/sidecar-ui/x-swarm/xswarm_panel/', search: '' },
    clearTimeout, setTimeout, clearInterval, setInterval,
    Option: class {}, EventSource: ProxyEventSource, MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => ({}), requestAnimationFrame() {}, drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
    window: win,
    fetch: async (url: string) => {
      fetched.push(url);
      return { ok: true, json: async () => readView({ roots: [] }) };
    },
  });
  await tick();
  assert.equal(sseUrls[0], '/gateway/sidecar-ui/x-swarm/xswarm_panel/api/swarm/events?fallback=recent');
  assert.ok(fetched.includes('/gateway/sidecar-ui/x-swarm/xswarm_panel/api/swarm?fallback=recent'));
});

test('candidate pool editor supports adding profiles, toggling roles, binding coordinator and saving agent_pool payload', async () => {
  const posted: Array<{ url: string; body: any }> = [];
  const elements = new Map<string, Record<string, any>>();
  function createElement(tag: string) {
    const children: any[] = [];
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const node: any = {
      tag, tagName: tag.toUpperCase(), children, textContent: '', className: '', value: '', checked: false,
      disabled: false, hidden: false, type: '', ariaLabel: '', title: '', dataset: {}, style: { setProperty() {} },
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        contains: (c: string) => classes.has(c),
      },
      append(...items: any[]) { children.push(...items); },
      replaceChildren(...items: any[]) { children.splice(0, children.length, ...items); },
      querySelectorAll() { return []; }, querySelector() { return null; },
    };
    return node;
  }
  function findNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
    if (!root || typeof root !== 'object') return out;
    if (pred(root)) out.push(root);
    for (const c of root.children ?? []) findNodes(c, pred, out);
    return out;
  }
  const document = { documentElement: { dataset: {} }, createElement, querySelectorAll: () => [], querySelector() {},
    getElementById(id: string) { if (!elements.has(id)) elements.set(id, createElement(id)); return elements.get(id)!; } };
  class Observer { observe() {} }
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  const vmApi = runInNewContext(`${source}\n({show})`, {
    document, URL, URLSearchParams, location: { pathname: '/', search: '' },
    clearTimeout, setTimeout, clearInterval, setInterval,
    Option: class { value = ''; textContent = ''; constructor(t = '', v = '') { this.textContent = t; this.value = v; } },
    MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => ({}), requestAnimationFrame() {}, drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
    window: { addEventListener() {}, sidecar: { onWorkspaceChange() {}, getWorkspaceUris: () => new Promise(() => {}) } },
    fetch: async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posted.push({ url, body });
        return { ok: true, json: async () => ({ source: 'file', defaults: body }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  function textOf(node: any): string {
    if (typeof node === 'string') return node;
    if (!node || typeof node !== 'object') return '';
    return [node.textContent || '', ...(node.children ?? []).map(textOf)].join('');
  }
  vmApi.show(2);
  const form = elements.get('empty-extra')!.children[0];
  assert.equal(form.tag, 'form');
  // Add a 4th candidate profile, toggle Verifier role, set id & specialty, bind coordinator, and save
  const addBtn = findNodes(form, n => n.tag === 'button' && textOf(n).trim() === '+ 添加候选 Agent')[0];
  assert.ok(addBtn);
  addBtn.onclick();
  const idInput = findNodes(form, n => n.ariaLabel === 'pool-3-id')[0];
  idInput.value = 'gemini-fe';
  idInput.oninput();
  const specInput = findNodes(form, n => n.ariaLabel === 'pool-3-specialty')[0];
  specInput.value = '前端 UI / 交互';
  specInput.oninput();
  const cards = findNodes(form, n => typeof n.className === 'string' && n.className.split(' ').includes('pool-card'));
  assert.equal(cards.length, 4);
  const coordRoleBtn = findNodes(cards[3], n => n.tag === 'button' && textOf(n).trim() === 'Coordinator 主控')[0];
  coordRoleBtn.onclick();
  const coordSelect = findNodes(form, n => n.ariaLabel === 'coord-profile-select')[0];
  coordSelect.value = 'gemini-fe';
  coordSelect.onchange();
  await form.onsubmit({ preventDefault() {} });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, '/api/swarm/defaults');
  assert.equal(posted[0].body.coordinator_profile_id, 'gemini-fe');
  assert.equal(posted[0].body.agent_pool.length, 4);
  assert.equal(posted[0].body.agent_pool[3].id, 'gemini-fe');
  assert.equal(posted[0].body.agent_pool[3].specialty, '前端 UI / 交互');
  assert.deepEqual(posted[0].body.agent_pool[3].roles, ['worker', 'coordinator']);
});

test('snapshot reads legacy board.db without config_json (read-only) and exposes per-stage limits and remaining_rounds', async t => {
  // 1. Legacy read-only board.db without config_json column (never migrated by openBoardDb)
  const legacyRoot = tmp(t);
  await initRepo(legacyRoot);
  const legacyDir = join(legacyRoot, '.x-swarm');
  mkdirSync(legacyDir, { recursive: true });
  const legacyFile = join(legacyDir, 'board.db');
  const legacyDb = new DatabaseSync(legacyFile);
  legacyDb.exec(`
    CREATE TABLE swarms (
      id TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      halted_reason TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
    );
    CREATE TABLE members (
      swarm_id TEXT NOT NULL, member_id TEXT NOT NULL, role TEXT NOT NULL, driver TEXT NOT NULL,
      model TEXT, effort TEXT, mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting',
      session_id TEXT, worktree_path TEXT, branch_name TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      PRIMARY KEY (swarm_id, member_id)
    );
    CREATE TABLE board_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      target_id TEXT, event_type TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'default',
      round INTEGER NOT NULL DEFAULT 1, blind_group TEXT, blind_locked INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
    );
    CREATE TABLE audit_verdicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, swarm_id TEXT NOT NULL, stage TEXT NOT NULL,
      round INTEGER NOT NULL, reviewer_id TEXT NOT NULL, target_member_id TEXT NOT NULL,
      verdict TEXT NOT NULL, reason TEXT NOT NULL, finding_ref TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
    );
    INSERT INTO swarms (id, goal, preset_name, repo_root, base_commit)
    VALUES ('leg-1', 'legacy goal', 'dynamic', '${legacyRoot.replaceAll("'", "''")}', 'base');
    INSERT INTO members (swarm_id, member_id, role, driver, mode)
    VALUES ('leg-1', 'coordinator', 'coordinator', 'agy', 'readonly');
  `);
  legacyDb.close();

  const legacySnap = readView({ roots: [legacyRoot] });
  assert.equal(legacySnap.empty, false);
  assert.ok('circuit_breaker' in legacySnap && legacySnap.circuit_breaker);
  assert.equal(legacySnap.circuit_breaker.limit, 3);
  assert.deepEqual(
    legacySnap.circuit_breaker.stages.map(s => ({ stage: s.stage, limit: s.limit, remaining_rounds: s.remaining_rounds })),
    [
      { stage: 'PRE_AUDIT', limit: 3, remaining_rounds: 3 },
      { stage: 'FINAL_AUDIT', limit: 3, remaining_rounds: 3 },
    ],
  );
  // Read-only immutable open must not create WAL side files
  assert.deepEqual(readdirSync(legacyDir), ['board.db']);

  // 2. Custom per-stage limits (PRE_AUDIT=5, FINAL_AUDIT=3) + equal custom limits (both 5)
  const root = tmp(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  createSwarm(db, {
    id: 'sw-custom', goal: 'custom breaker', preset_name: 'dynamic', repo_root: root, base_commit: 'base',
    config: { pre_audit_max_rounds: 5 },
  });
  db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, mode)
    VALUES ('sw-custom', 'coordinator', 'coordinator', 'agy', 'readonly'),
           ('sw-custom', 'worker_a', 'worker', 'claude', 'write')`).run();
  const ctx = { db, swarmId: 'sw-custom', callerId: 'coordinator' };
  castVerdict(ctx, { stage: 'PRE_AUDIT', round: 1, target_member_id: 'worker_a', verdict: 'ACCEPT_FIX', reason: 'r1' });
  castVerdict(ctx, { stage: 'PRE_AUDIT', round: 2, target_member_id: 'worker_a', verdict: 'ACCEPT_FIX', reason: 'r2' });
  castVerdict(ctx, { stage: 'FINAL_AUDIT', round: 1, target_member_id: 'worker_a', verdict: 'ACCEPT_FIX', reason: 'f1' });

  const customSnap = readView({ roots: [root], swarmId: 'sw-custom' });
  assert.equal(customSnap.empty, false);
  assert.ok('circuit_breaker' in customSnap && customSnap.circuit_breaker);
  assert.equal(customSnap.circuit_breaker.limit, 3);
  assert.deepEqual(
    customSnap.circuit_breaker.stages.map(s => ({
      stage: s.stage, accept_fix_rounds: s.accept_fix_rounds, limit: s.limit, remaining_rounds: s.remaining_rounds,
    })),
    [
      { stage: 'PRE_AUDIT', accept_fix_rounds: 2, limit: 5, remaining_rounds: 3 },
      { stage: 'FINAL_AUDIT', accept_fix_rounds: 1, limit: 3, remaining_rounds: 2 },
    ],
  );

  // Sidecar Overview UI renders per-stage limits (2/5 and 1/3) dynamically instead of hardcoded 3
  const { ui, controls } = pane(() => ({}));
  ui.apply(customSnap);
  const collect = (node: any): string => {
    if (typeof node === 'string') return node;
    if (!node || typeof node !== 'object') return '';
    return [node.textContent || '', ...(node.children ?? []).map(collect)].join(' ');
  };
  const overview = controls.find(c => c.tag === 'overview')!;
  const ovText = collect(overview);
  assert.match(ovText, /预审 2\/5/);
  assert.match(ovText, /终审 1\/3/);
  assert.match(ovText, /ACCEPT_FIX 2\/5/);
  assert.match(ovText, /ACCEPT_FIX 1\/3/);
  assert.match(ovText, /PRE_AUDIT 5 轮/);
  assert.match(ovText, /FINAL_AUDIT 3 轮/);

  // Halted fallback text uses stage limit (5) when halted_reason is null
  ui.apply({
    ...customSnap,
    version: `${customSnap.version}:halted`,
    swarm: { ...customSnap.swarm, status: 'HALTED', halted_reason: null },
    circuit_breaker: {
      ...customSnap.circuit_breaker,
      halted: true,
      halted_reason: null,
      stages: [
        { ...customSnap.circuit_breaker.stages[0], accept_fix_rounds: 5, remaining_rounds: 0 },
        customSnap.circuit_breaker.stages[1],
      ],
    },
  });
  const haltedText = collect(overview);
  assert.match(haltedText, /5 个不同轮次 ACCEPT_FIX/);

  // When PRE_AUDIT and FINAL_AUDIT share the same custom limit (5), circuit_breaker.limit reflects 5
  createSwarm(db, {
    id: 'sw-both5', goal: 'both 5', preset_name: 'dynamic', repo_root: root, base_commit: 'base',
    config: { pre_audit_max_rounds: 5, final_audit_max_rounds: 5 },
  });
  db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, mode)
    VALUES ('sw-both5', 'coordinator', 'coordinator', 'agy', 'readonly')`).run();
  const both5Snap = readView({ roots: [root], swarmId: 'sw-both5' });
  assert.ok('circuit_breaker' in both5Snap && both5Snap.circuit_breaker);
  assert.equal(both5Snap.circuit_breaker.limit, 5);
  assert.deepEqual(both5Snap.circuit_breaker.stages.map(s => s.limit), [5, 5]);
});

test('plan.json task_meta detects owned_paths overlaps, blocked_by cycles, and surfaces attention items', async t => {
  const { root, db, swarmId } = await setup(t);
  writeFileSync(join(root, '.x-swarm/plan.json'), JSON.stringify({
    goal: { title: 'DAG' },
    tasks: { worker_a: 'A', worker_b: 'B' },
    threads: [{ id: 't1', title: 'Main', tasks: ['worker_a', 'worker_b'] }],
    task_meta: {
      worker_a: { owned_paths: ['src/core'], blocked_by: ['worker_b'], artifact_paths: ['docs/a.md'] },
      worker_b: { owned_paths: ['src/core/sub'], blocked_by: ['worker_a'] },
    },
  }));
  const snap = readView({ roots: [root], swarmId });
  assert.ok('plan' in snap && snap.plan && 'scope_conflicts' in snap.plan);
  assert.equal(snap.plan.scope_conflicts.length, 1);
  assert.ok(snap.plan.dag_warnings.length >= 1);
  assert.ok('attention' in snap && snap.attention.some(a => a.id.startsWith('scope_conflict:')));
  assert.ok(snap.attention.some(a => a.id.startsWith('dag_warn:')));
  db.prepare(`UPDATE swarms SET status = 'ACTIVE' WHERE id = ?`).run(swarmId);
});
