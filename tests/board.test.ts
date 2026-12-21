import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { assertClean, git, initRepo } from './helpers.ts';
import { getDriver } from '../src/drivers/index.ts';
import { DriverError, type AgentRunRequest } from '../src/drivers/types.ts';
import {
  BLIND_REVEAL_MD_THRESHOLD_BYTES, castVerdict, createSwarm, DEFAULT_BREAKER_LIMIT, getBreakerLimitForStage,
  getMember, getSwarm, getSwarmBreakerLimits, MAX_BREAKER_LIMIT, openBoardDb, reveal, serializeSwarmConfig,
} from '../src/db/board.ts';
import { callTool } from '../src/mcp/tools.ts';
import { loadPreset } from '../src/orchestrator/preset.ts';
import {
  cleanupSwarmWorktrees, dispatchBlindRound, dispatchMember, initSwarm, resumeWithUserFeedback, SwarmHaltedError,
} from '../src/orchestrator/runner.ts';

const a = 'worker-a', b = 'worker-b', leader = 'coordinator';
async function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-board-'));
  const path = join(root, '.x-swarm/board.db');
  const db = openBoardDb(path);
  t.after(async () => {
    db.close();
    try { await assertClean(root); } finally { rmSync(root, { recursive: true }); }
  });
  await initRepo(root);
  const swarmId = await initSwarm(db, root, 'test');
  const call = (callerId: string, name: string, args: object = {}) => callTool({ db, swarmId, callerId }, name, args);
  const read = async (id: string, args = {}) => {
    const result = await call(id, 'board_read', args);
    assert.ok('events' in result);
    return result.events;
  };
  return { db, path, root, swarmId, call, read };
}

test('reopen WAL, constraints, preset and bound caller identity', async t => {
  const { path, root, call, read } = await setup(t);
  const other = openBoardDb(path);
  try {
    for (const [key, expected] of Object.entries({ journal_mode: 'wal', busy_timeout: 5000, foreign_keys: 1, synchronous: 1 })) {
      assert.equal(Object.values(other.prepare(`PRAGMA ${key}`).get()!)[0], expected);
    }
    assert.equal(other.prepare('SELECT count(*) n FROM members').get()!.n, 4);
  } finally { other.close(); }
  const preset = loadPreset();
  for (const members of [preset.members.slice(1), [...preset.members, preset.members[0]],
    [...preset.members, { ...preset.members[0], member_id: '../a' }],
    [preset.members[0], { ...preset.members[3], mode: 'write' }]]) {
    const file = join(root, '.x-swarm/invalid.yaml');
    writeFileSync(file, JSON.stringify({ ...preset, members }));
    assert.throws(() => loadPreset(file));
  }
  await assert.rejects(call('ghost', 'board_read'), { code: 'UNKNOWN_MEMBER' });
  await call(a, 'board_post', { content: 'one', caller_id: leader, sender_id: leader, metadata: { n: 1 } });
  await call(b, 'board_post', { content: 'two', stage: 'second' });
  const [first] = await read(a, { limit: 1 });
  assert.equal(first.sender_id, a);
  assert.deepEqual(JSON.parse(String(first.payload_json)), { content: 'one', metadata: { n: 1 } });
  assert.equal((await read(a, { after_id: first.id, stage: 'second' }))[0].sender_id, b);
  await assert.rejects(call(a, 'board_read', { limit: 201 }));
});

test('blind drafts stay hidden in SQL through duplicate, incomplete and unauthorized reveals', async t => {
  const { db, call, read } = await setup(t);
  const submit = (id: string) => call(id, 'blind_submit', { blind_group: 'g', content: id });
  const reveal = { blind_group: 'g', expected_members: [a, b] };
  await submit(a);
  await assert.rejects(submit(a), { code: 'BLIND_DUPLICATE' });
  db.setAuthorizer((action, table, column) =>
    action === constants.SQLITE_READ && table === 'board_events' && column === 'payload_json'
      ? constants.SQLITE_DENY : constants.SQLITE_OK);
  try {
    await assert.rejects(call(leader, 'blind_reveal', reveal), {
      code: 'BLIND_INCOMPLETE', details: { blind_group: 'g', missing_members: [b] },
    });
  } finally { db.setAuthorizer(null); }
  assert.equal(db.prepare('SELECT blind_locked FROM board_events').get()!.blind_locked, 1);
  await submit(b);
  await assert.rejects(call(leader, 'blind_reveal', { ...reveal, expected_members: [a, a] }));
  await assert.rejects(call(a, 'blind_reveal', reveal), { code: 'FORBIDDEN_ROLE' });
  for (const id of [a, b]) assert.deepEqual((await read(id)).map(e => e.sender_id), [id]);
  assert.deepEqual(await read(leader), []);
  await call(leader, 'blind_reveal', reveal);
  assert.deepEqual((await read(leader)).map(e => [e.event_type, e.blind_locked]),
    [['blind_draft', 0], ['blind_draft', 0], ['blind_revealed', 0]]);
});

test('verdict guard, transaction rollback, distinct rounds per stage and zero-dispatch halt', async t => {
  const { db, swarmId, call, read } = await setup(t);
  const input = { stage: 'review', round: 1, target_member_id: a, verdict: 'ACCEPT_FIX', reason: ' fix ' };
  const vote = (overrides: object) => call('verifier', 'cast_verdict', { ...input, ...overrides });
  await assert.rejects(vote({ reason: ' \t' }));
  assert.throws(() => db.prepare(`INSERT INTO audit_verdicts (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason)
    VALUES (?, 'review', 1, 'verifier', ?, 'APPROVE', '  ')`).run(swarmId, a), /CHECK/);
  await assert.rejects(call(b, 'cast_verdict', input), { code: 'FORBIDDEN_ROLE' });
  for (const round of [1, 2, 3]) await vote({ verdict: 'REJECT_OVERENGINEERING', round });
  await vote({ verdict: 'APPROVE' });
  await vote({ stage: 'other', round: 3 });
  for (const round of [1, 1, 2]) {
    const result = await vote({ round });
    assert.ok('unconverged_rounds' in result);
    assert.equal(result.unconverged_rounds, round);
    assert.equal(result.swarm_status, 'ACTIVE');
  }
  db.exec(`CREATE TEMP TRIGGER simulate_failure BEFORE INSERT ON board_events WHEN NEW.event_type='swarm_halted'
    BEGIN SELECT RAISE(ABORT, 'event rejected'); END`);
  await assert.rejects(vote({ round: 3 }), /event rejected/);
  assert.equal(getSwarm(db, swarmId).status, 'ACTIVE');
  assert.equal(db.prepare('SELECT count(*) n FROM audit_verdicts').get()!.n, 8);
  db.exec('DROP TRIGGER simulate_failure');
  await vote({ round: 3 });
  assert.equal(getSwarm(db, swarmId).status, 'HALTED');
  assert.equal((await read(a, { event_type: 'swarm_halted' })).length, 1);
  for (const name of ['board_post', 'blind_submit', 'blind_reveal', 'cast_verdict', 'switch_member']) {
    await assert.rejects(call(leader, name), { code: 'SWARM_HALTED' });
  }
  await assert.rejects(dispatchMember(db, swarmId, a, 'no'), SwarmHaltedError);
  await assert.rejects(dispatchBlindRound(db, swarmId, 'g', {}), SwarmHaltedError);
  await assert.rejects(resumeWithUserFeedback(db, swarmId, [a], '', 'no'), SwarmHaltedError);
  assert.deepEqual(await read(a, { event_type: 'user_feedback' }), []);
});

test('keepWorktree cleans an unbound checkout and allows the same member to rebuild immediately', async t => {
  const { db, root, swarmId } = await setup(t);
  const path = join(root, '.x-swarm/wt', swarmId, a);
  const driver = getDriver('claude');
  const run = t.mock.method(driver, 'run', async () => ({
    driver: driver.name, sessionId: 'ok', text: '', rawStdout: '', rawStderr: '', exitCode: 0, durationMs: 1,
  }));
  db.exec(`CREATE TEMP TRIGGER reject_binding BEFORE UPDATE OF worktree_path ON members
    WHEN NEW.worktree_path IS NOT NULL BEGIN SELECT RAISE(ABORT, 'binding rejected'); END`);
  await assert.rejects(dispatchMember(db, swarmId, a, 'bind-fail', { keepWorktree: true }),
    { message: 'binding rejected' });
  assert.equal(run.mock.callCount(), 0);
  assert.ok(!existsSync(path));
  await assertClean(root);
  const member = getMember(db, swarmId, a);
  assert.equal(member.worktree_path, null);
  assert.equal(member.status, 'error');

  db.exec('DROP TRIGGER reject_binding');
  try {
    await dispatchMember(db, swarmId, a, 'rebuild', { keepWorktree: true });
    assert.equal(run.mock.callCount(), 1);
    assert.equal(getMember(db, swarmId, a).worktree_path, path);
    assert.ok(existsSync(path));
  } finally { await cleanupSwarmWorktrees(db, swarmId); }
  assert.ok(!existsSync(path));
  assert.equal(getMember(db, swarmId, a).worktree_path, null);
});

test('worktree cleanup failure marks error and preserves the original dispatch failure first', async t => {
  const { db, root, swarmId } = await setup(t);
  const failure = new Error('agent failed');
  const driver = getDriver('claude');
  t.mock.method(driver, 'run', async ({ targetDir, prompt }: AgentRunRequest) => {
    // One --force cannot remove a locked Git worktree. No Git or SQLite calls are mocked.
    await git(root, 'worktree', 'lock', targetDir);
    if (prompt === 'fail') throw failure;
    return { driver: driver.name, sessionId: 'ok', text: '', rawStdout: '', rawStderr: '', exitCode: 0, durationMs: 1 };
  });
  for (const prompt of ['success', 'fail']) {
    try {
      await assert.rejects(dispatchMember(db, swarmId, a, prompt), error => {
        if (prompt === 'fail') {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.errors[0], failure);
          error = error.errors[1];
        }
        assert.ok(error instanceof DriverError && error.driver === 'git');
        assert.match(error.message, /"worktree","remove"/);
        return true;
      });
      const member = getMember(db, swarmId, a);
      assert.equal(member.status, 'error');
      assert.equal(member.session_id, 'ok');
    } finally {
      const path = getMember(db, swarmId, a).worktree_path;
      if (path) await git(root, 'worktree', 'unlock', path);
      await cleanupSwarmWorktrees(db, swarmId);
    }
  }
});

test('dispatch preserves the driver error before a rejected final status update', async t => {
  const { db, swarmId } = await setup(t);
  const failure = new Error('driver failed');
  t.mock.method(getDriver('claude'), 'run', async () => { throw failure; });
  db.exec(`CREATE TEMP TRIGGER reject_final_status BEFORE UPDATE OF status ON members
    WHEN NEW.status = 'error' BEGIN SELECT RAISE(ABORT, 'status write rejected'); END`);
  await assert.rejects(dispatchMember(db, swarmId, a, 'fail', { readonly: true }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], failure);
    assert.match(error.errors[1].message, /status write rejected/);
    return true;
  });
});

test('busy guard, same-driver session preservation and no fallback on cold resume', async t => {
  const { db, swarmId, call, read } = await setup(t);
  db.prepare("UPDATE members SET session_id = 'old', status = 'working' WHERE member_id = ?").run(a);
  const change = { member_id: a, driver: 'claude', model: 'm', effort: 'high' };
  await assert.rejects(call(leader, 'switch_member', change), { code: 'MEMBER_BUSY' });
  await assert.rejects(dispatchMember(db, swarmId, a, 'no'), { code: 'MEMBER_BUSY' });
  db.prepare("UPDATE members SET status = 'waiting' WHERE member_id = ?").run(a);
  await assert.rejects(call(b, 'switch_member', change), { code: 'FORBIDDEN_ROLE' });
  await call(leader, 'switch_member', change);
  assert.equal(getMember(db, swarmId, a).session_id, 'old');
  const result = await call(leader, 'switch_member', { member_id: a, driver: 'agy' });
  assert.ok('session_cleared' in result && result.session_cleared);
  assert.equal(getMember(db, swarmId, a).session_id, null);
  assert.equal((await read(b, { event_type: 'member_switched' })).length, 2);
  const raw = '  - 原话\n\n不变  ';
  await assert.rejects(resumeWithUserFeedback(db, swarmId, [a], 'summary', raw), { code: 'NO_SESSION' });
  assert.deepEqual(await read(a, { event_type: 'user_feedback' }), []);
  db.prepare("UPDATE members SET session_id = 'resumed-sess' WHERE swarm_id = ? AND member_id = ?").run(swarmId, a);
  t.mock.method(getDriver('agy'), 'run', async (req: AgentRunRequest) => {
    assert.ok(req.prompt.includes(raw));
    return { driver: 'agy' as const, sessionId: 'resumed-sess', text: 'ok', rawStdout: '', rawStderr: '', exitCode: 0, durationMs: 1 };
  });
  await resumeWithUserFeedback(db, swarmId, [a], 'summary', raw);
  const [feedback] = await read(a, { event_type: 'user_feedback' });
  assert.equal(JSON.parse(String(feedback.payload_json)).user_verbatim, raw);
});

test('castVerdict exposes breaker_limit and remaining_rounds; DEFER/REJECT and same-round fixes do not burn rounds', async t => {
  const { db, swarmId } = await setup(t);
  const ctx = { db, swarmId, callerId: 'coordinator' };
  const base = { stage: 'PRE_AUDIT', target_member_id: a, reason: 'review finding' };

  const deferred = castVerdict(ctx, { ...base, round: 1, verdict: 'DEFER' });
  assert.equal(deferred.unconverged_rounds, 0);
  assert.equal(deferred.breaker_limit, DEFAULT_BREAKER_LIMIT);
  assert.equal(deferred.remaining_rounds, 3);
  assert.equal(deferred.halted, false);

  const rejected = castVerdict(ctx, { ...base, round: 2, verdict: 'REJECT_OVERENGINEERING' });
  assert.equal(rejected.unconverged_rounds, 0);
  assert.equal(rejected.breaker_limit, 3);
  assert.equal(rejected.remaining_rounds, 3);
  assert.equal(rejected.halted, false);

  const r1a = castVerdict(ctx, { ...base, round: 1, verdict: 'ACCEPT_FIX' });
  assert.equal(r1a.unconverged_rounds, 1);
  assert.equal(r1a.breaker_limit, 3);
  assert.equal(r1a.remaining_rounds, 2);
  assert.equal(r1a.halted, false);

  // Same-round multiple ACCEPT_FIX counts as 1 distinct round
  const r1b = castVerdict(ctx, { ...base, round: 1, verdict: 'ACCEPT_FIX' });
  assert.equal(r1b.unconverged_rounds, 1);
  assert.equal(r1b.breaker_limit, 3);
  assert.equal(r1b.remaining_rounds, 2);
  assert.equal(r1b.halted, false);

  const r2 = castVerdict(ctx, { ...base, round: 2, verdict: 'ACCEPT_FIX' });
  assert.equal(r2.unconverged_rounds, 2);
  assert.equal(r2.breaker_limit, 3);
  assert.equal(r2.remaining_rounds, 1);
  assert.equal(r2.halted, false);

  const r3 = castVerdict(ctx, { ...base, round: 3, verdict: 'ACCEPT_FIX' });
  assert.equal(r3.unconverged_rounds, 3);
  assert.equal(r3.breaker_limit, 3);
  assert.equal(r3.remaining_rounds, 0);
  assert.equal(r3.halted, true);
  assert.equal(r3.swarm_status, 'HALTED');
  assert.equal(r3.halted_reason, 'Stage PRE_AUDIT: 3 unconverged rounds');
});

test('configurable per-stage breaker limits, validation, malformed fallback, and legacy DB migration', async t => {
  assert.equal(DEFAULT_BREAKER_LIMIT, 3);
  assert.equal(MAX_BREAKER_LIMIT, 10);

  const root = realpathSync(mkdtempSync('/tmp/x-swarm-breaker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, '.x-swarm/board.db');

  // 1. Seed a legacy board.db lacking config_json on swarms, then migrate idempotently via openBoardDb
  const legacyRaw = new DatabaseSync(join(root, 'legacy.db'));
  legacyRaw.exec(`
    CREATE TABLE swarms (
      id TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'HALTED', 'FAILED')),
      halted_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT INTO swarms (id, goal, preset_name, repo_root, base_commit)
    VALUES ('legacy-1', 'old swarm', 'dynamic', '/repo', 'abc123');
  `);
  legacyRaw.close();

  const migrated = openBoardDb(join(root, 'legacy.db'));
  try {
    const cols = migrated.prepare('PRAGMA table_info(swarms)').all() as Array<{ name: string }>;
    assert.ok(cols.some(c => c.name === 'config_json'));
    const legacyRow = getSwarm(migrated, 'legacy-1');
    assert.equal(legacyRow.config_json, null);
    assert.equal(getBreakerLimitForStage(migrated, 'legacy-1', 'PRE_AUDIT'), 3);
    assert.equal(getBreakerLimitForStage(migrated, 'legacy-1', 'FINAL_AUDIT'), 3);
  } finally {
    migrated.close();
  }
  // Reopening migrated DB is idempotent
  const migratedAgain = openBoardDb(join(root, 'legacy.db'));
  migratedAgain.close();

  // 2. Config validation & serialization
  assert.equal(serializeSwarmConfig(undefined), null);
  assert.equal(serializeSwarmConfig(null), null);
  assert.equal(serializeSwarmConfig({}), null);
  assert.equal(serializeSwarmConfig({ pre_audit_max_rounds: 5 }), JSON.stringify({ pre_audit_max_rounds: 5 }));
  assert.equal(
    serializeSwarmConfig({ pre_audit_max_rounds: 1, final_audit_max_rounds: 10 }),
    JSON.stringify({ pre_audit_max_rounds: 1, final_audit_max_rounds: 10 }),
  );
  for (const bad of [0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number, null as unknown as number]) {
    assert.throws(() => serializeSwarmConfig({ pre_audit_max_rounds: bad }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => serializeSwarmConfig({ final_audit_max_rounds: bad }), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => serializeSwarmConfig([] as unknown as Record<string, never>), { code: 'INVALID_ARGUMENT' });

  // Malformed / out-of-range config_json gracefully falls back to DEFAULT_BREAKER_LIMIT
  for (const raw of [null, undefined, '', '{broken', '[]', '"str"', JSON.stringify({ pre_audit_max_rounds: 0, final_audit_max_rounds: 99 })]) {
    assert.deepEqual(getSwarmBreakerLimits(raw), { default: 3, PRE_AUDIT: 3, FINAL_AUDIT: 3 });
  }

  // 3. createSwarm with custom config: PRE_AUDIT=5 allows 4 rounds & halts on 5; FINAL_AUDIT still halts on 3
  const db = openBoardDb(dbPath);
  t.after(() => { if (db.isOpen) db.close(); });

  assert.throws(() => createSwarm(db, {
    id: 'bad-cfg', goal: 'bad', preset_name: 'dynamic', repo_root: root, base_commit: 'abc',
    config: { pre_audit_max_rounds: 11 },
  }), { code: 'INVALID_ARGUMENT' });

  const sDefault = createSwarm(db, {
    id: 'sw-default', goal: 'default', preset_name: 'dynamic', repo_root: root, base_commit: 'abc',
  });
  assert.equal(sDefault.config_json, null);

  const sPre5 = createSwarm(db, {
    id: 'sw-pre5', goal: 'pre5', preset_name: 'dynamic', repo_root: root, base_commit: 'abc',
    config: { pre_audit_max_rounds: 5 },
  });
  assert.equal(sPre5.config_json, JSON.stringify({ pre_audit_max_rounds: 5 }));
  db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, mode) VALUES (?, 'coordinator', 'coordinator', 'agy', 'readonly'), (?, 'w1', 'worker', 'claude', 'write')`)
    .run('sw-pre5', 'sw-pre5');

  assert.equal(getBreakerLimitForStage(db, 'sw-pre5', 'PRE_AUDIT'), 5);
  assert.equal(getBreakerLimitForStage(db, 'sw-pre5', 'FINAL_AUDIT'), 3);
  assert.equal(getBreakerLimitForStage(db, 'sw-pre5', 'CUSTOM_STAGE'), 3);

  const ctxPre5 = { db, swarmId: 'sw-pre5', callerId: 'coordinator' };
  for (const round of [1, 2, 3, 4]) {
    const res = castVerdict(ctxPre5, {
      stage: 'PRE_AUDIT', round, target_member_id: 'w1', verdict: 'ACCEPT_FIX', reason: `fix ${round}`,
    });
    assert.equal(res.halted, false);
    assert.equal(res.breaker_limit, 5);
    assert.equal(res.remaining_rounds, 5 - round);
    assert.equal(res.unconverged_rounds, round);
  }
  const r5 = castVerdict(ctxPre5, {
    stage: 'PRE_AUDIT', round: 5, target_member_id: 'w1', verdict: 'ACCEPT_FIX', reason: 'fix 5',
  });
  assert.equal(r5.halted, true);
  assert.equal(r5.breaker_limit, 5);
  assert.equal(r5.remaining_rounds, 0);
  assert.equal(r5.swarm_status, 'HALTED');
  assert.equal(r5.halted_reason, 'Stage PRE_AUDIT: 5 unconverged rounds');

  // Verify FINAL_AUDIT on a { pre_audit_max_rounds: 5 } swarm still halts at round 3
  createSwarm(db, {
    id: 'sw-fin3', goal: 'fin3', preset_name: 'dynamic', repo_root: root, base_commit: 'abc',
    config: { pre_audit_max_rounds: 5 },
  });
  db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, mode) VALUES (?, 'coordinator', 'coordinator', 'agy', 'readonly'), (?, 'w1', 'worker', 'claude', 'write')`)
    .run('sw-fin3', 'sw-fin3');
  const ctxFin3 = { db, swarmId: 'sw-fin3', callerId: 'coordinator' };
  for (const round of [1, 2]) {
    const res = castVerdict(ctxFin3, {
      stage: 'FINAL_AUDIT', round, target_member_id: 'w1', verdict: 'ACCEPT_FIX', reason: `fin ${round}`,
    });
    assert.equal(res.halted, false);
    assert.equal(res.breaker_limit, 3);
    assert.equal(res.remaining_rounds, 3 - round);
  }
  const finHalt = castVerdict(ctxFin3, {
    stage: 'FINAL_AUDIT', round: 3, target_member_id: 'w1', verdict: 'ACCEPT_FIX', reason: 'fin 3',
  });
  assert.equal(finHalt.halted, true);
  assert.equal(finHalt.breaker_limit, 3);
  assert.equal(finHalt.remaining_rounds, 0);
  assert.equal(finHalt.halted_reason, 'Stage FINAL_AUDIT: 3 unconverged rounds');
});

test('blind_reveal unpacks content & metadata, omits .md below 4 KiB, exports >= 4 KiB UTF-8 .md safely with sanitized group', async t => {
  assert.equal(BLIND_REVEAL_MD_THRESHOLD_BYTES, 4096);
  const { root, call } = await setup(t);

  // 1. Short draft (4095 bytes UTF-8) with metadata vs long draft (exact 4096 bytes UTF-8) without metadata
  const shortContent = 's'.repeat(4095);
  assert.equal(Buffer.byteLength(shortContent, 'utf8'), 4095);
  const prefix = '## Design\n"quoted" & `inline`\n';
  const filler = '中'.repeat(1350);
  const longContent = prefix + filler + 'x'.repeat(4096 - Buffer.byteLength(prefix + filler, 'utf8'));
  assert.equal(Buffer.byteLength(longContent, 'utf8'), 4096);

  const weirdGroup = '../weird group';
  const shortMeta = { version: 2, tags: ['short', 'inline'] };
  await call(a, 'blind_submit', { blind_group: weirdGroup, stage: 'DESIGN_BLIND', round: 2, content: shortContent, metadata: shortMeta });
  await call(b, 'blind_submit', { blind_group: weirdGroup, stage: 'DESIGN_BLIND', round: 2, content: longContent });

  const revealed = await call(leader, 'blind_reveal', {
    blind_group: weirdGroup, expected_members: [b, a],
  }) as ReturnType<typeof reveal>;
  assert.equal(Object.keys(revealed)[0], 'files');
  assert.equal(revealed.revealed, true);
  assert.equal(revealed.unlocked_count, 2);
  assert.equal(revealed.revealed_events.length, 2);

  const [evA, evB] = revealed.revealed_events;
  assert.deepEqual(Object.keys(evA).slice(0, 6), ['id', 'sender_id', 'stage', 'round', 'blind_group', 'content_bytes']);
  assert.equal(evA.content_bytes, 4095);
  assert.equal(evA.sender_id, a);
  assert.equal(JSON.parse(String(evA.payload_json)).content, shortContent);
  assert.equal(evA.content, shortContent);
  assert.deepEqual(evA.metadata, shortMeta);
  assert.equal('content_md_path' in evA, false);
  assert.equal('content_md_rel_path' in evA, false);

  assert.equal(evB.sender_id, b);
  assert.deepEqual(Object.keys(evB), [
    'id', 'sender_id', 'stage', 'round', 'blind_group', 'content_bytes', 'content_md_path', 'content_md_rel_path',
    'swarm_id', 'target_id', 'event_type', 'blind_locked', 'created_at', 'content',
  ]);
  assert.equal(evB.content_bytes, 4096);
  assert.equal('payload_json' in evB, false);
  assert.equal(evB.content, longContent);
  assert.equal('metadata' in evB, false);

  const expectedRel = `.x-swarm/runtime/blind/___weird_group/${evB.id}-${b}.md`;
  const expectedFull = join(root, expectedRel);
  assert.deepEqual(revealed.files, [
    { event_id: evA.id, sender_id: a, content_bytes: 4095, content_md_path: null, content_md_rel_path: null },
    { event_id: evB.id, sender_id: b, content_bytes: 4096, content_md_path: expectedFull, content_md_rel_path: expectedRel },
  ]);
  assert.equal(evB.content_md_rel_path, expectedRel);
  assert.equal(evB.content_md_path, expectedFull);
  assert.ok(existsSync(expectedFull));
  assert.equal(
    readFileSync(expectedFull, 'utf8'),
    `# Blind Draft · ${weirdGroup} · ${b} (event #${evB.id}, DESIGN_BLIND R2)\n\n${longContent}`,
  );

  // 2. Symlink safety: a pre-planted symlinked blind group directory is never followed
  const outsideDir = realpathSync(mkdtempSync('/tmp/x-swarm-sym-outside-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  mkdirSync(join(root, '.x-swarm', 'runtime', 'blind'), { recursive: true });
  symlinkSync(outsideDir, join(root, '.x-swarm', 'runtime', 'blind', 'sym-group'));

  await call(a, 'blind_submit', { blind_group: 'sym-group', content: longContent });
  await call(b, 'blind_submit', { blind_group: 'sym-group', content: shortContent });
  const symRevealed = await call(leader, 'blind_reveal', {
    blind_group: 'sym-group', expected_members: [a, b],
  }) as ReturnType<typeof reveal>;
  assert.equal(symRevealed.revealed_events[0].content, longContent);
  assert.equal(JSON.parse(String(symRevealed.revealed_events[0].payload_json)).content, longContent);
  assert.equal(symRevealed.files[0].content_md_path, null);
  assert.equal(symRevealed.files[0].content_md_rel_path, null);
  assert.equal('content_md_path' in symRevealed.revealed_events[0], false);
  assert.equal('content_md_rel_path' in symRevealed.revealed_events[0], false);
  assert.equal(existsSync(join(outsideDir, `${symRevealed.revealed_events[0].id}-${a}.md`)), false);
});

test('blind_reveal halves the serialized size of a large code draft without changing board data', async t => {
  const { db, swarmId, call, read } = await setup(t);
  const blind_group = 'code';
  const content = 'const config = { "mode": "verify", "member": "v2" };\n'.repeat(1000);
  const metadata = { language: 'ts' };
  await call(a, 'blind_submit', { blind_group, content, metadata });
  const result = await call(leader, 'blind_reveal', { blind_group, expected_members: [a] }) as ReturnType<typeof reveal>;
  const [draft] = result.revealed_events;
  assert.equal(draft.content, content);
  assert.deepEqual(draft.metadata, metadata);
  assert.equal('payload_json' in draft, false);
  const [row] = await read(leader, { event_type: 'blind_draft', max_bytes: 262144 });
  assert.deepEqual(JSON.parse(String(row.payload_json)), { content, metadata });
  const previous = {
    revealed: true, blind_group, unlocked_count: 1,
    revealed_events: [{ ...row, content, metadata, content_md_path: draft.content_md_path, content_md_rel_path: draft.content_md_rel_path }],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(result)) * 2 < Buffer.byteLength(JSON.stringify(previous)));

  db.prepare("UPDATE board_events SET payload_json = '{}' WHERE swarm_id = ? AND id = ?").run(swarmId, draft.id);
  const missing = reveal({ db, swarmId, callerId: leader }, blind_group, [a]);
  assert.equal(missing.files[0].content_bytes, 0);
  assert.equal(missing.revealed_events[0].content, null);
  assert.equal(missing.revealed_events[0].payload_json, '{}');
});

test('listSwarms, archiveSwarm, and cleanupArchivedSwarms protect ACTIVE swarms and uncleaned worktrees', async t => {
  const { archiveSwarm, cleanupArchivedSwarms, listSwarms } = await import('../src/db/board.ts');
  const { db, swarmId } = await setup(t);
  assert.throws(() => archiveSwarm(db, swarmId, true), (err: any) => err.code === 'SWARM_ACTIVE');

  db.prepare(`UPDATE swarms SET status = 'COMPLETED' WHERE id = ?`).run(swarmId);
  const archived = archiveSwarm(db, swarmId, true);
  assert.equal(archived.archived, true);
  assert.equal(listSwarms(db, { includeArchived: false }).length, 0);
  assert.equal(listSwarms(db, { includeArchived: true }).length, 1);

  const cleaned = cleanupArchivedSwarms(db);
  assert.deepEqual(cleaned.deleted_swarms, [swarmId]);
  assert.equal(listSwarms(db, { includeArchived: true }).length, 0);
});
