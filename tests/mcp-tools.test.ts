import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertClean, initRepo, peer, trackChildren } from './helpers.ts';
import { getSwarm, openBoardDb } from '../src/db/board.ts';
import { X_SWARM_TOOLS } from '../src/drivers/types.ts';
import { cleanupSwarmWorktrees, initSwarm } from '../src/orchestrator/runner.ts';
import { createWorktree } from '../src/orchestrator/worktree.ts';

test('three real stdio MCP servers: bound identities, seven tools, shared WAL and atomic halt', async () => {
  const children = trackChildren();
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-mcp-'));
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  const ids = ['worker-a', 'worker-b'];
  let swarmId: string | undefined;
  const peers: ReturnType<typeof peer>[] = [];
  try {
    await initRepo(root);
    const id = swarmId = await initSwarm(db, root, 'protocol');
    const { base_commit } = getSwarm(db, id);
    const wt = await createWorktree(root, id, ids[0], base_commit);
    db.prepare('UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?')
      .run(wt.worktreePath, wt.branchName, id, ids[0]);
    writeFileSync(join(wt.worktreePath, 'base.txt'), '中文'.repeat(800));
    writeFileSync(join(wt.worktreePath, 'alpha.txt'), 'new');
    for (const member of ['coordinator', ...ids]) peers.push(peer(root, id, member));
    const connections = await Promise.allSettled(peers.map(p => p.client.connect(p.transport)));
    for (const connection of connections) if (connection.status === 'rejected') throw connection.reason;
    const [c, a, b] = peers;
    assert.equal(new Set(peers.map(p => p.transport.pid)).size, 3);
    assert.deepEqual((await c.client.listTools()).tools.map(t => t.name), X_SWARM_TOOLS);
    const posted = await a.call('board_post', { content: 'hello', sender_id: 'coordinator', swarm_id: 'spoof' });
    assert.equal(posted.sender_id, ids[0]);
    assert.equal(posted.swarm_id, id);
    assert.equal((await b.call('board_read')).next_after_id, posted.event_id);
    await b.call('board_read', { limit: 0 }, 'INVALID_ARGUMENT');
    const group = { blind_group: 'g' };
    await Promise.all([a, b].map((p, i) => p.call('blind_submit', { ...group, content: ids[i] })));
    await a.call('blind_submit', { ...group, content: 'again' }, 'BLIND_DUPLICATE');
    const reveal = { ...group, expected_members: ids };
    await a.call('blind_reveal', { ...reveal, caller_id: 'coordinator' }, 'FORBIDDEN_ROLE');
    for (const [i, p] of peers.entries()) {
      const board = await p.call('board_read', { event_type: 'blind_draft' });
      assert.deepEqual(board.events.map((e: { sender_id: string }) => e.sender_id), i ? [ids[i - 1]] : []);
    }
    assert.equal((await c.call('blind_reveal', reveal)).unlocked_count, 2);
    assert.equal((await b.call('board_read', { event_type: 'blind_draft' })).events.length, 2);
    const change = await c.call('switch_member', { member_id: ids[1], driver: 'agy' });
    assert.equal(change.previous_driver, 'codex');
    assert.equal(change.session_cleared, true);
    await b.call('get_worktree_diff', { member_id: ids[1] }, 'NO_WORKTREE');
    const diffArgs = { member_id: ids[0], max_bytes: 1024 };
    const diff = await c.call('get_worktree_diff', diffArgs);
    assert.deepEqual(Object.keys(diff), [
      'member_id', 'branch_name', 'base_commit', 'truncated', 'total_bytes',
      'commits_ahead', 'changed_files', 'untracked_files', 'diff',
    ]);
    assert.deepEqual(diff.changed_files, ['base.txt']);
    assert.equal(diff.commits_ahead, 0);
    assert.deepEqual(diff.untracked_files, ['alpha.txt']);
    assert.equal(diff.base_commit, base_commit);
    assert.ok(diff.truncated && diff.total_bytes > 1024 && Buffer.byteLength(diff.diff) <= 1024);
    const statDiff = await c.call('get_worktree_diff', { member_id: ids[0], stat_only: true });
    assert.equal(statDiff.diff, '');
    assert.equal(statDiff.truncated, false);
    assert.deepEqual(statDiff.changed_files, ['base.txt']);
    assert.deepEqual(statDiff.untracked_files, ['alpha.txt']);
    const pathDiff = await c.call('get_worktree_diff', { member_id: ids[0], paths: ['missing.txt'] });
    assert.equal(pathDiff.diff, '');
    assert.deepEqual(pathDiff.changed_files, []);
    await c.call('get_worktree_diff', { member_id: ids[0], paths: ['-bad'] }, 'INVALID_ARGUMENT');
    const review = { stage: 'm1', target_member_id: ids[0], reason: 'fix', verdict: 'ACCEPT_FIX' };
    for (const round of [1, 2, 3]) {
      const verdict = await c.call('cast_verdict', { ...review, round });
      assert.equal(verdict.unconverged_rounds, round);
      assert.equal(verdict.halted, round === 3);
    }
    await b.call('board_post', { content: 'no' }, 'SWARM_HALTED');
    assert.equal((await a.call('board_read')).swarm_status, 'HALTED');
    assert.deepEqual(await a.call('get_worktree_diff', diffArgs), diff);
  } finally {
    try {
      for (const p of peers) await p.client.close();
      if (swarmId) await cleanupSwarmWorktrees(db, swarmId);
      await assertClean(root);
      children.check();
    } finally {
      db.close();
      rmSync(root, { recursive: true });
    }
  }
});

test('board_post validates, deduplicates, and rejects unsafe artifact_paths', async () => {
  const { callTool } = await import('../src/mcp/tools.ts');
  const root = mkdtempSync('/tmp/x-swarm-artifacts-');
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  try {
    const swarmId = 'sw-art';
    db.prepare(`INSERT INTO swarms (id, goal, preset_name, repo_root, base_commit) VALUES (?, 'art', 'dynamic', ?, 'abc')`).run(swarmId, root);
    db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, mode) VALUES (?, 'coordinator', 'coordinator', 'agy', 'readonly')`).run(swarmId);
    const res = await callTool({ db, swarmId, callerId: 'coordinator' }, 'board_post', {
      content: 'report ready',
      artifact_paths: ['docs/a.md', 'docs/a.md', '.x-swarm/artifacts/r.md'],
    }) as { artifact_paths?: string[] };
    assert.deepEqual(res.artifact_paths, ['docs/a.md', '.x-swarm/artifacts/r.md']);
    for (const bad of [['/etc/passwd'], ['../secret'], ['ok.md\n'], Array.from({ length: 9 }, (_, i) => `f${i}.md`)]) {
      await assert.rejects(() => callTool({ db, swarmId, callerId: 'coordinator' }, 'board_post', {
        content: 'bad',
        artifact_paths: bad,
      }));
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
