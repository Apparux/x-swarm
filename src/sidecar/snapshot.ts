import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { BoardError, getMember, immediate, requireActive, switchMember } from '../db/board.ts';
import { schemas } from '../mcp/tools.ts';
import { memberIdPattern } from '../orchestrator/preset.ts';

export type Selection = { roots: string[]; swarmId?: string };
type Row = Record<string, SQLOutputValue>;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const invalid = (message: string) => new BoardError('INVALID_ARGUMENT', message);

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
    const board = stat(file);
    if (!board?.isFile() || board.nlink !== 1) continue;
    const wal = stat(file + '-wal'), shm = stat(file + '-shm'), journal = stat(file + '-journal');
    if ([wal, shm, journal].some(s => s && (!s.isFile() || s.nlink !== 1))) throw invalid('Unsafe SQLite file');
    // A read-only SQLite connection can still create a missing WAL index. Wait for the writer.
    if (!write && wal && !shm) continue;
    return { root, file, plan, wal };
  }
  return { root: first, file: null };
}

const text = z.string(), member = text.regex(memberIdPattern);
const planSchema = z.strictObject({
  goal: z.strictObject({ title: text, line: text.optional() }), tasks: z.record(member, text),
  threads: z.array(z.strictObject({ id: text, title: text, goal: text.optional(), tasks: z.array(member) })).min(1).max(6),
});
const missing = { status: 'missing', error: null, updated_at: null, data: null, raw: null };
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
    return { status: 'ok', error: null, updated_at, raw, data: planSchema.parse(JSON.parse(raw)) };
  } catch { return { status: 'invalid', error: 'Invalid plan.json', updated_at, raw, data: null }; }
}

const latest = 'ORDER BY updated_at DESC, rowid DESC LIMIT 1';
const revision = `SELECT id, repo_root, status, updated_at, (SELECT id FROM swarms ${latest}) latest_id,
  (SELECT max(id) FROM board_events WHERE swarm_id=s.id) event_id,
  (SELECT count(*) FROM board_events WHERE swarm_id=s.id AND blind_locked=1) locked,
  (SELECT max(id) FROM audit_verdicts WHERE swarm_id=s.id) verdict_id,
  (SELECT max(updated_at) FROM members WHERE swarm_id=s.id) members_rev,
  (SELECT group_concat(status || (worktree_path IS NOT NULL) || (branch_name IS NOT NULL), ',' ORDER BY rowid)
    FROM members WHERE swarm_id=s.id) bindings FROM swarms s`;

export function readView({ roots, swarmId }: Selection, view: 'snapshot' | 'version' | 'messages' | 'raw' = 'snapshot',
                         params = new URLSearchParams()) {
  const after = Number(params.get('after_id') ?? 0), limit = Number(params.get('limit') ?? 200);
  if (view === 'messages' && (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)) {
    throw invalid('Invalid cursor or limit');
  }
  const { root: repo_root, file, plan, wal } = locate(roots);
  const empty = (reason: string) => {
    const base = { empty: true, reason, repo_root, version: 'empty', swarm_id: null };
    if (view === 'messages') return { ...base, events: [], verdicts: [], blind_groups: [], next_after_id: after, truncated: false };
    if (view === 'raw') return { ...base, tables: null, plan: missing, truncated: false };
    return { empty: true, reason, repo_root, version: 'empty', swarm: null, stage: null, members: [], circuit_breaker: null,
      counts: { events: 0, verdicts: 0, blind_locked: 0, working: 0 }, plan: { status: 'missing', error: null, updated_at: null, data: null } };
  };
  if (!file) return empty(repo_root ? 'NO_BOARD' : 'NO_WORKSPACE');
  const db = new DatabaseSync(wal ? file : `${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; BEGIN');
    const rev = swarmId === undefined ? db.prepare(`${revision} ${latest}`).get() : db.prepare(`${revision} WHERE id=?`).get(swarmId);
    if (!rev || rev.repo_root !== repo_root) return empty('NO_SWARM');
    const id = String(rev.id), isLatest = rev.latest_id === rev.id;
    let planRev = 'missing:0:0';
    try {
      const info = isLatest && stat(plan);
      if (info) planRev = `${info.mtimeMs}:${info.size}:${info.ino}`;
    } catch { planRev = 'invalid:0:0'; }
    const membersRev = [rev.updated_at, rev.locked, rev.members_rev, rev.bindings].join('/');
    const version = [id, rev.status, rev.event_id ?? 0, rev.verdict_id ?? 0, membersRev, planRev].join(':');
    const base = { empty: false, reason: null, repo_root, version };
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
    const members = db.prepare(`SELECT member_id, role, driver, model, effort, mode, status, session_id,
      worktree_path, branch_name, updated_at FROM members WHERE swarm_id=? ORDER BY rowid`).all(id);
    const counts = db.prepare(`SELECT (SELECT count(*) FROM board_events WHERE swarm_id=?) events,
      (SELECT count(*) FROM audit_verdicts WHERE swarm_id=?) verdicts`).get(id, id);
    return { ...base, swarm, members, plan: overview,
      counts: { ...counts, blind_locked: rev.locked, working: members.filter(m => m.status === 'working').length },
      ...progress(db, id, swarm, members.filter(m => m.worktree_path !== null).length) };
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
  const final = Number(approval.get(id, 'FINAL_AUDIT')?.approval_id ?? 0);
  const pre_audit_approved = pre > 0, final_audit_approved = pre > 0 && final > pre;
  const seen = new Set(db.prepare(`SELECT stage FROM board_events WHERE swarm_id=? UNION
    SELECT stage FROM audit_verdicts WHERE swarm_id=? UNION SELECT 'DESIGN_BLIND' FROM board_events
    WHERE swarm_id=? AND event_type='blind_draft'`).all(id, id, id).map(r => r.stage));
  const current = swarm.status === 'COMPLETED' ? 'COMPLETED' : final_audit_approved ? 'READY_TO_FINISH'
    : seen.has('FINAL_AUDIT') ? 'FINAL_AUDIT' : pre_audit_approved || seen.has('EXECUTION') || open_worktrees ? 'EXECUTION'
    : seen.has('PRE_AUDIT') ? 'PRE_AUDIT' : seen.has('DESIGN_BLIND') ? 'DESIGN_BLIND' : 'INIT';
  const fixes = db.prepare(`SELECT DISTINCT round FROM audit_verdicts WHERE swarm_id=? AND stage=? AND verdict='ACCEPT_FIX' ORDER BY round`);
  const stages = ['PRE_AUDIT', 'FINAL_AUDIT'].map(stage => {
    const rounds = fixes.all(id, stage).map(r => r.round);
    return { stage, rounds, accept_fix_rounds: rounds.length, approved: stage === 'PRE_AUDIT' ? pre_audit_approved : final_audit_approved };
  });
  return { stage: { current, pre_audit_approved, final_audit_approved, open_worktrees },
    circuit_breaker: { limit: 3, halted: swarm.status === 'HALTED', halted_reason: swarm.halted_reason, stages } };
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
    return { blind_group, stage: group[0].stage, round: group[0].round, drafts, locked: drafts.some(d => d.locked),
      submitted_members: drafts.map(d => d.sender_id), expected_members: reveal ? decode(reveal).expected_members : workers,
      revealed_at: reveal?.created_at ?? null };
  }).filter(g => !stage || stage === g.stage);
  return { events, verdicts, blind_groups, truncated: rows.length > limit, next_after_id: events.at(-1)?.id ?? after };
}

export function switchSwarmMember(input: unknown) {
  const parsed = schemas.switch_member.parse(input);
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
      const result = switchMember({ db, swarmId, callerId: 'coordinator' }, parsed);
      const notice = result.member_id === 'coordinator' ? '已更新台账；主控当前会话模型需在 Antigravity 客户端切换或重启后生效' : null;
      return { root, result: { ...result, notice } };
    });
  } catch (e) {
    if (e instanceof Error && e.message === 'no such table: swarms') throw new BoardError('UNKNOWN_SWARM', 'No swarm');
    throw boardError(e);
  } finally { db.close(); }
}
