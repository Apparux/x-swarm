import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ZodError } from 'zod';
import { initRepo } from '../scripts/smoke-test.ts';
import { appendEvent, castVerdict, getMember, openBoardDb, reveal, SwarmHaltedError } from '../src/db/board.ts';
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
