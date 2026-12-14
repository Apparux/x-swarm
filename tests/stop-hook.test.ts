import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openBoardDb } from '../src/db/board.ts';

function stop(payload: object) {
  const child = spawnSync(process.execPath, ['hooks/stop-audit-check.mjs'], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', ...payload }), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(child.stdout, JSON.stringify(result) + '\n');
  if (result.decision !== 'continue') assert.deepEqual(result, { decision: 'allow' });
  return { ...result, stderr: child.stderr };
}

async function withBoard(run: (db: ReturnType<typeof openBoardDb>, root: string, state: string) => void) {
  const root = mkdtempSync('/tmp/x-swarm-stop #%-');
  const dir = join(root, '.x-swarm');
  try {
    const db = openBoardDb(join(dir, 'board.db'));
    try { run(db, root, join(dir, 'stop-hook-state.json')); }
    finally { if (db.isOpen) db.close(); }
  } finally { rmSync(root, { recursive: true }); }
}

const active = `INSERT INTO swarms(id,goal,preset_name,repo_root,base_commit) VALUES('s','test','test','/repo','base')`;
const approve = `INSERT INTO audit_verdicts(swarm_id,stage,round,reviewer_id,target_member_id,verdict,reason)
  VALUES('s',?,1,'coordinator','worker_a',?,'checked')`;

test('ordinary directory, invalid input and empty closed WAL board allow without disk writes', async () => {
  const cwd = mkdtempSync('/tmp/x-swarm-empty-');
  try {
    assert.deepEqual(stop({ cwd }), { decision: 'allow', stderr: '' });
    assert.equal(stop({}).decision, 'allow');
    assert.deepEqual(readdirSync(cwd), []);
  } finally { rmSync(cwd, { recursive: true }); }
  await withBoard((db, cwd) => {
    db.close();
    assert.deepEqual(stop({ cwd }), { decision: 'allow', stderr: '' });
    assert.deepEqual(readdirSync(join(cwd, '.x-swarm')), ['board.db']);
  });
});

test('nested and sibling Git repositories without boards never spend another workspace’s Stop blocks', () =>
  withBoard((db, root, state) => {
    db.exec(active);
    const nested = join(root, 'nested'), sibling = mkdtempSync('/tmp/x-swarm-sibling-');
    try {
      for (const dir of [root, nested, sibling]) execFileSync('git', ['init', '-q', dir]);
      for (const payload of [{ cwd: nested, workspacePaths: [root] }, { cwd: sibling, workspacePaths: [root, sibling] }]) {
        assert.deepEqual(stop(payload), { decision: 'allow', stderr: '' });
        assert.ok(!existsSync(state));
      }
      const first = stop({ cwd: root, workspacePaths: [root] });
      assert.equal(first.decision, 'continue');
      assert.match(first.reason, /第 1\/3 次/);
    } finally { rmSync(sibling, { recursive: true }); }
  }));

test('managed child stops never fall back to the parent or spend its three blocks', () =>
  withBoard((db, root, state) => {
    db.exec(active);
    const cwd = join(root, '.x-swarm/runtime/worker_a'), wt = join(root, '.x-swarm/wt/worker_a');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(wt, '.git'), { recursive: true });
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(stop({ cwd, workspacePaths: [cwd, root] }), { decision: 'allow', stderr: '' });
      assert.ok(!existsSync(state));
    }
    for (const dir of [cwd, wt, join(root, '.x-swarm')]) {
      assert.equal(stop({ cwd: dir, workspacePaths: [root] }).decision, 'allow');
    }
    assert.ok(!existsSync(state));
    const first = stop({ cwd: root });
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /第 1\/3 次/);
    assert.match(stop({ cwd: '/', workspacePaths: [root] }).reason, /第 2\/3 次/);
  }));

test('Stop requires ordered coordinator approvals and invalidates an approval after a new fix', () =>
  withBoard((db, cwd) => {
    db.exec(active);
    const cast = db.prepare(approve);
    const finalMissing = () => {
      const result = stop({ cwd });
      assert.equal(result.decision, 'continue');
      assert.match(result.reason, /主控 FINAL_AUDIT APPROVE/);
      assert.doesNotMatch(result.reason, /审查已通过/);
      return result.reason;
    };
    for (const stage of ['PRE_AUDIT', 'FINAL_AUDIT']) cast.run(stage, 'APPROVE');
    db.exec("UPDATE audit_verdicts SET reviewer_id='v1'");
    assert.match(finalMissing(), /主控 PRE_AUDIT APPROVE/);
    cast.run('FINAL_AUDIT', 'APPROVE');
    cast.run('PRE_AUDIT', 'APPROVE');
    assert.doesNotMatch(finalMissing(), /PRE_AUDIT/);
    cast.run('FINAL_AUDIT', 'APPROVE');
    assert.match(stop({ cwd }).reason, /swarm_finish/);
    cast.run('FINAL_AUDIT', 'ACCEPT_FIX');
    finalMissing();
  }));

test('stdin workspace fallback, nested Git boundary, live WAL under writer lock, cancellation and three-block fuse', () =>
  withBoard((db, root, state) => {
    const cwd = join(root, 'sub');
    mkdirSync(cwd);
    db.exec(`${active}; BEGIN IMMEDIATE; UPDATE swarms SET status='FAILED'`);
    const first = stop({ workspacePaths: [cwd] });
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /第 1\/3 次.*PRE_AUDIT APPROVE/);
    db.exec('ROLLBACK');
    for (const terminationReason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
      assert.equal(stop({ cwd, terminationReason }).decision, 'allow');
    }
    mkdirSync(join(cwd, '.git'));
    assert.equal(stop({ cwd }).decision, 'allow');
    assert.match(stop({ cwd: root }).reason, /第 2\/3 次/);
    assert.match(stop({ cwd: root }).reason, /第 3\/3 次.*人工介入/);
    const fourth = stop({ cwd: root });
    assert.equal(fourth.decision, 'allow');
    assert.match(fourth.stderr, /人工介入.*s.*PRE_AUDIT.*board\.db/);
    assert.ok(JSON.parse(readFileSync(state, 'utf8')).tripped_at);
    db.prepare(approve).run('PRE_AUDIT', 'APPROVE');
    for (const verdict of ['DEFER', 'REJECT_OVERENGINEERING', 'ACCEPT_FIX']) db.prepare(approve).run('FINAL_AUDIT', verdict);
    assert.match(stop({ cwd: root }).reason, /第 1\/3 次.*FINAL_AUDIT APPROVE/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_verdicts').get()?.n, 4);
  }));

test('both approvals still require worktree integration and completion; closed completed board allows and clears state', () =>
  withBoard((db, cwd, state) => {
    db.exec(`${active}; INSERT INTO members(swarm_id, member_id, role, driver, mode, worktree_path)
      VALUES('s','worker_a','worker','claude','write','/worktree')`);
    for (const stage of ['PRE_AUDIT', 'FINAL_AUDIT']) db.prepare(approve).run(stage, 'APPROVE');
    assert.match(stop({ cwd }).reason, /Worktree/);
    db.exec('UPDATE members SET worktree_path=NULL');
    assert.match(stop({ cwd }).reason, /第 1\/3 次.*swarm_finish/);
    assert.ok(existsSync(state));
    db.exec("UPDATE swarms SET status='COMPLETED'");
    db.close();
    assert.deepEqual(stop({ cwd }), { decision: 'allow', stderr: '' });
    assert.deepEqual(readdirSync(join(cwd, '.x-swarm')), ['board.db']);
  }));

test('latest row wins on timestamp ties; HALTED hands off, FAILED and legacy DONE also allow', () =>
  withBoard((db, cwd, state) => {
    db.exec(active);
    assert.equal(stop({ cwd }).decision, 'continue');
    db.exec(`INSERT INTO swarms(id,goal,preset_name,repo_root,base_commit,status,halted_reason,updated_at)
      SELECT 'new',goal,preset_name,repo_root,base_commit,'HALTED','three rounds',updated_at FROM swarms`);
    const halted = stop({ cwd });
    assert.equal(halted.decision, 'allow');
    assert.match(halted.stderr, /three rounds.*人工介入/);
    assert.ok(!existsSync(state));
    db.exec("UPDATE swarms SET status='FAILED' WHERE id='new'");
    assert.equal(stop({ cwd }).decision, 'allow');
    db.exec("PRAGMA ignore_check_constraints=ON; UPDATE swarms SET status='DONE' WHERE id='new'");
    assert.equal(stop({ cwd }).decision, 'allow');
  }));
