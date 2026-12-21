import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const ALLOW = { decision: 'allow' };
const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const ALLOWED_XSWARM_PREFIXES = ['artifacts/', 'runtime/', 'wake/'];
const MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SWARM_ID_RE = /^[a-zA-Z0-9_-]+$/;

const stat = path => lstatSync(path, { throwIfNoEntry: false });

function normalizePosix(p) {
  return p.split(sep).join('/').replace(/\/+/g, '/').replace(/^\.\//, '');
}

function canonicalPath(inputPath) {
  const abs = resolve(inputPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    tail.unshift(cursor.slice(parent === sep ? parent.length : parent.length + 1));
    cursor = parent;
  }
  let base;
  try { base = realpathSync(cursor); } catch { base = cursor; }
  return tail.length ? join(base, ...tail) : base;
}

function extractTargetPath(args, cwd) {
  if (!args || typeof args !== 'object') return null;
  const raw = args.Path ?? args.path ?? args.file_path ?? args.TargetFile ?? args.AbsolutePath;
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return null;
  const trimmed = raw.trim();
  if (isAbsolute(trimmed)) return canonicalPath(trimmed);
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  return canonicalPath(resolve(cwd, trimmed));
}

function findOwnerRepo(targetPath) {
  const parts = normalizePosix(targetPath).split('/');
  const wtIdx = parts.lastIndexOf('wt');
  if (wtIdx > 0 && parts[wtIdx - 1] === '.x-swarm') {
    const prefix = parts.slice(0, wtIdx - 1).join('/') || '/';
    const repoRoot = canonicalPath(prefix);
    const dbPath = join(repoRoot, '.x-swarm', 'board.db');
    if (stat(dbPath)?.isFile()) {
      const rest = parts.slice(wtIdx + 1);
      if (rest.length >= 3 && SWARM_ID_RE.test(rest[0]) && MEMBER_ID_RE.test(rest[1])) {
        return {
          repoRoot,
          dbPath,
          inWorktree: true,
          worktreeSwarmId: rest[0],
          memberId: rest[1],
          relPath: rest.slice(2).join('/'),
        };
      }
      if (rest.length >= 2 && MEMBER_ID_RE.test(rest[0])) {
        return {
          repoRoot,
          dbPath,
          inWorktree: true,
          worktreeSwarmId: null,
          memberId: rest[0],
          relPath: rest.slice(1).join('/'),
        };
      }
    }
  }

  for (let dir = dirname(targetPath); ; dir = dirname(dir)) {
    const local = join(dir, '.x-swarm');
    const dbPath = join(local, 'board.db');
    if (stat(local)?.isDirectory() && stat(dbPath)?.isFile()) {
      return {
        repoRoot: canonicalPath(dir),
        dbPath,
        inWorktree: false,
        worktreeSwarmId: null,
        memberId: null,
        relPath: normalizePosix(relative(canonicalPath(dir), targetPath)),
      };
    }
    if (existsSync(join(dir, '.git'))) return null;
    if (dirname(dir) === dir) return null;
  }
}

function readActiveSwarm(dbPath) {
  const wal = existsSync(`${dbPath}-wal`);
  if (wal && !existsSync(`${dbPath}-shm`)) return null;
  const info = stat(dbPath);
  if (!info?.isFile() || info.nlink !== 1) return null;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const uri = wal ? dbPath : `file:${dbPath.split('/').map(encodeURIComponent).join('/')}?immutable=1`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const swarm = db.prepare(`SELECT id, status, repo_root FROM swarms
      ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
    if (!swarm || swarm.status !== 'ACTIVE') return null;
    return {
      id: String(swarm.id),
      repo_root: String(swarm.repo_root ?? ''),
    };
  } finally {
    db.close();
  }
}

function readOwnedPaths(repoRoot, memberId) {
  const planPath = join(repoRoot, '.x-swarm', 'plan.json');
  const info = stat(planPath);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 65536) return null;
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8'));
    const entry = parsed?.task_meta?.[memberId];
    const owned = entry?.owned_paths;
    if (!Array.isArray(owned) || owned.length === 0) return null;
    const clean = owned
      .filter(v => typeof v === 'string' && v.trim())
      .map(v => normalizePosix(v.trim()).replace(/\/+$/, ''));
    return clean.length > 0 ? clean : null;
  } catch {
    return null;
  }
}

function matchesOwnedPath(relPath, ownedPaths) {
  const norm = normalizePosix(relPath).replace(/\/+$/, '');
  return ownedPaths.some(scope => {
    if (!scope || scope === '.') return true;
    return norm === scope || norm.startsWith(`${scope}/`);
  });
}

function isAllowedXSwarmPath(relPath) {
  if (relPath === '.x-swarm/plan.json') return true;
  if (!relPath.startsWith('.x-swarm/')) return false;
  const inner = relPath.slice('.x-swarm/'.length);
  return ALLOWED_XSWARM_PREFIXES.some(prefix => inner.startsWith(prefix));
}

function evaluate(payload) {
  if (!payload || typeof payload !== 'object') return ALLOW;
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return ALLOW;
  const toolName = String(toolCall.name ?? '').toLowerCase();
  if (!WRITE_TOOLS.has(toolName)) return ALLOW;

  const targetPath = extractTargetPath(toolCall.args, payload.cwd);
  if (!targetPath) return ALLOW;

  const owner = findOwnerRepo(targetPath);
  if (!owner) return ALLOW;

  const relFromRepo = normalizePosix(relative(owner.repoRoot, targetPath));
  if (!relFromRepo || relFromRepo === '..' || relFromRepo.startsWith('../') || isAbsolute(relFromRepo)) {
    return ALLOW;
  }

  if (!owner.inWorktree && isAllowedXSwarmPath(relFromRepo)) {
    return ALLOW;
  }

  const swarm = readActiveSwarm(owner.dbPath);
  if (!swarm || (swarm.repo_root && canonicalPath(swarm.repo_root) !== owner.repoRoot)) return ALLOW;

  if (owner.inWorktree) {
    const ownedPaths = readOwnedPaths(owner.repoRoot, owner.memberId);
    if (!ownedPaths || matchesOwnedPath(owner.relPath, ownedPaths)) return ALLOW;
    return {
      decision: 'force_ask',
      reason: `[x-swarm Write-Scope Guard] 文件 ${owner.relPath} 超出成员 ${owner.memberId} 在 plan.json 中声明的 owned_paths（${ownedPaths.join(', ')}）；请确认越界修改或联系主控调整分工。`,
    };
  }

  return {
    decision: 'force_ask',
    reason: `[x-swarm Coordinator Guard] 当前仓库存在活跃 Swarm (${swarm.id})。按 Gatekeeper 规则，主控不直接修改业务文件（${relFromRepo}），请通过 swarm_dispatch 派发给拥有独立 Worktree 的 Worker；若确需人工特批主控直改，请确认放行。`,
  };
}

let decision = ALLOW;
try {
  const raw = readFileSync(0, 'utf8');
  if (raw.length <= 1024 * 1024) {
    decision = evaluate(JSON.parse(raw));
  }
} catch (error) {
  console.error(`[x-swarm PreToolUse Guard] 无法检查，放行：${error?.code ?? error?.name ?? 'error'}`);
}
console.log(JSON.stringify(decision));
