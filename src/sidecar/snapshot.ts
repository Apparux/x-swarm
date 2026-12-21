import { closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { z } from '../vendor/zod.mjs';
import {
  addMember, appendEvent, archiveSwarm, BoardError, cleanupArchivedSwarms, DEFAULT_BREAKER_LIMIT, extractMentions,
  getFinalAuditApprovalState, getMember, getSwarmBreakerLimits, immediate, listMemberIds, listSwarms, now,
  removeMember, requireActive, summarizeSwarmUsage, switchMember, type SwarmUsageSummary, type ToolContext,
} from '../db/board.ts';
import { readLastRunRecord, readMemberActivity, statActivityRev, statLastRunRev } from '../drivers/activity.ts';
import { diagnoseDriverError, formatFriendlyError, isErrorDiagnosis } from '../drivers/diagnostics.ts';
import { readMemberTranscript, type TranscriptKind } from '../drivers/transcript.ts';
import { schemas } from '../mcp/tools.ts';
import { profileIdPattern, readRoleDefaults, resolveMemberAgent, resolveProfileAgent } from '../orchestrator/defaults.ts';
import { driverSchema, effortSchema, memberIdPattern, modeSchema, refineDriverEffort } from '../orchestrator/preset.ts';
import { readWakeHealth, type WakeHealth } from '../orchestrator/wake-queue.ts';

export type Selection = { roots: string[]; swarmId?: string };
type Row = Record<string, SQLOutputValue>;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const statBig = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true });
const statSig = (info: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint } | undefined) =>
  info ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : '0';
const invalid = (message: string) => new BoardError('INVALID_ARGUMENT', message);

export type MemberLastError = {
  code: string;
  category: string;
  source: string;
  source_label: string;
  summary: string;
  suggestion: string;
  retryable: boolean;
  finished_at: string | null;
  raw_excerpt: string;
};

export type AttentionItem = {
  id: string;
  severity: 'error' | 'warn' | 'info';
  title: string;
  detail: string;
  target_tab?: number;
  target_member?: string;
};

export type ScopeConflict = {
  path_a: string;
  path_b: string;
  members: [string, string];
};

type SnapshotView = {
  empty: false;
  reason: null;
  repo_root: string;
  version: string;
  swarm: Row;
  members: Array<Row & { activity: ReturnType<typeof readMemberActivity>; last_error: MemberLastError | null }>;
  plan: {
    status: string;
    error: string | null;
    updated_at: string | null;
    data: ReturnType<typeof planSchema.parse> | null;
    scope_conflicts: ScopeConflict[];
    dag_warnings: string[];
  };
  counts: Record<string, SQLOutputValue | number>;
  stage: { current: string; pre_audit_approved: boolean; final_audit_approved: boolean; open_worktrees: number };
  circuit_breaker: { limit: number; halted: boolean; halted_reason: SQLOutputValue; stages: Array<{ stage: string; rounds: SQLOutputValue[]; accept_fix_rounds: number; limit: number; remaining_rounds: number; approved: boolean }> };
  usage: SwarmUsageSummary;
  wake_health: WakeHealth;
  attention: AttentionItem[];
  swarms: ReturnType<typeof listSwarms>;
};

type CachedProbe = {
  dbFsSig: string;
  empty: boolean;
  reason: string | null;
  repo_root: string;
  id: string | null;
  isLatest: boolean;
  prefix: string;
  workingIds: string[];
  errorIds: string[];
  planFsSig: string;
  planRev: string;
  activityRev: string;
  errorRev: string;
  version: string;
  snapshot: SnapshotView | null;
};

function readMemberLastError(repoRoot: string, swarmId: string, memberId: string, driver: string): MemberLastError | null {
  const rec = readLastRunRecord(repoRoot, swarmId, memberId);
  if (!rec || rec.ok || !rec.error) return null;
  const persistedDiag = rec.error.details?.diagnosis;
  const recordDriver = typeof rec.error.details?.driver === 'string' ? rec.error.details.driver : driver;
  const diag = isErrorDiagnosis(persistedDiag)
    ? persistedDiag
    : diagnoseDriverError(rec.error.message, {
        driver: recordDriver,
        memberId,
        code: rec.error.code,
        timeoutMs: rec.timeout_ms > 0 ? rec.timeout_ms : null,
      });
  return {
    code: rec.error.code,
    category: diag.category,
    source: diag.source,
    source_label: diag.source_label,
    summary: diag.summary,
    suggestion: diag.suggestion,
    retryable: diag.retryable,
    finished_at: Number.isFinite(rec.finished_at) ? new Date(rec.finished_at).toISOString() : null,
    raw_excerpt: diag.raw_excerpt,
  };
}
const probeCache = new Map<string, CachedProbe>();

function boardError(e: unknown) {
  if (e instanceof BoardError) return e;
  const code = (e as { errcode?: number })?.errcode;
  if (code === 5 || code === 6 || (e instanceof Error && /database is locked|database table is locked/i.test(e.message))) {
    return new BoardError('DATABASE_BUSY', 'Board is busy, please retry');
  }
  return e;
}

// Resolve again on every probe: a workspace can acquire its first board while the pane is open.
function locate(roots: string[], write = false) {
  let first: string | null = null;
  for (const path of roots) {
    if (!isAbsolute(path) || path.includes('\0') || path.split('/').includes('..')) throw invalid('Invalid workspace path');
    if (!stat(path)) continue;
    const root = realpathSync(path);
    if (!stat(root)?.isDirectory()) continue;
    first ??= root;
    const git = stat(join(root, '.git')), dir = join(root, '.x-swarm');
    if (!(git?.isDirectory() || git?.isFile()) || !stat(dir)?.isDirectory()) continue;
    const file = join(dir, 'board.db'), plan = join(dir, 'plan.json');
    const board = statBig(file);
    if (!board?.isFile() || board.nlink !== 1n) continue;
    const wal = statBig(file + '-wal'), shm = statBig(file + '-shm'), journal = statBig(file + '-journal');
    if ([wal, shm, journal].some(s => s && (!s.isFile() || s.nlink !== 1n))) throw invalid('Unsafe SQLite file');
    // A read-only SQLite connection can still create a missing WAL index. Wait for the writer.
    if (!write && wal && !shm) continue;
    const dbFsSig = `${statSig(board)}|${statSig(wal)}|${statSig(shm)}`;
    return { root, file, plan, wal, dbFsSig };
  }
  return { root: first, file: null, plan: '', wal: undefined, dbFsSig: '' };
}

const text = z.string(), member = text.regex(memberIdPattern);
const relPathSchema = z.string().min(1).max(240).refine(value => {
  if (value.trim() !== value) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) return false;
  const parts = value.replace(/\\/g, '/').split('/');
  return !parts.some(seg => seg === '..' || seg === '');
}, 'Expected workspace-relative path');
const taskMetaSchema = z.strictObject({
  blocked_by: z.array(member).max(32).optional(),
  owned_paths: z.array(relPathSchema).max(64).optional(),
  artifact_paths: z.array(relPathSchema).max(8).optional(),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked']).optional(),
});
const planSchema = z.strictObject({
  goal: z.strictObject({ title: text, line: text.optional() }),
  tasks: z.record(member, text),
  threads: z.array(z.strictObject({ id: text, title: text, goal: text.optional(), tasks: z.array(member) })).min(1).max(6),
  task_meta: z.record(member, taskMetaSchema).optional(),
});

function normalizeScope(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function analyzePlan(data: ReturnType<typeof planSchema.parse> | null): { scope_conflicts: ScopeConflict[]; dag_warnings: string[] } {
  const scope_conflicts: ScopeConflict[] = [];
  const dag_warnings: string[] = [];
  if (!data?.task_meta) return { scope_conflicts, dag_warnings };
  const entries = Object.entries(data.task_meta);
  const known = new Set([...Object.keys(data.tasks), ...entries.map(([k]) => k)]);

  for (let i = 0; i < entries.length; i++) {
    const [mA, metaA] = entries[i];
    const pathsA = (metaA.owned_paths ?? []).map(normalizeScope).filter(Boolean);
    for (let j = i + 1; j < entries.length; j++) {
      const [mB, metaB] = entries[j];
      const pathsB = (metaB.owned_paths ?? []).map(normalizeScope).filter(Boolean);
      for (const a of pathsA) {
        for (const b of pathsB) {
          if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
            scope_conflicts.push({ path_a: a, path_b: b, members: [mA, mB] });
          }
        }
      }
    }
  }

  for (const [mId, meta] of entries) {
    for (const dep of meta.blocked_by ?? []) {
      if (dep === mId) dag_warnings.push(`${mId} 不能依赖自身`);
      else if (!known.has(dep)) dag_warnings.push(`${mId} 依赖的成员 ${dep} 未在 plan.json 中声明`);
    }
  }

  // Cycle detection via DFS coloring (0=unvisited, 1=visiting, 2=done).
  const color = new Map<string, number>();
  const dfs = (node: string): boolean => {
    const c = color.get(node) ?? 0;
    if (c === 1) return true;
    if (c === 2) return false;
    color.set(node, 1);
    for (const dep of data.task_meta?.[node]?.blocked_by ?? []) {
      if (dfs(dep)) return true;
    }
    color.set(node, 2);
    return false;
  };
  for (const [mId] of entries) {
    if ((color.get(mId) ?? 0) === 0 && dfs(mId)) {
      dag_warnings.push(`检测到 blocked_by 循环依赖（涉及 ${mId}）`);
      break;
    }
  }
  return { scope_conflicts, dag_warnings };
}

const missing = {
  status: 'missing', error: null, updated_at: null, data: null, raw: null,
  scope_conflicts: [] as ScopeConflict[], dag_warnings: [] as string[],
};
function readPlan(path: string, createdAt: number) {
  let raw = null, updated_at = null;
  try {
    const info = stat(path);
    if (!info || (Number.isFinite(createdAt) && info.mtimeMs < createdAt)) return missing;
    if (!info.isFile() || info.nlink !== 1) throw invalid('Unsafe plan');
    updated_at = info.mtime.toISOString();
    const bytes = Buffer.alloc(65537);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let n = 0;
    try { for (let k; n < bytes.length && (k = readSync(fd, bytes, n, bytes.length - n, null));) n += k; }
    finally { closeSync(fd); }
    if (n > 65536) return { ...missing, updated_at, status: 'too_large', error: 'plan.json exceeds 64 KiB' };
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n));
    const data = planSchema.parse(JSON.parse(raw));
    const { scope_conflicts, dag_warnings } = analyzePlan(data);
    return { status: 'ok', error: null, updated_at, raw, data, scope_conflicts, dag_warnings };
  } catch { return { status: 'invalid', error: 'Invalid plan.json', updated_at, raw, data: null, scope_conflicts: [], dag_warnings: [] }; }
}

const latest = 'ORDER BY updated_at DESC, rowid DESC LIMIT 1';
const revision = `SELECT id, repo_root, status, updated_at, (SELECT id FROM swarms ${latest}) latest_id,
  (SELECT max(id) FROM board_events WHERE swarm_id=s.id) event_id,
  (SELECT count(*) FROM board_events WHERE swarm_id=s.id AND blind_locked=1) locked,
  (SELECT max(id) FROM audit_verdicts WHERE swarm_id=s.id) verdict_id,
  (SELECT max(updated_at) FROM members WHERE swarm_id=s.id) members_rev,
  (SELECT group_concat(status || (worktree_path IS NOT NULL) || (branch_name IS NOT NULL), ',' ORDER BY rowid)
    FROM members WHERE swarm_id=s.id) bindings,
  (SELECT group_concat(member_id, ',' ORDER BY rowid)
    FROM members WHERE swarm_id=s.id AND status='working') working_ids,
  (SELECT group_concat(member_id, ',' ORDER BY rowid)
    FROM members WHERE swarm_id=s.id AND status='error') error_ids FROM swarms s`;

export function readView({ roots, swarmId }: Selection, view: 'snapshot' | 'version' | 'messages' | 'raw' = 'snapshot',
                         params = new URLSearchParams()) {
  const after = Number(params.get('after_id') ?? 0), limit = Number(params.get('limit') ?? 200);
  if (view === 'messages' && (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)) {
    throw invalid('Invalid cursor or limit');
  }
  const { root: repo_root, file, plan, wal, dbFsSig } = locate(roots);
  const empty = (reason: string) => {
    const base = { empty: true, reason, repo_root, version: 'empty', swarm_id: null };
    if (view === 'messages') return { ...base, events: [], verdicts: [], blind_groups: [], next_after_id: after, truncated: false };
    if (view === 'raw') return { ...base, tables: null, plan: missing, truncated: false };
    return { empty: true, reason, repo_root, version: 'empty', swarm: null, stage: null, members: [], circuit_breaker: null,
      counts: { events: 0, verdicts: 0, blind_locked: 0, working: 0 }, plan: { status: 'missing', error: null, updated_at: null, data: null }, swarms: [] };
  };
  if (!file) return empty(repo_root ? 'NO_BOARD' : 'NO_WORKSPACE');
  const cacheKey = `${repo_root}\0${swarmId ?? ''}`;
  const cached = probeCache.get(cacheKey);
  if (cached && cached.dbFsSig === dbFsSig && (view === 'version' || view === 'snapshot')) {
    if (cached.empty) return empty(cached.reason ?? 'NO_SWARM');
    const planInfo = cached.isLatest ? statBig(plan) : undefined;
    const planFsSig = statSig(planInfo);
    const activityRev = statActivityRev(repo_root!, cached.workingIds);
    const errorRev = statLastRunRev(repo_root!, cached.errorIds);
    if (planFsSig === cached.planFsSig && activityRev === cached.activityRev && errorRev === cached.errorRev) {
      if (view === 'version') return { empty: false, reason: null, repo_root, version: cached.version };
      if (cached.snapshot) return cached.snapshot;
    } else if (view === 'version') {
      const planRev = planInfo ? `${Number(planInfo.mtimeNs) / 1e6}:${planInfo.size}:${planInfo.ino}` : 'missing:0:0';
      const version = `${cached.prefix}:${activityRev}:${errorRev}:${planRev}`;
      cached.planFsSig = planFsSig;
      cached.planRev = planRev;
      cached.activityRev = activityRev;
      cached.errorRev = errorRev;
      cached.version = version;
      cached.snapshot = null;
      return { empty: false, reason: null, repo_root, version };
    }
  }
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = swarmId === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(swarmId);
    if (!rev || rev.repo_root !== repo_root) {
      if (probeCache.size > 32) probeCache.clear();
      probeCache.set(cacheKey, {
        dbFsSig, empty: true, reason: 'NO_SWARM', repo_root: repo_root!, id: null, isLatest: false,
        prefix: '', workingIds: [], errorIds: [], planFsSig: '0', planRev: 'missing:0:0', activityRev: '0', errorRev: '0', version: 'empty', snapshot: null,
      });
      return empty('NO_SWARM');
    }
    const id = String(rev.id), isLatest = rev.latest_id === rev.id;
    let planRev = 'missing:0:0';
    let planFsSig = '0';
    try {
      const info = isLatest ? statBig(plan) : undefined;
      if (info) {
        planFsSig = statSig(info);
        planRev = `${Number(info.mtimeNs) / 1e6}:${info.size}:${info.ino}`;
      }
    } catch { planRev = 'invalid:0:0'; }
    const membersRev = [rev.updated_at, rev.locked, rev.members_rev, rev.bindings].join('/');
    const workingIds = typeof rev.working_ids === 'string' && rev.working_ids ? rev.working_ids.split(',') : [];
    const errorIds = typeof rev.error_ids === 'string' && rev.error_ids ? rev.error_ids.split(',') : [];
    const activityRev = statActivityRev(repo_root!, workingIds);
    const errorRev = statLastRunRev(repo_root!, errorIds);
    const prefix = [id, rev.status, rev.event_id ?? 0, rev.verdict_id ?? 0, membersRev].join(':');
    const version = `${prefix}:${activityRev}:${errorRev}:${planRev}`;
    const base = { empty: false as const, reason: null, repo_root: repo_root!, version };
    const entry: CachedProbe = {
      dbFsSig, empty: false, reason: null, repo_root: repo_root!, id, isLatest,
      prefix, workingIds, errorIds, planFsSig, planRev, activityRev, errorRev, version,
      snapshot: cached && cached.version === version ? cached.snapshot : null,
    };
    if (probeCache.size > 32) probeCache.clear();
    probeCache.set(cacheKey, entry);
    if (view === 'version') return base;
    if (view === 'messages') return { empty: false, repo_root, swarm_id: id, version, ...messages(db, id, params, after, limit) };
    const swarm = db.prepare('SELECT * FROM swarms WHERE id=?').get(id)!;
    const { raw, ...overview } = isLatest ? readPlan(plan, Date.parse(String(swarm.created_at))) : missing;
    if (view === 'raw') {
      const events = db.prepare('SELECT * FROM board_events WHERE swarm_id=? ORDER BY id DESC LIMIT 501').all(id);
      for (const row of events) if (row.blind_locked) row.payload_json = JSON.stringify({ locked: true, content_bytes: decode(row).content_bytes });
      return { empty: false, repo_root, swarm_id: id, tables: { swarm, board_events: events.slice(0, 500),
        members: db.prepare('SELECT * FROM members WHERE swarm_id=? ORDER BY rowid').all(id),
        audit_verdicts: db.prepare('SELECT * FROM audit_verdicts WHERE swarm_id=? ORDER BY id').all(id) },
        truncated: events.length > 500, plan: { status: overview.status, raw, error: overview.error } };
    }
    const rawMembers = db.prepare(`SELECT member_id, role, driver, model, effort, mode, status, session_id,
      worktree_path, branch_name, updated_at FROM members WHERE swarm_id=? ORDER BY rowid`).all(id) as Row[];
    const members = rawMembers.map(m => ({
      ...m,
      activity: m.status === 'working' ? readMemberActivity(repo_root!, id, String(m.member_id)) : null,
      last_error: m.status === 'error' ? readMemberLastError(repo_root!, id, String(m.member_id), String(m.driver)) : null,
    })) as Array<Row & { activity: ReturnType<typeof readMemberActivity>; last_error: MemberLastError | null }>;
    const counts = db.prepare(`SELECT (SELECT count(*) FROM board_events WHERE swarm_id=?) events,
      (SELECT count(*) FROM audit_verdicts WHERE swarm_id=?) verdicts`).get(id, id);
    const prog = progress(db, id, swarm, members.filter(m => m.worktree_path !== null).length);
    const usage = summarizeSwarmUsage(db, id, typeof swarm.config_json === 'string' ? swarm.config_json : null);
    const wake_health = readWakeHealth({ repoRoot: repo_root!, swarmId: id });
    const attention = buildAttention({ swarm, members, stage: prog.stage, circuit_breaker: prog.circuit_breaker, plan: overview, usage });
    const swarms = listSwarms(db, { includeArchived: true, limit: 30 }).filter(s => s.repo_root === repo_root);
    const snap: SnapshotView = { ...base, repo_root: repo_root!, swarm, members, plan: overview,
      counts: { ...(counts as Row), blind_locked: rev.locked, working: members.filter(m => m.status === 'working').length },
      ...prog, usage, wake_health, attention, swarms };
    entry.snapshot = snap;
    return snap;
  } catch (e) {
    if (e instanceof Error && e.message === 'no such table: swarms') return empty('NO_SWARM');
    throw boardError(e);
  } finally { db.close(); }
}

function progress(db: DatabaseSync, id: string, swarm: Row, open_worktrees: number) {
  const approval = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
    FROM audit_verdicts WHERE swarm_id = ? AND stage = ?
      AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
    ORDER BY id DESC LIMIT 1`);
  const pre = Number(approval.get(id, 'PRE_AUDIT')?.approval_id ?? 0);
  const pre_audit_approved = pre > 0;
  const final_audit_approved = getFinalAuditApprovalState(db, id, pre).approved;
  const seen = new Set(db.prepare(`SELECT stage FROM board_events WHERE swarm_id=? UNION
    SELECT stage FROM audit_verdicts WHERE swarm_id=? UNION SELECT 'DESIGN_BLIND' FROM board_events
    WHERE swarm_id=? AND event_type='blind_draft'`).all(id, id, id).map(r => r.stage));
  const current = swarm.status === 'COMPLETED' ? 'COMPLETED' : final_audit_approved ? 'READY_TO_FINISH'
    : seen.has('FINAL_AUDIT') ? 'FINAL_AUDIT' : pre_audit_approved || seen.has('EXECUTION') || open_worktrees ? 'EXECUTION'
    : seen.has('PRE_AUDIT') ? 'PRE_AUDIT' : seen.has('DESIGN_BLIND') ? 'DESIGN_BLIND' : 'INIT';
  const limits = getSwarmBreakerLimits(typeof swarm.config_json === 'string' ? swarm.config_json : null);
  const fixes = db.prepare(`SELECT DISTINCT round FROM audit_verdicts WHERE swarm_id=? AND stage=? AND verdict='ACCEPT_FIX' ORDER BY round`);
  const stages = (['PRE_AUDIT', 'FINAL_AUDIT'] as const).map(stage => {
    const rounds = fixes.all(id, stage).map(r => r.round);
    const stageLimit = limits[stage];
    return {
      stage,
      rounds,
      accept_fix_rounds: rounds.length,
      limit: stageLimit,
      remaining_rounds: Math.max(0, stageLimit - rounds.length),
      approved: stage === 'PRE_AUDIT' ? pre_audit_approved : final_audit_approved,
    };
  });
  const limit = limits.PRE_AUDIT === limits.FINAL_AUDIT ? limits.PRE_AUDIT : DEFAULT_BREAKER_LIMIT;
  return { stage: { current, pre_audit_approved, final_audit_approved, open_worktrees },
    circuit_breaker: { limit, halted: swarm.status === 'HALTED', halted_reason: swarm.halted_reason, stages } };
}

// Redact before either serialization or grouping, including metadata and malformed locked payloads.
function decode(row: Row) {
  let payload;
  try { payload = JSON.parse(String(row.payload_json)); } catch { payload = null; }
  if (!row.blind_locked) return payload ?? {};
  const content_bytes = typeof payload?.content === 'string' ? Buffer.byteLength(payload.content) : 0;
  return { locked: true, blind_group: row.blind_group, content_bytes };
}

function messages(db: DatabaseSync, id: string, params: URLSearchParams, after: number, limit: number) {
  const stage = params.get('stage'), type = params.get('event_type');
  const rows = db.prepare(`SELECT id, sender_id, target_id, event_type, stage, round, blind_group, blind_locked, payload_json, created_at
    FROM board_events WHERE swarm_id=? AND id>? AND (? IS NULL OR stage=?) AND (? IS NULL OR event_type=?) ORDER BY id LIMIT ?`)
    .all(id, after, stage, stage, type, type, limit + 1);
  const events = rows.slice(0, limit).map(row => {
    const { payload_json, ...event } = row;
    return { ...event, payload: decode(row), id: row.id };
  });
  const verdicts = db.prepare(`SELECT id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref, created_at
    FROM audit_verdicts WHERE swarm_id=? AND (? IS NULL OR stage=?) ORDER BY id`).all(id, stage, stage);
  const workers = db.prepare("SELECT member_id FROM members WHERE swarm_id=? AND role='worker' ORDER BY rowid").all(id).map(m => m.member_id);
  const groups = new Map<string, Row[]>();
  for (const row of db.prepare(`SELECT * FROM board_events WHERE swarm_id=? AND event_type IN ('blind_draft','blind_revealed') ORDER BY id`).iterate(id)) {
    const key = String(row.blind_group);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const blind_groups = Array.from(groups, ([blind_group, group]) => {
    const reveal = group.findLast(r => r.event_type === 'blind_revealed');
    const drafts = group.filter(r => r.event_type === 'blind_draft').map(row => {
      const payload = decode(row), locked = Boolean(row.blind_locked), content = locked ? null : payload.content;
      return { event_id: row.id, sender_id: row.sender_id, locked, content, created_at: row.created_at,
        content_bytes: locked ? payload.content_bytes : Buffer.byteLength(String(content ?? '')) };
    });
    return { blind_group, stage: group[0].stage, round: group[0].round, drafts, locked: !reveal,
      submitted_members: drafts.map(d => d.sender_id), expected_members: reveal ? decode(reveal).expected_members : workers,
      revealed_at: reveal?.created_at ?? null };
  }).filter(g => !stage || stage === g.stage);
  return { events, verdicts, blind_groups, truncated: rows.length > limit, next_after_id: events.at(-1)?.id ?? after };
}

function withWritableSwarm<T>(input: unknown, fn: (ctx: ToolContext) => T) {
  const { repo_root, swarm_id } = z.object({ repo_root: text, swarm_id: text.optional() }).parse(input);
  const { root, file } = locate([repo_root], true);
  if (!file) throw new BoardError('UNKNOWN_SWARM', 'Missing board or repository');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    return immediate(db, () => {
      const swarmId = swarm_id ?? db.prepare(`SELECT id FROM swarms ${latest}`).get()?.id;
      if (typeof swarmId !== 'string') throw new BoardError('UNKNOWN_SWARM', 'No swarm');
      if (requireActive(db, swarmId).repo_root !== root) throw invalid('Mismatched repository');
      if (getMember(db, swarmId, 'coordinator').role !== 'coordinator') {
        throw new BoardError('FORBIDDEN_ROLE', 'Mismatched coordinator binding');
      }
      return { root, result: fn({ db, swarmId, callerId: 'coordinator' }) };
    });
  } catch (e) {
    if (e instanceof Error && e.message === 'no such table: swarms') throw new BoardError('UNKNOWN_SWARM', 'No swarm');
    throw boardError(e);
  } finally { db.close(); }
}

const switchMemberInput = z.object({
  member_id: text.trim().min(1),
  profile_id: z.string().trim().regex(profileIdPattern).nullish(),
  driver: driverSchema.optional(),
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
}).superRefine((value, ctx) => {
  if (!value.profile_id && !value.driver) {
    ctx.addIssue({ code: 'custom', path: ['driver'], message: 'Either driver or profile_id is required' });
    return;
  }
  if (value.driver) refineDriverEffort({ driver: value.driver, model: value.model, effort: value.effort }, ctx);
});

export function switchSwarmMember(input: unknown) {
  const parsed = switchMemberInput.parse(input);
  return withWritableSwarm(input, ctx => {
    let switchArgs: { member_id: string; driver: import('../drivers/types.ts').DriverName; model?: string | null; effort?: import('../drivers/types.ts').EffortLevel | null };
    if (parsed.profile_id) {
      const current = getMember(ctx.db, ctx.swarmId, parsed.member_id);
      const resolved = resolveProfileAgent(readRoleDefaults().defaults, current.role, parsed.profile_id, {
        driver: parsed.driver,
        model: parsed.model,
        effort: parsed.effort,
      });
      switchArgs = { member_id: parsed.member_id, driver: resolved.driver, model: resolved.model, effort: resolved.effort };
    } else {
      switchArgs = { member_id: parsed.member_id, driver: parsed.driver!, model: parsed.model, effort: parsed.effort };
    }
    const result = switchMember(ctx, switchArgs);
    const notice = result.member_id === 'coordinator'
      ? '已更新主控配置（台账已同步；可点“由指定主控执行”或运行 coordinator CLI 直接以该厂商领队）'
      : null;
    return { ...result, notice };
  });
}

const addMemberInput = z.object({
  member_id: text.trim().regex(memberIdPattern),
  role: z.enum(['worker', 'verifier']),
  profile_id: z.string().trim().regex(profileIdPattern).nullish(),
  driver: driverSchema.optional(),
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
  mode: modeSchema.optional(),
}).superRefine(refineDriverEffort);

export function addSwarmMember(input: unknown) {
  const parsed = addMemberInput.parse(input);
  return withWritableSwarm(input, ctx => {
    const roleCount = Number(ctx.db.prepare('SELECT count(*) n FROM members WHERE swarm_id = ? AND role = ?').get(ctx.swarmId, parsed.role)?.n ?? 0);
    const agent = resolveMemberAgent(readRoleDefaults().defaults, parsed, roleCount);
    return addMember(ctx, { member_id: parsed.member_id, role: parsed.role, mode: parsed.mode, ...agent });
  });
}

export function summarizeWorkspaces(roots: string[]) {
  const out: Array<{
    repo_root: string;
    name: string;
    swarm_id: string | null;
    status: string | null;
    goal: string | null;
    updated_at: string | null;
    active: boolean;
  }> = [];
  const seen = new Set<string>();
  for (const raw of roots) {
    try {
      const located = locate([raw]);
      if (!located.root || !located.file || seen.has(located.root)) continue;
      seen.add(located.root);
      const db = new DatabaseSync(located.wal ? located.file : `${pathToFileURL(located.file).href}?immutable=1`, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 200; BEGIN');
        const row = db.prepare(`SELECT id, goal, status, updated_at, repo_root FROM swarms ${latest}`).get();
        if (!row || row.repo_root !== located.root) continue;
        out.push({
          repo_root: located.root,
          name: located.root.split('/').pop() || located.root,
          swarm_id: String(row.id),
          status: String(row.status),
          goal: String(row.goal ?? ''),
          updated_at: String(row.updated_at ?? ''),
          active: row.status === 'ACTIVE',
        });
      } catch {
        /* Ignore unreadable or uninitialized boards. */
      } finally {
        db.close();
      }
    } catch {
      /* Ignore invalid roots. */
    }
  }
  out.sort((a, b) => Number(b.active) - Number(a.active) || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
  return out;
}

function buildAttention(params: {
  swarm: Row;
  members: Array<Row & { last_error: MemberLastError | null }>;
  stage: SnapshotView['stage'];
  circuit_breaker: SnapshotView['circuit_breaker'];
  plan: SnapshotView['plan'];
  usage: SwarmUsageSummary;
}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const { swarm, members, stage, circuit_breaker, plan, usage } = params;
  const swarmId = String(swarm.id);
  if (circuit_breaker.halted) {
    items.push({
      id: `halted:${swarmId}`,
      severity: 'error',
      title: 'Swarm 已触发熔断暂停',
      detail: String(circuit_breaker.halted_reason ?? '达到阶段 ACCEPT_FIX 上限，请人工拍板'),
      target_tab: 0,
    });
  }
  for (const m of members) {
    if (m.status !== 'error') continue;
    const memberId = String(m.member_id);
    items.push({
      id: `member_error:${swarmId}:${memberId}:${m.last_error?.finished_at ?? 'err'}`,
      severity: 'error',
      title: `成员 ${memberId} 执行异常`,
      detail: m.last_error?.summary || '执行异常中断，请查看成员详情与重试建议',
      target_tab: 2,
      target_member: memberId,
    });
  }
  if (plan.scope_conflicts.length > 0) {
    items.push({
      id: `scope_conflict:${swarmId}:${plan.scope_conflicts.length}`,
      severity: 'warn',
      title: `检测到 ${plan.scope_conflicts.length} 处 owned_paths 写域重叠`,
      detail: plan.scope_conflicts.slice(0, 3).map(c => `${c.members[0]} ↔ ${c.members[1]} (${c.path_a})`).join('；'),
      target_tab: 0,
    });
  }
  if (plan.dag_warnings.length > 0) {
    items.push({
      id: `dag_warn:${swarmId}:${plan.dag_warnings.length}`,
      severity: 'warn',
      title: 'plan.json 依赖图告警',
      detail: plan.dag_warnings.slice(0, 2).join('；'),
      target_tab: 0,
    });
  }
  if (usage.budget.tokens_exceeded || usage.budget.cost_exceeded) {
    items.push({
      id: `budget:${swarmId}:${usage.budget.tokens_exceeded ? 'tok' : ''}:${usage.budget.cost_exceeded ? 'usd' : ''}`,
      severity: 'warn',
      title: '已超出预算上限提醒',
      detail: `已用 ${usage.total_tokens} tokens${usage.cost_usd !== null ? ` / $${usage.cost_usd.toFixed(4)}` : ''}`,
      target_tab: 0,
    });
  }
  if (stage.current === 'READY_TO_FINISH' && swarm.status === 'ACTIVE') {
    items.push({
      id: `ready_finish:${swarmId}`,
      severity: 'info',
      title: '两阶段审计已放行，待合入并完成收尾',
      detail: stage.open_worktrees > 0 ? `仍有 ${stage.open_worktrees} 个 Worktree 待确认合入并执行 swarm_finish` : '请核对回归结果并调用 swarm_finish',
      target_tab: stage.open_worktrees > 0 ? 4 : 0,
    });
  }
  return items;
}

export function listRepoSwarms({ roots }: Selection, includeArchived = false) {
  const { root: repo_root, file, wal } = locate(roots);
  if (!file) return { empty: true, repo_root, swarms: [] as ReturnType<typeof listSwarms> };
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    return { empty: false, repo_root, swarms: listSwarms(db, { includeArchived }) };
  } catch (e) {
    if (e instanceof Error && e.message === 'no such table: swarms') return { empty: true, repo_root, swarms: [] };
    throw boardError(e);
  } finally { db.close(); }
}

function invalidateProbeCache(repoRoot: string) {
  for (const key of probeCache.keys()) {
    if (key.startsWith(`${repoRoot}\0`)) probeCache.delete(key);
  }
}

export function archiveRepoSwarm(input: unknown) {
  const parsed = z.object({ repo_root: text, swarm_id: text, archived: z.boolean().default(true) }).parse(input);
  const { root, file } = locate([parsed.repo_root], true);
  if (!file || !root) throw new BoardError('UNKNOWN_SWARM', 'Missing board or repository');
  const db = openExistingBoardDb(file);
  try {
    const res = archiveSwarm(db, parsed.swarm_id, parsed.archived);
    invalidateProbeCache(root);
    return { root, result: res };
  } catch (e) {
    throw boardError(e);
  } finally { db.close(); }
}

export async function cleanupRepoSwarms(input: unknown) {
  const parsed = z.object({ repo_root: text }).parse(input);
  const { root, file } = locate([parsed.repo_root], true);
  if (!file || !root) throw new BoardError('UNKNOWN_SWARM', 'Missing board or repository');
  const { gcStaleWorktrees } = await import('../orchestrator/worktree.ts');
  const gc = await gcStaleWorktrees(root);
  const db = openExistingBoardDb(file);
  try {
    const cleaned = cleanupArchivedSwarms(db);
    invalidateProbeCache(root);
    return { root, result: { ...cleaned, gc } };
  } catch (e) {
    throw boardError(e);
  } finally { db.close(); }
}

export function readTranscriptView({ roots, swarmId }: Selection, params = new URLSearchParams()) {
  const memberId = params.get('member_id')?.trim() ?? '';
  if (!memberIdPattern.test(memberId)) throw invalid('Invalid member_id');
  const limitRaw = params.get('limit');
  const limit = limitRaw ? Number(limitRaw) : 60;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid('Invalid limit');
  const afterRaw = params.get('after_index');
  const beforeRaw = params.get('before_index');
  const kindRaw = params.get('kind');
  const validKinds = new Set(['system', 'thinking', 'tool_call', 'tool_result', 'assistant', 'error']);
  const kind = kindRaw && validKinds.has(kindRaw) ? (kindRaw as TranscriptKind) : undefined;
  const tail = params.get('tail') !== '0';

  const { root: repo_root, file, wal } = locate(roots);
  if (!file || !repo_root) return { empty: true, repo_root, swarm_id: null, member_id: memberId, entries: [], total: 0, next_after_index: -1, has_more: false };
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  let id: string | null = null;
  let blindLocked = false;
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = swarmId === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(swarmId);
    if (!rev || rev.repo_root !== repo_root) return { empty: true, repo_root, swarm_id: null, member_id: memberId, entries: [], total: 0, next_after_index: -1, has_more: false };
    id = String(rev.id);
    const blindRow = db.prepare(`SELECT 1 FROM board_events WHERE swarm_id = ? AND sender_id = ? AND event_type = 'blind_draft' AND blind_locked = 1 LIMIT 1`).get(id, memberId);
    blindLocked = Boolean(blindRow);
  } finally { db.close(); }

  if (blindLocked) {
    return {
      empty: false, repo_root, swarm_id: id, member_id: memberId, blind_redacted: true,
      entries: [{ idx: 0, ts: new Date().toISOString(), run_id: '', kind: 'system', title: 'Blind locked', text: '该成员存在未开牌盲思草案，开牌前已脱敏隐藏执行流。' }],
      total: 1, next_after_index: 0, has_more: false,
    };
  }
  const res = readMemberTranscript(repo_root, id!, memberId, {
    afterIndex: afterRaw !== null ? Number(afterRaw) : undefined,
    beforeIndex: beforeRaw !== null ? Number(beforeRaw) : undefined,
    tail,
    limit,
    kind,
  });
  return { empty: false, repo_root, swarm_id: id, member_id: memberId, blind_redacted: false, ...res };
}

function readMemberOwnedPathsFromPlan(repoRoot: string, memberId: string): string[] | undefined {
  try {
    const planPath = join(repoRoot, '.x-swarm', 'plan.json');
    const info = stat(planPath);
    if (!info?.isFile() || info.nlink !== 1 || info.size > 65536) return undefined;
    const parsed = JSON.parse(readFileSync(planPath, 'utf8'));
    const raw = parsed?.task_meta?.[memberId]?.owned_paths;
    if (!Array.isArray(raw)) return undefined;
    return raw.filter((x: unknown): x is string => typeof x === 'string' && Boolean(x.trim()));
  } catch {
    return undefined;
  }
}

export async function preflightSwarmWorktree(input: unknown) {
  const parsed = z.object({ repo_root: text, swarm_id: text.optional(), member_id: text.regex(memberIdPattern) }).parse(input);
  const { root, file, wal } = locate([parsed.repo_root]);
  if (!file || !root) throw new BoardError('UNKNOWN_SWARM', 'Missing board or repository');
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  let swarmId: string, baseCommit: string, wtPath: string | null, branchName: string;
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = parsed.swarm_id === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(parsed.swarm_id);
    if (!rev || rev.repo_root !== root) throw new BoardError('UNKNOWN_SWARM', 'No swarm');
    swarmId = String(rev.id);
    const swarmRow = db.prepare('SELECT base_commit FROM swarms WHERE id = ?').get(swarmId)!;
    baseCommit = String(swarmRow.base_commit);
    const memberRow = getMember(db, swarmId, parsed.member_id);
    if (!memberRow.branch_name) throw new BoardError('NO_WORKTREE', `Member ${parsed.member_id} has no bound worktree branch`);
    wtPath = memberRow.worktree_path;
    branchName = memberRow.branch_name;
  } finally { db.close(); }
  const { preflightWorktreeMerge } = await import('../orchestrator/worktree.ts');
  const result = await preflightWorktreeMerge({
    repoRoot: root,
    swarmId,
    memberId: parsed.member_id,
    worktreePath: wtPath,
    branchName,
    baseCommit,
    ownedPaths: readMemberOwnedPathsFromPlan(root, parsed.member_id),
  });
  return { root, result };
}

export async function mergeSwarmWorktree(input: unknown) {
  const parsed = z.object({
    repo_root: text,
    swarm_id: text.optional(),
    member_id: text.regex(memberIdPattern),
    strategy: z.enum(['merge', 'squash']),
    confirmation_token: text,
  }).parse(input);
  const { root, file } = locate([parsed.repo_root], true);
  if (!file || !root) throw new BoardError('UNKNOWN_SWARM', 'Missing board or repository');
  const db = new DatabaseSync(file, { readOnly: true });
  let swarmId: string, baseCommit: string, wtPath: string | null, branchName: string;
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = parsed.swarm_id === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(parsed.swarm_id);
    if (!rev || rev.repo_root !== root) throw new BoardError('UNKNOWN_SWARM', 'No swarm');
    swarmId = String(rev.id);
    const swarmRow = db.prepare('SELECT base_commit FROM swarms WHERE id = ?').get(swarmId)!;
    baseCommit = String(swarmRow.base_commit);
    const memberRow = getMember(db, swarmId, parsed.member_id);
    if (!memberRow.branch_name) throw new BoardError('NO_WORKTREE', `Member ${parsed.member_id} has no bound worktree branch`);
    wtPath = memberRow.worktree_path;
    branchName = memberRow.branch_name;
  } finally { db.close(); }
  const { mergeWorktreeBranch } = await import('../orchestrator/worktree.ts');
  const result = await mergeWorktreeBranch({
    repoRoot: root,
    swarmId,
    memberId: parsed.member_id,
    worktreePath: wtPath,
    branchName,
    baseCommit,
    strategy: parsed.strategy,
    confirmationToken: parsed.confirmation_token,
    ownedPaths: readMemberOwnedPathsFromPlan(root, parsed.member_id),
  });
  return { root, result };
}

export async function gcSwarmWorktrees(input: unknown) {
  const parsed = z.object({ repo_root: text }).parse(input);
  const raw = parsed.repo_root.trim();
  if (!isAbsolute(raw) || raw.includes('\0') || raw.split('/').includes('..')) {
    throw invalid('Invalid workspace path');
  }
  let root: string;
  try {
    root = realpathSync(raw);
  } catch {
    throw invalid('Repository directory not found');
  }
  const gitMarker = stat(join(root, '.git'));
  if (!stat(root)?.isDirectory() || !(gitMarker?.isDirectory() || gitMarker?.isFile())) {
    throw invalid('Expected a Git repository root');
  }
  const { gcStaleWorktrees } = await import('../orchestrator/worktree.ts');
  return { root, result: await gcStaleWorktrees(root) };
}

export function removeSwarmMember(input: unknown) {
  const { member_id } = z.object({ member_id: text.trim().min(1) }).parse(input);
  return withWritableSwarm(input, ctx => removeMember(ctx, member_id));
}

function summarizeDiff(diff: string) {
  let files = 0, added = 0, removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) files++;
    else if (line.startsWith('+') && !line.startsWith('+++ ')) added++;
    else if (line.startsWith('-') && !line.startsWith('--- ')) removed++;
  }
  return { files, added, removed };
}

export async function readDiffs({ roots, swarmId }: Selection, params = new URLSearchParams()) {
  const maxBytes = Number(params.get('max_bytes') ?? 65536);
  const targetMember = params.get('member_id')?.trim() || null;
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 262144) {
    throw invalid('Invalid max_bytes');
  }
  if (targetMember && !memberIdPattern.test(targetMember)) throw invalid('Invalid member_id');
  const { root: repo_root, file, wal } = locate(roots);
  if (!file) return { empty: true, reason: repo_root ? 'NO_BOARD' : 'NO_WORKSPACE', repo_root, swarm_id: null, base_commit: null, diffs: [] };

  let swarm: Row | undefined;
  let rows: Row[] = [];
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = swarmId === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(swarmId);
    if (!rev || rev.repo_root !== repo_root) return { empty: true, reason: 'NO_SWARM', repo_root, swarm_id: null, base_commit: null, diffs: [] };
    const id = String(rev.id);
    swarm = db.prepare('SELECT id, base_commit, status FROM swarms WHERE id=?').get(id);
    rows = db.prepare(`SELECT member_id, role, driver, model, effort, mode, status, worktree_path, branch_name
      FROM members WHERE swarm_id=? AND worktree_path IS NOT NULL
      AND (? IS NULL OR member_id=?) ORDER BY rowid`).all(id, targetMember, targetMember);
  } catch (e) {
    if (e instanceof Error && e.message === 'no such table: swarms') {
      return { empty: true, reason: 'NO_SWARM', repo_root, swarm_id: null, base_commit: null, diffs: [] };
    }
    throw boardError(e);
  } finally { db.close(); }

  const id = String(swarm!.id);
  const baseCommit = String(swarm!.base_commit);
  const wtParent = join(repo_root!, '.x-swarm', 'wt');
  const { getWorktreeDiff, listWorktreeCommits } = rows.length ? await import('../orchestrator/worktree.ts') : { getWorktreeDiff: null, listWorktreeCommits: null };
  const diffs = await Promise.all(rows.map(async m => {
    const memberId = String(m.member_id);
    const wtPath = String(m.worktree_path);
    const allowed = [join(wtParent, id, memberId), join(wtParent, memberId)];
    let error: string | null = null;
    try {
      const info = stat(wtPath);
      const real = info?.isDirectory() ? realpathSync(wtPath) : null;
      if (!real || !allowed.includes(real)) {
        throw new Error('Worktree missing or outside managed directory');
      }
      const [diffRes, commits] = await Promise.all([
        getWorktreeDiff!(real, baseCommit, maxBytes),
        listWorktreeCommits!(real, baseCommit),
      ]);
      return {
        member_id: memberId,
        driver: String(m.driver),
        branch_name: m.branch_name ? String(m.branch_name) : null,
        worktree_path: wtPath,
        status: String(m.status),
        commits,
        diff: diffRes.diff,
        untracked_files: diffRes.untrackedFiles,
        truncated: diffRes.truncated,
        total_bytes: diffRes.totalBytes,
        stats: summarizeDiff(diffRes.diff),
        error: null,
      };
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      return {
        member_id: memberId,
        driver: String(m.driver),
        branch_name: m.branch_name ? String(m.branch_name) : null,
        worktree_path: wtPath,
        status: String(m.status),
        commits: [] as string[],
        diff: '',
        untracked_files: [] as string[],
        truncated: false,
        total_bytes: 0,
        stats: { files: 0, added: 0, removed: 0 },
        error,
      };
    }
  }));
  return { empty: false, reason: null, repo_root, swarm_id: String(swarm!.id), base_commit: baseCommit, diffs };
}

const backgroundTasks = new Set<Promise<void>>();

function trackBackground(task: Promise<void>) {
  backgroundTasks.add(task);
  void task.finally(() => backgroundTasks.delete(task));
}

export async function shutdownBackgroundTasks(graceMs = 1500): Promise<void> {
  if (!backgroundTasks.size) return;
  try {
    const { terminateActiveChildren } = await import('../drivers/spawn.ts');
    await terminateActiveChildren(graceMs);
  } catch { /* ignore */ }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...backgroundTasks]),
    new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); timer.unref?.(); }),
  ]);
  if (timer) clearTimeout(timer);
}

// Open an existing board.db without creating directories/tables or switching journal_mode (CR-01).
function openExistingBoardDb(dbPath: string) {
  const info = stat(dbPath);
  if (!info?.isFile() || info.nlink !== 1) throw new BoardError('UNKNOWN_SWARM', 'Missing board database');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const boardPostInput = z.object({
  content: z.string().trim().min(1).refine(v => Buffer.byteLength(v, 'utf8') <= 65536, '正文超过 64 KiB'),
  stage: z.string().trim().min(1).default('default'),
  round: z.int().min(1).default(1),
  target_id: z.string().trim().min(1).optional(),
  wake: z.boolean().default(true),
  include_coordinator: z.boolean().default(false),
});

export function postBoardMessage(input: unknown, onWakeUpdate?: (root: string) => void) {
  const parsed = boardPostInput.parse(input);
  const { root, result } = withWritableSwarm(input, ctx => {
    const memberIds = listMemberIds(ctx.db, ctx.swarmId);
    if (parsed.target_id && !memberIds.includes(parsed.target_id)) {
      throw new BoardError('UNKNOWN_MEMBER', `No such member: ${parsed.target_id}`);
    }
    const mentions = extractMentions(parsed.content, memberIds, 'user', parsed.target_id);
    const payload = mentions.length ? { content: parsed.content, mentions } : { content: parsed.content };
    const ev = appendEvent({ ...ctx, callerId: 'user' }, 'message', payload, {
      target_id: parsed.target_id ?? (mentions.length === 1 ? mentions[0] : undefined),
      stage: parsed.stage,
      round: parsed.round,
    });
    const wakeTargets = parsed.wake
      ? mentions.filter(id => {
          const m = getMember(ctx.db, ctx.swarmId, id);
          return m.status !== 'working' && (m.role !== 'coordinator' || parsed.include_coordinator);
        })
      : [];
    return {
      swarm_id: ctx.swarmId,
      event_id: Number(ev.event_id),
      created_at: ev.created_at,
      mentions,
      waking: wakeTargets,
    };
  });

  if (result.waking.length > 0) {
    const dbPath = join(root, '.x-swarm', 'board.db');
    trackBackground((async () => {
      let db: DatabaseSync | null = null;
      try {
        const { wakeMentionedMembers } = await import('../orchestrator/runner.ts');
        db = openExistingBoardDb(dbPath);
        await wakeMentionedMembers(db, result.swarm_id, result.event_id, {
          keepWorktree: true,
          includeCoordinator: parsed.include_coordinator,
          wakeMentions: true,
        });
      } catch (error) {
        if (db?.isOpen) {
          try {
            const diag = diagnoseDriverError(error, { memberId: 'coordinator' });
            immediate(db, () => {
              appendEvent({ db: db!, swarmId: result.swarm_id, callerId: 'system' }, 'message', {
                content: `@mention 自动唤醒失败：\n${formatFriendlyError(diag)}`,
                metadata: { action: 'mention_wake_error', event_id: result.event_id, diagnosis: diag },
              }, { stage: parsed.stage, round: parsed.round });
            });
          } catch { /* ignore */ }
        }
      } finally {
        try { if (db?.isOpen) db.close(); } catch { /* ignore */ }
        try { onWakeUpdate?.(root); } catch { /* ignore */ }
      }
    })());
  }
  return { root, result };
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function assertCoordinatorIdle(db: DatabaseSync, repoRoot: string) {
  const rows = db.prepare(`SELECT m.swarm_id FROM members m
    JOIN swarms s ON s.id = m.swarm_id
    WHERE m.member_id = 'coordinator' AND m.status = 'working' AND s.status = 'ACTIVE'`).all();
  if (!rows.length) return;
  const file = join(repoRoot, '.x-swarm', 'runtime', 'coordinator', 'run.pid');
  let deadSwarmId: string | null = null;
  try {
    const info = stat(file);
    if (info?.isFile() && info.nlink === 1) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
          && parsed.pid !== process.pid && typeof parsed?.swarm_id === 'string' && !isProcessAlive(parsed.pid)) {
        deadSwarmId = parsed.swarm_id;
      }
    }
  } catch { /* Treat unreadable pid file conservatively as busy. */ }
  let stillBusy = false;
  for (const row of rows) {
    const sid = String(row.swarm_id);
    if (deadSwarmId && sid === deadSwarmId) {
      db.prepare(`UPDATE members SET status = 'error', updated_at = ${now}
        WHERE swarm_id = ? AND member_id = 'coordinator' AND status = 'working'`).run(sid);
      try { rmSync(file, { force: true }); } catch { /* ignore */ }
    } else {
      stillBusy = true;
    }
  }
  if (stillBusy) throw new BoardError('MEMBER_BUSY', 'coordinator is working');
}

const coordinatorRunInput = z.object({
  instruction: z.string().trim().min(1).optional(),
  resume: z.boolean().default(true),
  mode: z.enum(['readonly', 'verify']).default('verify'),
});

export function triggerCoordinatorTurn(input: unknown, onUpdate?: (root: string) => void) {
  const parsed = coordinatorRunInput.parse(input);
  const { root, result } = withWritableSwarm(input, ctx => {
    const swarm = ctx.db.prepare('SELECT id, goal, repo_root FROM swarms WHERE id = ?').get(ctx.swarmId)!;
    assertCoordinatorIdle(ctx.db, String(swarm.repo_root));
    const coord = getMember(ctx.db, ctx.swarmId, 'coordinator');
    ctx.db.prepare(`UPDATE members SET status = 'working', updated_at = ${now}
      WHERE swarm_id = ? AND member_id = 'coordinator'`).run(ctx.swarmId);
    return {
      swarm_id: ctx.swarmId,
      goal: String(swarm.goal),
      driver: coord.driver,
      model: coord.model,
      effort: coord.effort,
      resumed: Boolean(parsed.resume && coord.session_id?.trim()),
      started: true,
    };
  });

  const dbPath = join(root, '.x-swarm', 'board.db');
  trackBackground((async () => {
    let db: DatabaseSync | null = null;
    let dispatched = false;
    try {
      const [{ buildCoordinatorPrompt }, { dispatchCoordinator }] = await Promise.all([
        import('../orchestrator/coordinator.ts'),
        import('../orchestrator/runner.ts'),
      ]);
      db = openExistingBoardDb(dbPath);
      const prompt = result.resumed && parsed.instruction
        ? parsed.instruction
        : buildCoordinatorPrompt(root, result.swarm_id, result.goal, parsed.instruction);
      try { onUpdate?.(root); } catch { /* ignore */ }
      await dispatchCoordinator(db, result.swarm_id, prompt, {
        resume: result.resumed,
        mode: parsed.mode,
        preReserved: true,
        recordErrorOnBoard: false,
      });
      dispatched = true;
    } catch (error) {
      if (db?.isOpen) {
        try {
          const diag = diagnoseDriverError(error, { driver: result.driver, memberId: 'coordinator' });
          immediate(db, () => {
            appendEvent({ db: db!, swarmId: result.swarm_id, callerId: 'coordinator' }, 'message', {
              content: `主控（${result.driver}）执行失败：\n${formatFriendlyError(diag)}`,
              metadata: { action: 'coordinator_run_error', driver: result.driver, diagnosis: diag },
            });
          });
        } catch { /* ignore */ }
      }
    } finally {
      if (!dispatched) {
        try {
          const resetDb = db?.isOpen ? db : openExistingBoardDb(dbPath);
          const ownDb = resetDb !== db;
          try {
            resetDb.prepare(`UPDATE members SET status = 'error', updated_at = ${now}
              WHERE swarm_id = ? AND member_id = 'coordinator' AND status = 'working'`).run(result.swarm_id);
          } finally {
            if (ownDb) resetDb.close();
          }
        } catch { /* ignore */ }
      }
      try { if (db?.isOpen) db.close(); } catch { /* ignore */ }
      try { onUpdate?.(root); } catch { /* ignore */ }
    }
  })());
  return { root, result };
}
