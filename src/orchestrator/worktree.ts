import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Member } from '../db/board.ts';
import { spawnCli } from '../drivers/spawn.ts';
import { memberIdPattern } from './preset.ts';

async function git(cwd: string, args: string[], options: { detached?: boolean; timeoutMs?: number } = {}) {
  const { rawStdout } = await spawnCli('git', ['-C', cwd, ...args], cwd, options.timeoutMs,
    { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, options.detached);
  return rawStdout;
}

export async function createWorktree(repoRoot: string, swarmId: string, memberId: string, baseCommit: string, timeoutMs?: number) {
  if (!memberIdPattern.test(memberId)) throw new Error('Invalid member_id');
  if (!/^[a-zA-Z0-9_-]+$/.test(swarmId)) throw new Error('Invalid swarm_id');
  const parent = join(realpathSync(repoRoot), '.x-swarm', 'wt');
  mkdirSync(parent, { recursive: true });
  if (realpathSync(parent) !== parent) throw new Error('Unexpected worktree parent');
  const swarmDir = join(parent, swarmId);
  mkdirSync(swarmDir, { recursive: true });
  if (realpathSync(swarmDir) !== swarmDir) throw new Error('Unexpected worktree parent');
  const worktreePath = join(swarmDir, memberId);
  const branchName = `x-swarm/${swarmId}/${memberId}`;
  if ((await git(repoRoot, ['branch', '--list', branchName])).trim()) throw new Error(`Branch already exists: ${branchName}`);
  try {
    mkdirSync(worktreePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Worktree path in use: ${worktreePath}`);
    throw error;
  }
  try {
    await git(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit], { timeoutMs });
  } catch (addError) {
    // A failing post-checkout hook can leave both the checkout and branch registered.
    try {
      await cleanupWorktree(repoRoot, worktreePath, branchName);
    } catch (cleanupError) {
      throw new AggregateError([addError, cleanupError], `Worktree add and cleanup failed: ${branchName}`);
    }
    throw addError;
  }
  return { worktreePath, branchName, baseCommit };
}

export function resolveMemberTargetDir(member: Pick<Member, 'mode' | 'worktree_path'>, repoRoot: string,
                                       targetWorktreePath?: string | null) {
  if (member.mode === 'write') {
    if (!member.worktree_path) throw new Error('Write member requires a worktree');
    return member.worktree_path;
  }
  if (targetWorktreePath) {
    const parent = join(realpathSync(repoRoot), '.x-swarm', 'wt');
    const resolved = realpathSync(targetWorktreePath);
    if (realpathSync(parent) !== parent || !resolved.startsWith(parent + '/')) {
      throw new Error('Target worktree is outside managed .x-swarm/wt');
    }
    return resolved;
  }
  return repoRoot;
}

export async function snapshotWorktreeState(dir: string) {
  const [head, status, diff, cachedDiff] = await Promise.all([
    git(dir, ['rev-parse', 'HEAD'], { detached: false }),
    git(dir, ['-c', 'core.excludesfile=', 'status', '--porcelain', '--untracked-files=all', '-z'], { detached: false }),
    git(dir, ['diff', '--no-ext-diff', '--binary'], { detached: false }),
    git(dir, ['diff', '--cached', '--no-ext-diff', '--binary'], { detached: false }),
  ]);
  const digest = createHash('sha256').update(diff).update('\0').update(cachedDiff).digest('hex');
  return `${head.trim()}\n${digest}\n${status}`;
}

export async function listWorktreeCommits(worktreePath: string, baseCommit: string, limit = 20) {
  const out = await git(worktreePath, ['log', '--format=%h %s', `-n`, String(limit), `${baseCommit}..HEAD`], { detached: false });
  return out.split('\n').map(l => l.trim()).filter(Boolean);
}

export type WorktreeDirtySummary = {
  worktree_path: string;
  branch_name: string | null;
  clean: boolean;
  staged: number;
  modified: number;
  untracked: number;
  total_dirty_files: number;
  dirty_files: string[];
  commits_ahead: number | null;
};

export async function summarizeWorktreeDirtyState(
  worktreePath: string,
  branchName: string | null = null,
  baseCommit?: string,
  opts?: { maxDirtyFiles?: number; timeoutMs?: number },
): Promise<WorktreeDirtySummary | null> {
  if (!existsSync(worktreePath)) return null;
  const { maxDirtyFiles = 20, timeoutMs = 5000 } = opts ?? {};
  try {
    const status = await git(worktreePath, ['status', '--porcelain', '--untracked-files=all', '-z'], { detached: false, timeoutMs });
    const entries = status.split('\0');
    let staged = 0, modified = 0, untracked = 0;
    const dirtyFiles: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const xy = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (xy === '??') {
        untracked++;
      } else {
        if (xy[0] !== ' ' && xy[0] !== '?') staged++;
        if (xy[1] !== ' ' && xy[1] !== '?') modified++;
      }
      if (filePath) dirtyFiles.push(filePath);
      if (/[RC]/.test(xy)) i++; // skip original pathname in rename/copy
    }
    let commitsAhead: number | null = null;
    if (baseCommit) {
      try {
        const countRaw = await git(worktreePath, ['rev-list', '--count', `${baseCommit}..HEAD`], { detached: false, timeoutMs });
        const parsed = Number.parseInt(countRaw.trim(), 10);
        if (Number.isInteger(parsed) && parsed >= 0) commitsAhead = parsed;
      } catch { /* ignore */ }
    }
    return {
      worktree_path: worktreePath,
      branch_name: branchName,
      clean: dirtyFiles.length === 0,
      staged,
      modified,
      untracked,
      total_dirty_files: dirtyFiles.length,
      dirty_files: dirtyFiles.slice(0, maxDirtyFiles),
      commits_ahead: commitsAhead,
    };
  } catch {
    return null;
  }
}

export async function getWorktreeDiff(
  worktreePath: string,
  baseCommit: string,
  maxBytes = 65536,
  opts?: { paths?: string[]; statOnly?: boolean },
) {
  const pathFilter = opts?.paths?.length ? opts.paths : undefined;
  if (pathFilter) {
    for (const p of pathFilter) {
      if (!p || p.includes('\0') || p.startsWith('-')) {
        throw new Error(`Invalid diff path: ${p}`);
      }
    }
  }
  const pathArgs = pathFilter ? ['--', ...pathFilter] : [];
  const changedRaw = await git(worktreePath, ['--literal-pathspecs', 'diff', '--no-renames', '--name-only', '-z', baseCommit, ...pathArgs], { detached: false });
  const changedFiles = changedRaw.split('\0').filter(Boolean);
  let commitsAhead: number | null = null;
  try {
    const countRaw = await git(worktreePath, ['rev-list', '--count', `${baseCommit}..HEAD`], { detached: false });
    const parsed = Number.parseInt(countRaw.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) commitsAhead = parsed;
  } catch { /* ignore */ }
  // NUL delimiters preserve spaces, non-ASCII names and literal newlines without Git quoting.
  const status = await git(worktreePath, ['status', '--porcelain', '--untracked-files=all', '-z'], { detached: false });
  const untrackedFiles: string[] = [];
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.startsWith('?? ')) untrackedFiles.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++; // rename/copy has a second, unprefixed pathname
  }
  if (opts?.statOnly) {
    return { diff: '', changedFiles, untrackedFiles, commitsAhead, truncated: false, totalBytes: 0 };
  }
  const bytes = Buffer.from(await git(worktreePath, ['--literal-pathspecs', 'diff', baseCommit, ...pathArgs], { detached: false }));
  const truncated = bytes.length > maxBytes;
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { diff: bytes.toString('utf8', 0, end), changedFiles, untrackedFiles, commitsAhead, truncated, totalBytes: bytes.length };
}

export async function cleanupWorktree(repoRoot: string, worktreePath: string, branchName: string) {
  if (!/^x-swarm\/[a-zA-Z0-9_-]+\/[a-z0-9][a-z0-9_-]{0,31}$/.test(branchName)) {
    throw new Error('Refusing to clean an unrelated worktree');
  }
  const [, swarmId, memberId] = branchName.split('/');
  const parent = join(realpathSync(repoRoot), '.x-swarm', 'wt');
  const swarmDir = join(parent, swarmId);
  worktreePath = resolve(worktreePath);
  const allowed = [join(swarmDir, memberId), join(parent, memberId)];
  if (!allowed.includes(worktreePath) || (existsSync(parent) && realpathSync(parent) !== parent) ||
      (worktreePath === join(swarmDir, memberId) && existsSync(swarmDir) && realpathSync(swarmDir) !== swarmDir)) {
    throw new Error('Refusing to clean an unrelated worktree');
  }
  const list = await git(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  const registered = list.split('\0\0').find(entry => entry.startsWith(`worktree ${worktreePath}\0`));
  if (registered) {
    const branch = registered.split('\0').find(field => field.startsWith('branch '));
    if (branch && branch !== `branch refs/heads/${branchName}`) {
      throw new Error('Worktree branch mismatch');
    }
    await git(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
  }
  await git(repoRoot, ['worktree', 'prune']);
  if ((await git(repoRoot, ['branch', '--list', branchName])).trim()) await git(repoRoot, ['branch', '-D', branchName]);
  if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
}
