import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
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
  writeWorktreeReceipt(realpathSync(repoRoot), {
    version: 1,
    swarm_id: swarmId,
    member_id: memberId,
    branch_name: branchName,
    worktree_path: worktreePath,
    base_commit: baseCommit,
    created_at: new Date().toISOString(),
  });
  return { worktreePath, branchName, baseCommit };
}

export type WorktreeReceipt = {
  version: 1;
  swarm_id: string;
  member_id: string;
  branch_name: string;
  worktree_path: string;
  base_commit: string;
  created_at: string;
};

export function worktreeReceiptPath(repoRoot: string, swarmId: string, memberId: string): string {
  const safeSwarm = swarmId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeMember = memberId.replace(/[^a-z0-9_-]/g, '_');
  return join(repoRoot, '.x-swarm', 'runtime', 'wt-receipts', `${safeSwarm}__${safeMember}.json`);
}

function writeWorktreeReceipt(repoRoot: string, receipt: WorktreeReceipt): void {
  try {
    const dir = join(repoRoot, '.x-swarm', 'runtime', 'wt-receipts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(worktreeReceiptPath(repoRoot, receipt.swarm_id, receipt.member_id), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  } catch { /* Best-effort ownership receipt; never break checkout creation. */ }
}

function readWorktreeReceipt(repoRoot: string, swarmId: string, memberId: string): WorktreeReceipt | null {
  try {
    const file = worktreeReceiptPath(repoRoot, swarmId, memberId);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1 || info.size > 16384) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (
      parsed?.version === 1
      && parsed?.swarm_id === swarmId
      && parsed?.member_id === memberId
      && typeof parsed?.branch_name === 'string'
      && typeof parsed?.worktree_path === 'string'
      && typeof parsed?.base_commit === 'string'
    ) {
      return parsed as WorktreeReceipt;
    }
    return null;
  } catch {
    return null;
  }
}

function removeWorktreeReceipt(repoRoot: string, swarmId: string, memberId: string): void {
  try { rmSync(worktreeReceiptPath(repoRoot, swarmId, memberId), { force: true }); } catch { /* ignore */ }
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
  removeWorktreeReceipt(realpathSync(repoRoot), swarmId, memberId);
}

function execGitAllowExit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', ['-C', cwd, '--literal-pathspecs', ...args], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (!error) {
        resolvePromise({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        return;
      }
      const code = typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
        ? Number((error as { code: number }).code)
        : null;
      if (code !== null) {
        resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        return;
      }
      rejectPromise(error);
    });
  });
}

function normalizeScopePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isWithinOwnedPaths(relPath: string, ownedPaths: readonly string[]): boolean {
  const norm = normalizeScopePath(relPath);
  return ownedPaths.some(raw => {
    const scope = normalizeScopePath(raw);
    if (!scope || scope === '.') return true;
    return norm === scope || norm.startsWith(`${scope}/`);
  });
}

function parseMergeTreeConflicts(stdout: string): string[] {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length <= 1) return [];
  const files = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('CONFLICT ') || line.startsWith('Auto-merging ')) continue;
    files.add(line);
  }
  return [...files];
}

export type MergeStrategy = 'merge' | 'squash';

export type WorktreePreflightResult = {
  swarm_id: string;
  member_id: string;
  branch_name: string;
  worktree_path: string | null;
  target_branch: string | null;
  target_head: string | null;
  worker_head: string | null;
  commits_ahead: number;
  already_merged: boolean;
  main_clean: boolean;
  worktree_clean: boolean;
  preflight_supported: boolean;
  has_conflicts: boolean;
  conflict_files: string[];
  changed_files: string[];
  out_of_scope_files: string[];
  can_merge: boolean;
  reasons: string[];
  confirmation_tokens: { merge: string; squash: string } | null;
};

function computeMergeToken(params: {
  repoRoot: string;
  swarmId: string;
  memberId: string;
  targetHead: string;
  workerHead: string;
  strategy: MergeStrategy;
}): string {
  return createHash('sha256')
    .update([params.repoRoot, params.swarmId, params.memberId, params.targetHead, params.workerHead, params.strategy].join('\0'))
    .digest('hex')
    .slice(0, 32);
}

export async function preflightWorktreeMerge(params: {
  repoRoot: string;
  swarmId: string;
  memberId: string;
  worktreePath?: string | null;
  branchName: string;
  baseCommit: string;
  ownedPaths?: string[];
}): Promise<WorktreePreflightResult> {
  const root = realpathSync(params.repoRoot);
  const reasons: string[] = [];
  const base: WorktreePreflightResult = {
    swarm_id: params.swarmId,
    member_id: params.memberId,
    branch_name: params.branchName,
    worktree_path: params.worktreePath ?? null,
    target_branch: null,
    target_head: null,
    worker_head: null,
    commits_ahead: 0,
    already_merged: false,
    main_clean: false,
    worktree_clean: false,
    preflight_supported: true,
    has_conflicts: false,
    conflict_files: [],
    changed_files: [],
    out_of_scope_files: [],
    can_merge: false,
    reasons,
    confirmation_tokens: null,
  };

  const sym = await execGitAllowExit(root, ['symbolic-ref', '-q', 'HEAD']);
  if (sym.code !== 0 || !sym.stdout.trim()) {
    reasons.push('主仓库处于 detached HEAD，请先切换到目标分支');
    return base;
  }
  const targetRef = sym.stdout.trim();
  if (targetRef.startsWith('refs/heads/x-swarm/')) {
    reasons.push(`当前分支 ${targetRef} 为临时 Worker 分支，请先切换到目标分支`);
    return base;
  }
  base.target_branch = targetRef.replace(/^refs\/heads\//, '');

  const targetHeadRes = await execGitAllowExit(root, ['rev-parse', '--verify', targetRef]);
  const workerHeadRes = await execGitAllowExit(root, ['rev-parse', '--verify', `refs/heads/${params.branchName}`]);
  if (targetHeadRes.code !== 0 || workerHeadRes.code !== 0) {
    reasons.push(`分支引用不存在：${params.branchName}`);
    return base;
  }
  const targetHead = targetHeadRes.stdout.trim();
  const workerHead = workerHeadRes.stdout.trim();
  base.target_head = targetHead;
  base.worker_head = workerHead;

  const mainStatus = await execGitAllowExit(root, ['status', '--porcelain', '--untracked-files=all', '-z']);
  const mainDirtyEntries: string[] = [];
  if (mainStatus.code === 0 && mainStatus.stdout) {
    const entries = mainStatus.stdout.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      if (/[RC]/.test(entry.slice(0, 2))) i++;
      // Ignore pure untracked .x-swarm/ state files so repos without .x-swarm/ in .gitignore can preflight cleanly.
      if (entry.startsWith('?? .x-swarm/')) continue;
      mainDirtyEntries.push(entry);
    }
  }
  base.main_clean = mainStatus.code === 0 && mainDirtyEntries.length === 0;
  if (!base.main_clean) reasons.push('主工作区存在未提交改动或未跟踪文件');

  if (params.worktreePath && existsSync(params.worktreePath)) {
    const wtStatus = await execGitAllowExit(params.worktreePath, ['status', '--porcelain', '--untracked-files=all']);
    base.worktree_clean = wtStatus.code === 0 && !wtStatus.stdout.trim();
    if (!base.worktree_clean) reasons.push('Worker Worktree 存在未提交改动或未跟踪文件');
  } else {
    base.worktree_clean = true;
  }

  const countRes = await execGitAllowExit(root, ['rev-list', '--count', `${targetHead}..${workerHead}`]);
  base.commits_ahead = countRes.code === 0 ? Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0) : 0;

  const ancestorRes = await execGitAllowExit(root, ['merge-base', '--is-ancestor', workerHead, targetHead]);
  base.already_merged = ancestorRes.code === 0;
  if (base.already_merged) {
    reasons.push('该分支已合入目标分支，无需重复合入');
  }

  const changedRes = await execGitAllowExit(root, ['diff', '--no-renames', '--name-only', '-z', params.baseCommit, workerHead]);
  if (changedRes.code === 0) {
    base.changed_files = changedRes.stdout.split('\0').filter(Boolean);
  }
  if (params.ownedPaths?.length) {
    base.out_of_scope_files = base.changed_files.filter(f => !isWithinOwnedPaths(f, params.ownedPaths!));
  }

  if (!base.already_merged && base.commits_ahead > 0) {
    const mergeTree = await execGitAllowExit(root, ['merge-tree', '--write-tree', '--name-only', targetHead, workerHead]);
    if (mergeTree.code === 0) {
      base.has_conflicts = false;
      base.conflict_files = [];
    } else if (mergeTree.code === 1) {
      base.has_conflicts = true;
      base.conflict_files = parseMergeTreeConflicts(mergeTree.stdout);
      reasons.push(`存在 ${base.conflict_files.length || '若干'} 处合并冲突`);
    } else if (/unknown option|usage:\s*git merge-tree/i.test(mergeTree.stderr)) {
      base.preflight_supported = false;
      reasons.push('当前 Git 版本不支持 git merge-tree --write-tree（需 Git 2.38+）');
    } else {
      base.preflight_supported = false;
      reasons.push(`冲突预检失败：${(mergeTree.stderr || mergeTree.stdout).trim().slice(0, 200)}`);
    }
  }

  base.can_merge = base.main_clean
    && base.worktree_clean
    && base.preflight_supported
    && !base.has_conflicts
    && !base.already_merged
    && base.commits_ahead > 0;

  if (base.can_merge) {
    base.confirmation_tokens = {
      merge: computeMergeToken({ repoRoot: root, swarmId: params.swarmId, memberId: params.memberId, targetHead, workerHead, strategy: 'merge' }),
      squash: computeMergeToken({ repoRoot: root, swarmId: params.swarmId, memberId: params.memberId, targetHead, workerHead, strategy: 'squash' }),
    };
  }
  return base;
}

const inProcessMergeLocks = new Map<string, Promise<unknown>>();

function isAlivePid(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function withRepoMergeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessMergeLocks.get(repoRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(r => { release = r; });
  inProcessMergeLocks.set(repoRoot, prev.then(() => current));
  await prev;

  const lockDir = join(repoRoot, '.x-swarm', 'runtime');
  const lockFile = join(lockDir, 'merge.lock');
  let acquired = false;
  try {
    mkdirSync(lockDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        acquired = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
          if (typeof parsed?.pid === 'number' && !isAlivePid(parsed.pid)) {
            rmSync(lockFile, { force: true });
            continue;
          }
        } catch {
          rmSync(lockFile, { force: true });
          continue;
        }
        throw new Error('Another merge operation is currently in progress');
      }
    }
    return await fn();
  } finally {
    if (acquired) {
      try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
    }
    release();
    if (inProcessMergeLocks.get(repoRoot) === current) inProcessMergeLocks.delete(repoRoot);
  }
}

export type WorktreeMergeResult = {
  outcome: 'merged' | 'failed';
  strategy: MergeStrategy;
  branch_name: string;
  target_branch: string | null;
  new_head: string | null;
  error: string | null;
  preflight: WorktreePreflightResult;
};

export async function mergeWorktreeBranch(params: {
  repoRoot: string;
  swarmId: string;
  memberId: string;
  worktreePath?: string | null;
  branchName: string;
  baseCommit: string;
  strategy: MergeStrategy;
  confirmationToken: string;
  ownedPaths?: string[];
}): Promise<WorktreeMergeResult> {
  const root = realpathSync(params.repoRoot);
  return withRepoMergeLock(root, async () => {
    const preflight = await preflightWorktreeMerge(params);
    const expected = preflight.confirmation_tokens?.[params.strategy];
    if (!preflight.can_merge || !expected) {
      return {
        outcome: 'failed',
        strategy: params.strategy,
        branch_name: params.branchName,
        target_branch: preflight.target_branch,
        new_head: null,
        error: preflight.reasons.join('；') || '预检未通过，已拒绝合入',
        preflight,
      };
    }
    if (params.confirmationToken !== expected) {
      return {
        outcome: 'failed',
        strategy: params.strategy,
        branch_name: params.branchName,
        target_branch: preflight.target_branch,
        new_head: null,
        error: '确认令牌已过期（主分支或 Worktree HEAD 已变化），请重新执行冲突预检',
        preflight,
      };
    }

    if (params.strategy === 'merge') {
      const merged = await execGitAllowExit(root, [
        'merge', '--no-ff', params.branchName, '-m', `Merge x-swarm ${params.memberId} (${params.swarmId})`,
      ], 30_000);
      if (merged.code !== 0) {
        await execGitAllowExit(root, ['merge', '--abort']).catch(() => undefined);
        return {
          outcome: 'failed',
          strategy: params.strategy,
          branch_name: params.branchName,
          target_branch: preflight.target_branch,
          new_head: null,
          error: (merged.stderr || merged.stdout).trim().slice(0, 400) || 'git merge 失败',
          preflight,
        };
      }
    } else {
      const squashed = await execGitAllowExit(root, ['merge', '--squash', params.branchName], 30_000);
      if (squashed.code !== 0) {
        await execGitAllowExit(root, ['reset', '--merge']).catch(() => undefined);
        return {
          outcome: 'failed',
          strategy: params.strategy,
          branch_name: params.branchName,
          target_branch: preflight.target_branch,
          new_head: null,
          error: (squashed.stderr || squashed.stdout).trim().slice(0, 400) || 'git merge --squash 失败',
          preflight,
        };
      }
      const committed = await execGitAllowExit(root, [
        'commit', '-m', `Squash merge x-swarm ${params.memberId} (${params.swarmId})`,
      ], 30_000);
      if (committed.code !== 0) {
        await execGitAllowExit(root, ['reset', '--merge']).catch(() => undefined);
        return {
          outcome: 'failed',
          strategy: params.strategy,
          branch_name: params.branchName,
          target_branch: preflight.target_branch,
          new_head: null,
          error: (committed.stderr || committed.stdout).trim().slice(0, 400) || 'git commit 失败',
          preflight,
        };
      }
    }

    const headRes = await execGitAllowExit(root, ['rev-parse', 'HEAD']);
    return {
      outcome: 'merged',
      strategy: params.strategy,
      branch_name: params.branchName,
      target_branch: preflight.target_branch,
      new_head: headRes.code === 0 ? headRes.stdout.trim() : null,
      error: null,
      preflight,
    };
  });
}

function readDbWorktreeBindings(repoRoot: string): {
  activeBranches: Set<string>;
  activePaths: Set<string>;
  inactiveSwarms: Map<string, string>; // swarmId -> base_commit
} {
  const activeBranches = new Set<string>();
  const activePaths = new Set<string>();
  const inactiveSwarms = new Map<string, string>();
  const dbPath = join(repoRoot, '.x-swarm', 'board.db');
  const info = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1) return { activeBranches, activePaths, inactiveSwarms };
  const wal = existsSync(`${dbPath}-wal`);
  if (wal && !existsSync(`${dbPath}-shm`)) return { activeBranches, activePaths, inactiveSwarms };
  const db = new DatabaseSync(wal ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const swarms = db.prepare('SELECT id, status, base_commit FROM swarms').all() as Array<Record<string, unknown>>;
    const activeIds = new Set<string>();
    for (const s of swarms) {
      const id = String(s.id);
      if (s.status === 'ACTIVE') activeIds.add(id);
      else inactiveSwarms.set(id, String(s.base_commit ?? ''));
    }
    const members = db.prepare('SELECT swarm_id, worktree_path, branch_name FROM members').all() as Array<Record<string, unknown>>;
    for (const m of members) {
      if (!activeIds.has(String(m.swarm_id))) continue;
      if (typeof m.branch_name === 'string' && m.branch_name) activeBranches.add(m.branch_name);
      if (typeof m.worktree_path === 'string' && m.worktree_path) activePaths.add(resolve(m.worktree_path));
    }
  } catch { /* Ignore unreadable or legacy DB; receipt-only safety still applies. */ }
  finally { db.close(); }
  return { activeBranches, activePaths, inactiveSwarms };
}

function isMemberRunPidLive(repoRoot: string, swarmId: string, memberId: string): boolean {
  const file = join(repoRoot, '.x-swarm', 'runtime', memberId, 'run.pid');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size > 4096) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.swarm_id !== swarmId) return false;
    return typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 && isAlivePid(parsed.pid);
  } catch {
    return true;
  }
}

export type WorktreeGcEntry = {
  path: string;
  branch: string;
  swarm_id: string | null;
  member_id: string | null;
  reason?: string;
};

export type WorktreeGcResult = {
  removed: WorktreeGcEntry[];
  skipped: WorktreeGcEntry[];
};

export async function gcStaleWorktrees(repoRoot: string): Promise<WorktreeGcResult> {
  const root = realpathSync(repoRoot);
  const wtParent = join(root, '.x-swarm', 'wt');
  const removed: WorktreeGcEntry[] = [];
  const skipped: WorktreeGcEntry[] = [];
  const bindings = readDbWorktreeBindings(root);
  const sym = await execGitAllowExit(root, ['symbolic-ref', '-q', 'HEAD']);
  const targetRef = sym.code === 0 ? sym.stdout.trim() : 'HEAD';

  const candidates = new Map<string, { path: string; branch: string; swarmId: string | null; memberId: string | null }>();
  const listRes = await execGitAllowExit(root, ['worktree', 'list', '--porcelain', '-z']);
  if (listRes.code === 0) {
    for (const block of listRes.stdout.split('\0\0')) {
      if (!block) continue;
      const fields = block.split('\0');
      const wtField = fields.find(f => f.startsWith('worktree '));
      const brField = fields.find(f => f.startsWith('branch refs/heads/x-swarm/'));
      if (!wtField || !brField) continue;
      const path = resolve(wtField.slice('worktree '.length));
      if (!path.startsWith(wtParent + '/')) continue;
      const branch = brField.slice('branch refs/heads/'.length);
      const parts = branch.split('/');
      if (parts.length !== 3) continue;
      candidates.set(branch, { path, branch, swarmId: parts[1], memberId: parts[2] });
    }
  }

  // Also include orphan receipt files whose worktree directory still exists.
  const receiptsDir = join(root, '.x-swarm', 'runtime', 'wt-receipts');
  if (existsSync(receiptsDir)) {
    for (const name of readdirSync(receiptsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(receiptsDir, name), 'utf8'));
        const branch = String(parsed?.branch_name ?? '');
        const wtPath = resolve(String(parsed?.worktree_path ?? ''));
        if (!branch.startsWith('x-swarm/') || !wtPath.startsWith(wtParent + '/') || candidates.has(branch)) continue;
        const parts = branch.split('/');
        if (parts.length === 3) {
          candidates.set(branch, { path: wtPath, branch, swarmId: parts[1], memberId: parts[2] });
        }
      } catch { /* ignore corrupted receipt */ }
    }
  }

  for (const cand of candidates.values()) {
    const entry: WorktreeGcEntry = { path: cand.path, branch: cand.branch, swarm_id: cand.swarmId, member_id: cand.memberId };
    if (bindings.activeBranches.has(cand.branch) || bindings.activePaths.has(cand.path)) {
      skipped.push({ ...entry, reason: '仍被 ACTIVE Swarm 成员引用' });
      continue;
    }
    if (cand.swarmId && cand.memberId && isMemberRunPidLive(root, cand.swarmId, cand.memberId)) {
      skipped.push({ ...entry, reason: '关联进程仍在运行' });
      continue;
    }
    const receipt = cand.swarmId && cand.memberId ? readWorktreeReceipt(root, cand.swarmId, cand.memberId) : null;
    const baseCommit = receipt?.base_commit ?? (cand.swarmId ? bindings.inactiveSwarms.get(cand.swarmId) : null) ?? null;
    if (!receipt && !(cand.swarmId && bindings.inactiveSwarms.has(cand.swarmId))) {
      skipped.push({ ...entry, reason: '缺少插件创建收据且非已完结记录' });
      continue;
    }

    if (existsSync(cand.path)) {
      const wtStatus = await execGitAllowExit(cand.path, ['status', '--porcelain', '--untracked-files=all']);
      if (wtStatus.code !== 0 || wtStatus.stdout.trim()) {
        skipped.push({ ...entry, reason: 'Worktree 存在未提交改动或未跟踪文件' });
        continue;
      }
    }

    const tipRes = await execGitAllowExit(root, ['rev-parse', '--verify', `refs/heads/${cand.branch}`]);
    if (tipRes.code !== 0) {
      if (existsSync(cand.path)) {
        skipped.push({ ...entry, reason: '分支已不存在但目录仍保留，请人工核查' });
      } else if (cand.swarmId && cand.memberId) {
        removeWorktreeReceipt(root, cand.swarmId, cand.memberId);
      }
      continue;
    }
    const tip = tipRes.stdout.trim();
    const isAncestor = (await execGitAllowExit(root, ['merge-base', '--is-ancestor', tip, targetRef])).code === 0;
    let patchEquivalent = false;
    if (!isAncestor && baseCommit) {
      const filesRes = await execGitAllowExit(root, ['diff', '--no-renames', '--name-only', '-z', baseCommit, tip]);
      const files = filesRes.code === 0 ? filesRes.stdout.split('\0').filter(Boolean) : [];
      if (files.length > 0) {
        const cherry = await execGitAllowExit(root, ['cherry', targetRef, tip]);
        const diffCheck = await execGitAllowExit(root, ['diff', '--name-only', targetRef, tip, '--', ...files]);
        const mergesCheck = await execGitAllowExit(root, ['rev-list', '-1', '--merges', `${targetRef}..${tip}`]);
        patchEquivalent = cherry.code === 0 && !/^\+/m.test(cherry.stdout)
          && diffCheck.code === 0 && !diffCheck.stdout.trim()
          && mergesCheck.code === 0 && !mergesCheck.stdout.trim();
      }
    }
    if (!isAncestor && !patchEquivalent) {
      skipped.push({ ...entry, reason: '分支改动尚未合入当前目标分支' });
      continue;
    }

    try {
      await cleanupWorktree(root, cand.path, cand.branch);
      removed.push(entry);
    } catch (err) {
      skipped.push({ ...entry, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { removed, skipped };
}
