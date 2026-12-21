import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addMember, openBoardDb } from '../src/db/board.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import {
  createWorktree, gcStaleWorktrees, mergeWorktreeBranch, preflightWorktreeMerge, worktreeReceiptPath,
} from '../src/orchestrator/worktree.ts';
import { initRepo } from './helpers.ts';

test('worktree receipts, non-destructive merge-tree preflight, conflict detection, and token-bound merge/squash', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-wt-merge-'));
  try {
    await initRepo(repo);
    writeFileSync(join(repo, 'shared.txt'), 'line1\nline2\n');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'add shared'], { stdio: 'pipe' });
    const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const wt = await createWorktree(repo, 'sw1', 'worker_a', baseCommit);
    assert.ok(existsSync(worktreeReceiptPath(repo, 'sw1', 'worker_a')));
    // Create an untracked .x-swarm state file without .gitignore to ensure preflight ignores pure untracked .x-swarm/ entries.
    writeFileSync(join(repo, '.x-swarm/board.db'), 'placeholder');

    writeFileSync(join(wt.worktreePath, 'src.txt'), 'from worker\n');
    writeFileSync(join(wt.worktreePath, 'extra.txt'), 'out of scope\n');
    execFileSync('git', ['-C', wt.worktreePath, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wt.worktreePath, 'commit', '-m', 'worker changes'], { stdio: 'pipe' });

    const pre = await preflightWorktreeMerge({
      repoRoot: repo,
      swarmId: 'sw1',
      memberId: 'worker_a',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit,
      ownedPaths: ['src.txt'],
    });
    assert.equal(pre.preflight_supported, true);
    assert.equal(pre.has_conflicts, false);
    assert.equal(pre.can_merge, true);
    assert.deepEqual(pre.out_of_scope_files, ['extra.txt']);
    assert.ok(pre.confirmation_tokens?.squash);

    // Reject stale confirmation token.
    const badMerge = await mergeWorktreeBranch({
      repoRoot: repo,
      swarmId: 'sw1',
      memberId: 'worker_a',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit,
      strategy: 'squash',
      confirmationToken: 'stale-token',
    });
    assert.equal(badMerge.outcome, 'failed');

    // Valid squash merge succeeds.
    const okMerge = await mergeWorktreeBranch({
      repoRoot: repo,
      swarmId: 'sw1',
      memberId: 'worker_a',
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit,
      strategy: 'squash',
      confirmationToken: pre.confirmation_tokens!.squash,
    });
    assert.equal(okMerge.outcome, 'merged');
    assert.equal(existsSync(join(repo, 'src.txt')), true);

    // Conflict detection via git merge-tree must NOT pollute main working tree.
    const wtConflict = await createWorktree(repo, 'sw2', 'worker_b', baseCommit);
    writeFileSync(join(wtConflict.worktreePath, 'shared.txt'), 'worker conflict\n');
    execFileSync('git', ['-C', wtConflict.worktreePath, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtConflict.worktreePath, 'commit', '-m', 'worker conflict'], { stdio: 'pipe' });

    writeFileSync(join(repo, 'shared.txt'), 'main conflict\n');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'main conflict'], { stdio: 'pipe' });

    const preConflict = await preflightWorktreeMerge({
      repoRoot: repo,
      swarmId: 'sw2',
      memberId: 'worker_b',
      worktreePath: wtConflict.worktreePath,
      branchName: wtConflict.branchName,
      baseCommit,
    });
    assert.equal(preConflict.has_conflicts, true);
    assert.equal(preConflict.can_merge, false);
    assert.ok(preConflict.conflict_files.includes('shared.txt'));
    assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('gcStaleWorktrees removes only clean merged orphans and preserves active, dirty, and unmerged worktrees', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-wt-gc-'));
  try {
    await initRepo(repo);
    const baseCommit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const db = openBoardDb(join(repo, '.x-swarm/board.db'));
    const activeSwarm = await initSwarm(db, repo, 'active', { dynamic: true });
    addMember({ db, swarmId: activeSwarm, callerId: 'coordinator' }, { member_id: 'w_active', role: 'worker', driver: 'codex', mode: 'write' });
    const activeWt = await createWorktree(repo, activeSwarm, 'w_active', baseCommit);
    db.prepare(`UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = 'w_active'`)
      .run(activeWt.worktreePath, activeWt.branchName, activeSwarm);
    db.close();

    // 1. Clean merged orphan (should be removed)
    const orphanMerged = await createWorktree(repo, 'old-sw', 'w_done', baseCommit);
    writeFileSync(join(orphanMerged.worktreePath, 'merged.txt'), 'ok\n');
    execFileSync('git', ['-C', orphanMerged.worktreePath, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', orphanMerged.worktreePath, 'commit', '-m', 'merged'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'merge', '--no-ff', orphanMerged.branchName, '-m', 'merge orphan'], { stdio: 'pipe' });

    // 2. Clean unmerged orphan (should be skipped)
    const orphanUnmerged = await createWorktree(repo, 'old-sw', 'w_unmerged', baseCommit);
    writeFileSync(join(orphanUnmerged.worktreePath, 'unmerged.txt'), 'nope\n');
    execFileSync('git', ['-C', orphanUnmerged.worktreePath, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', orphanUnmerged.worktreePath, 'commit', '-m', 'unmerged'], { stdio: 'pipe' });

    // 3. Dirty orphan (should be skipped)
    const orphanDirty = await createWorktree(repo, 'old-sw', 'w_dirty', baseCommit);
    writeFileSync(join(orphanDirty.worktreePath, 'dirty.txt'), 'wip\n');

    const gc = await gcStaleWorktrees(repo);
    assert.deepEqual(gc.removed.map(r => r.member_id), ['w_done']);
    assert.equal(existsSync(orphanMerged.worktreePath), false);
    assert.equal(existsSync(worktreeReceiptPath(repo, 'old-sw', 'w_done')), false);
    assert.equal(existsSync(activeWt.worktreePath), true);
    assert.equal(existsSync(orphanUnmerged.worktreePath), true);
    assert.equal(existsSync(orphanDirty.worktreePath), true);
    assert.ok(gc.skipped.some(s => s.member_id === 'w_active'));
    assert.ok(gc.skipped.some(s => s.member_id === 'w_unmerged'));
    assert.ok(gc.skipped.some(s => s.member_id === 'w_dirty'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
