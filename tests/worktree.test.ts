import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertClean, git, initRepo, trackChildren } from '../scripts/smoke-test.ts';
import { cleanupWorktree, createWorktree, getWorktreeDiff, resolveMemberTargetDir } from '../src/orchestrator/worktree.ts';

test('failed post-checkout restores the branch and path for immediate reuse without deleting existing branches', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-add-'));
  const hook = join(root, '.git/hooks/post-checkout');
  const branch = 'x-swarm/s/worker-a';
  const path = join(root, '.x-swarm/wt/worker-a');
  try {
    await initRepo(root);
    const base = (await git(root, 'rev-parse', 'HEAD')).trim();
    const create = () => createWorktree(root, 's', 'worker-a', base);
    await git(root, 'branch', branch, base);
    await assert.rejects(create(), /Branch already exists/);
    assert.equal((await git(root, 'rev-parse', branch)).trim(), base);
    await git(root, 'branch', '-D', branch);
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755, flag: 'wx' });
    try {
      await assert.rejects(create(), { name: 'DriverError', exitCode: 1 });
      assert.ok(!existsSync(path));
      await assertClean(root);
    } finally { rmSync(hook); }
    const wt = await create();
    try {
      assert.equal(wt.worktreePath, path);
      await assert.rejects(cleanupWorktree(root, path, 'x-swarm/other/worker-a'), /branch mismatch/);
      await git(path, 'switch', '--detach');
    } finally { await cleanupWorktree(root, path, branch); }
    assert.ok(!existsSync(path));
    await assertClean(root);
  } finally { rmSync(root, { recursive: true }); }
});

test('parallel worktrees: baseline, committed + dirty diff, UTF-8 boundary, untracked paths and forced cleanup', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-wt space-'));
  const children = trackChildren();
  const trees: Awaited<ReturnType<typeof createWorktree>>[] = [];
  try {
    await initRepo(root);
    const base = (await git(root, 'rev-parse', 'HEAD')).trim();
    await assert.rejects(createWorktree(root, 's', '../escape', base), /member_id/);
    assert.throws(() => resolveMemberTargetDir({ mode: 'write', worktree_path: null }, root));
    const jobs = await Promise.allSettled(['worker-a', 'worker-b'].map(id => createWorktree(root, 's', id, base)));
    for (const job of jobs) if (job.status === 'fulfilled') trees.push(job.value);
    for (const job of jobs) if (job.status === 'rejected') throw job.reason;
    for (const [i, tree] of trees.entries()) {
      const id = i ? 'worker-b' : 'worker-a';
      const dir = tree.worktreePath;
      assert.equal(dir, join(root, '.x-swarm/wt', id));
      assert.equal(tree.branchName, `x-swarm/s/${id}`);
      assert.equal((await git(dir, 'branch', '--show-current')).trim(), tree.branchName);
      assert.equal((await git(dir, 'rev-parse', 'HEAD')).trim(), base);
      assert.equal(resolveMemberTargetDir({ mode: 'write', worktree_path: dir }, root), dir);
      assert.equal(resolveMemberTargetDir({ mode: 'readonly', worktree_path: dir }, root), root);
      appendFileSync(join(dir, 'base.txt'), `committed-${id}\n`);
      await git(dir, 'commit', '-qam', 'change');
      appendFileSync(join(dir, 'base.txt'), `dirty-${id}中文\n`);
      writeFileSync(join(dir, `${id} 新\n.txt`), id);
    }
    assert.equal(await git(root, 'status', '--porcelain'), '');
    for (const [i, { worktreePath: dir }] of trees.entries()) {
      const id = i ? 'worker-b' : 'worker-a';
      const result = await getWorktreeDiff(dir, base);
      assert.equal(result.diff, await git(dir, 'diff', base));
      assert.ok(result.diff.includes(`committed-${id}`) && result.diff.includes(`dirty-${id}`));
      assert.ok(!result.diff.includes(i ? 'worker-a' : 'worker-b'));
      assert.deepEqual(result.untrackedFiles, [`${id} 新\n.txt`]);
      assert.equal(result.truncated, false);
      const prefix = result.diff.split('中')[0];
      const short = await getWorktreeDiff(dir, base, Buffer.byteLength(prefix) + 2);
      assert.equal(short.diff, prefix);
      assert.equal(short.truncated, true);
      assert.equal(short.totalBytes, Buffer.byteLength(result.diff));
    }
    await assert.rejects(cleanupWorktree(root, root, trees[0].branchName), /unrelated/);
  } finally {
    try {
      for (const { worktreePath, branchName } of trees) {
        await cleanupWorktree(root, worktreePath, branchName);
        assert.ok(!existsSync(worktreePath));
      }
      await assertClean(root);
      children.check();
    } finally { rmSync(root, { recursive: true }); }
  }
});
