import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DRIVER_CLI_EFFORTS, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver,
  type DriverMode, type DriverName, type EffortLevel,
} from '../drivers/types.ts';
import { computeCacheHitRate, type TokenUsage } from '../drivers/usage.ts';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
export const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export const DEFAULT_BREAKER_LIMIT = 3;
export const MIN_BREAKER_LIMIT = 1;
export const MAX_BREAKER_LIMIT = 10;
export const BLIND_REVEAL_MD_THRESHOLD_BYTES = 4096;

export interface SwarmConfig {
  pre_audit_max_rounds?: number;
  final_audit_max_rounds?: number;
  budget_max_tokens?: number;
  budget_max_cost_usd?: number;
}

export type SwarmBudgetLimits = {
  max_tokens: number | null;
  max_cost_usd: number | null;
};

export type SwarmBreakerLimits = {
  default: number;
  PRE_AUDIT: number;
  FINAL_AUDIT: number;
};

export type CreateSwarmInput = {
  id: string;
  goal: string;
  preset_name: string;
  repo_root: string;
  base_commit: string;
  config?: SwarmConfig | null;
};

function isValidBreakerLimit(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= MIN_BREAKER_LIMIT
    && value <= MAX_BREAKER_LIMIT;
}

function validateBreakerLimit(field: string, value: unknown): number {
  if (!isValidBreakerLimit(value)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `Invalid ${field}: expected an integer in [${MIN_BREAKER_LIMIT}, ${MAX_BREAKER_LIMIT}]`,
    );
  }
  return value;
}

export function serializeSwarmConfig(config?: SwarmConfig | null): string | null {
  if (config == null) return null;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new BoardError('INVALID_ARGUMENT', 'Invalid swarm config: expected an object');
  }
  const clean: SwarmConfig = {};
  if (config.pre_audit_max_rounds !== undefined) {
    clean.pre_audit_max_rounds = validateBreakerLimit('pre_audit_max_rounds', config.pre_audit_max_rounds);
  }
  if (config.final_audit_max_rounds !== undefined) {
    clean.final_audit_max_rounds = validateBreakerLimit('final_audit_max_rounds', config.final_audit_max_rounds);
  }
  if (config.budget_max_tokens !== undefined) {
    if (typeof config.budget_max_tokens !== 'number' || !Number.isInteger(config.budget_max_tokens) || config.budget_max_tokens <= 0) {
      throw new BoardError('INVALID_ARGUMENT', 'Invalid budget_max_tokens: expected a positive integer');
    }
    clean.budget_max_tokens = config.budget_max_tokens;
  }
  if (config.budget_max_cost_usd !== undefined) {
    if (typeof config.budget_max_cost_usd !== 'number' || !Number.isFinite(config.budget_max_cost_usd) || config.budget_max_cost_usd <= 0) {
      throw new BoardError('INVALID_ARGUMENT', 'Invalid budget_max_cost_usd: expected a positive number');
    }
    clean.budget_max_cost_usd = Number(config.budget_max_cost_usd.toFixed(6));
  }
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : null;
}

export function getSwarmBudgetLimits(configJson: string | null | undefined): SwarmBudgetLimits {
  const empty: SwarmBudgetLimits = { max_tokens: null, max_cost_usd: null };
  if (typeof configJson !== 'string' || !configJson.trim()) return empty;
  try {
    const parsed = JSON.parse(configJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const rec = parsed as Record<string, unknown>;
    return {
      max_tokens: typeof rec.budget_max_tokens === 'number' && Number.isInteger(rec.budget_max_tokens) && rec.budget_max_tokens > 0
        ? rec.budget_max_tokens : null,
      max_cost_usd: typeof rec.budget_max_cost_usd === 'number' && Number.isFinite(rec.budget_max_cost_usd) && rec.budget_max_cost_usd > 0
        ? rec.budget_max_cost_usd : null,
    };
  } catch {
    return empty;
  }
}

export function getSwarmBreakerLimits(configJson: string | null | undefined): SwarmBreakerLimits {
  const defaults: SwarmBreakerLimits = {
    default: DEFAULT_BREAKER_LIMIT,
    PRE_AUDIT: DEFAULT_BREAKER_LIMIT,
    FINAL_AUDIT: DEFAULT_BREAKER_LIMIT,
  };
  if (typeof configJson !== 'string' || !configJson.trim()) return defaults;
  try {
    const parsed = JSON.parse(configJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    const rec = parsed as Record<string, unknown>;
    return {
      default: DEFAULT_BREAKER_LIMIT,
      PRE_AUDIT: isValidBreakerLimit(rec.pre_audit_max_rounds) ? rec.pre_audit_max_rounds : DEFAULT_BREAKER_LIMIT,
      FINAL_AUDIT: isValidBreakerLimit(rec.final_audit_max_rounds) ? rec.final_audit_max_rounds : DEFAULT_BREAKER_LIMIT,
    };
  } catch {
    return defaults;
  }
}

export function getBreakerLimitForStage(db: DatabaseSync, swarmId: string, stage: string): number {
  const swarm = getSwarm(db, swarmId);
  const limits = getSwarmBreakerLimits(swarm.config_json);
  if (stage === 'PRE_AUDIT') return limits.PRE_AUDIT;
  if (stage === 'FINAL_AUDIT') return limits.FINAL_AUDIT;
  return limits.default;
}

function hasSwarmsColumn(db: DatabaseSync, column: string): boolean {
  const cols = db.prepare('PRAGMA table_info(swarms)').all() as Array<{ name?: unknown }>;
  return cols.some(col => col.name === column);
}

export function openBoardDb(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
             PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA synchronous = NORMAL;`);
    db.exec(schema);
    if (!hasSwarmsColumn(db, 'config_json')) {
      immediate(db, () => {
        if (!hasSwarmsColumn(db, 'config_json')) db.exec('ALTER TABLE swarms ADD COLUMN config_json TEXT');
      });
    }
    if (!hasSwarmsColumn(db, 'archived_at')) {
      immediate(db, () => {
        if (!hasSwarmsColumn(db, 'archived_at')) db.exec('ALTER TABLE swarms ADD COLUMN archived_at TEXT');
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class BoardError extends Error {
  code: string;
  details: object;

  constructor(code: string, message: string, details: object = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export class SwarmHaltedError extends BoardError {
  constructor(reason: string | null) {
    super('SWARM_HALTED', reason ?? 'Swarm halted');
    this.name = 'SwarmHaltedError';
  }
}

export type Member = {
  swarm_id: string;
  member_id: string;
  role: 'coordinator' | 'worker' | 'verifier';
  driver: DriverName;
  model: string | null;
  effort: EffortLevel | null;
  mode: DriverMode;
  status: 'waiting' | 'working' | 'stopped' | 'error';
  session_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
};

export function listMemberIds(db: DatabaseSync, swarmId: string): string[] {
  return db.prepare('SELECT member_id FROM members WHERE swarm_id = ? ORDER BY rowid')
    .all(swarmId).map(r => String(r.member_id));
}

export function extractMentions(content: string, knownMemberIds: readonly string[], excludeSender?: string, targetId?: string | null): string[] {
  const known = new Set(knownMemberIds);
  const found: string[] = [];
  const push = (id: string | null | undefined) => {
    if (!id || id === excludeSender || !known.has(id) || found.includes(id)) return;
    found.push(id);
  };
  push(targetId);
  const text = content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  // Match @member_id only when not preceded by an email/identifier character.
  for (const match of text.matchAll(/(?<![a-zA-Z0-9._-])@([a-z0-9][a-z0-9_-]{0,31})(?![a-z0-9_-])/g)) {
    push(match[1]);
  }
  return found;
}

export function getMember(db: DatabaseSync, swarmId: string, id: string) {
  const row = db.prepare('SELECT * FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, id);
  if (!row) throw new BoardError('UNKNOWN_MEMBER', `No such member: ${id}`);
  return row as Member;
}

export function createSwarm(db: DatabaseSync, input: CreateSwarmInput) {
  const configJson = serializeSwarmConfig(input.config);
  db.prepare(`INSERT INTO swarms (id, goal, preset_name, repo_root, base_commit, config_json)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.goal, input.preset_name, input.repo_root, input.base_commit, configJson);
  return getSwarm(db, input.id);
}

export function getSwarm(db: DatabaseSync, swarmId: string) {
  const row = db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId);
  if (!row) throw new BoardError('UNKNOWN_SWARM', 'No such swarm');
  return row as {
    id: string;
    goal: string;
    preset_name: string;
    repo_root: string;
    base_commit: string;
    status: string;
    halted_reason: string | null;
    config_json: string | null;
    created_at: string;
    updated_at: string;
  };
}

export function requireActive(db: DatabaseSync, swarmId: string) {
  const swarm = getSwarm(db, swarmId);
  if (swarm.status === 'HALTED') throw new SwarmHaltedError(swarm.halted_reason);
  if (swarm.status !== 'ACTIVE') throw new BoardError('SWARM_INACTIVE', swarm.status);
  return swarm;
}

// Keep the status check and all mutations in the same SQLite writer transaction. Never await here.
export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export type ToolContext = { db: DatabaseSync; swarmId: string; callerId: string };

type EventOptions = { stage?: string; round?: number; target_id?: string; blind_group?: string };

export function appendEvent({ db, swarmId, callerId }: ToolContext, type: string, payload: object,
                            { stage = 'default', round = 1, target_id, blind_group }: EventOptions = {}) {
  try {
    return db.prepare(`INSERT INTO board_events
      (swarm_id, sender_id, target_id, event_type, stage, round, blind_group, blind_locked, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id AS event_id, created_at`)
      .get(swarmId, callerId, target_id ?? null, type, stage, round, blind_group ?? null,
        Number(type === 'blind_draft'), JSON.stringify(payload))!;
  } catch (error) {
    if (type === 'blind_draft' && (error as { errcode?: number }).errcode === 2067) {
      throw new BoardError('BLIND_DUPLICATE', 'Already submitted to this blind group');
    }
    throw error;
  }
}

export function readBoard({ db, swarmId, callerId }: ToolContext,
  { after_id, limit, max_bytes, stage, event_type }: {
    after_id: number; limit: number; max_bytes: number; stage?: string; event_type?: string;
  }) {
  const swarm = getSwarm(db, swarmId);
  const rows = db.prepare(`SELECT id, swarm_id, sender_id, target_id, event_type, stage, round,
      blind_group, blind_locked, payload_json, created_at
    FROM board_events
    WHERE swarm_id = ? AND id > ? AND (blind_locked = 0 OR sender_id = ?)
      AND (? IS NULL OR stage = ?) AND (? IS NULL OR event_type = ?)
    ORDER BY id ASC LIMIT ?`)
    .iterate(swarmId, after_id, callerId, stage ?? null, stage ?? null, event_type ?? null, event_type ?? null, limit + 1);
  const events = [];
  let bytes = 2, truncated = false; // Include array brackets, commas and JSON escaping on the wire.
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + Number(events.length > 0);
    if (events.length === limit || bytes > max_bytes) {
      truncated = true;
      if (!events.length) {
        // Advance past even one oversized event, keeping payload_json parseable.
        const payload = String(row.payload_json);
        const preview = (n: number) => JSON.stringify({ preview: payload.slice(0, n).replace(/[\uD800-\uDBFF]$/, ''), truncated: true });
        let lo = 0, hi = Math.min(payload.length, max_bytes);
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          row.payload_json = preview(mid);
          if (Buffer.byteLength(JSON.stringify(row)) + 2 <= max_bytes) lo = mid;
          else hi = mid - 1;
        }
        row.payload_json = preview(lo);
        events.push(row);
      }
      break;
    }
    events.push(row);
  }
  return { swarm_id: swarmId, swarm_status: swarm.status, caller_id: callerId, events, truncated,
    next_after_id: events.at(-1)?.id ?? after_id };
}

function ensureSafeBlindDir(repoRoot: string, safeGroup: string): string | null {
  const segments = [
    join(repoRoot, '.x-swarm'),
    join(repoRoot, '.x-swarm', 'runtime'),
    join(repoRoot, '.x-swarm', 'runtime', 'blind'),
    join(repoRoot, '.x-swarm', 'runtime', 'blind', safeGroup),
  ];
  for (const dir of segments) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && (info.isSymbolicLink() || !info.isDirectory())) return null;
  }
  const targetDir = segments[segments.length - 1];
  mkdirSync(targetDir, { recursive: true });
  for (const dir of segments) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  }
  return targetDir;
}

function parseBlindDraftPayload(rawPayload: unknown): { content: string | null; metadata?: unknown } {
  try {
    const parsed = JSON.parse(String(rawPayload));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { content: null };
    }
    const rec = parsed as Record<string, unknown>;
    const content = typeof rec.content === 'string' ? rec.content : null;
    return 'metadata' in rec && rec.metadata !== undefined
      ? { content, metadata: rec.metadata }
      : { content };
  } catch {
    return { content: null };
  }
}

/**
 * Evaluate FINAL_AUDIT approval state:
 * - If active write workers with a bound worktree or branch exist, every one of them must have a
 *   coordinator FINAL_AUDIT APPROVE (more recent than preId and not superseded by ACCEPT_FIX).
 * - Otherwise fall back to swarm-level FINAL_AUDIT approval after preId.
 */
export function getFinalAuditApprovalState(db: DatabaseSync, swarmId: string, preId: number): {
  approved: boolean;
  perWorker: boolean;
  missing_members: string[];
} {
  const writeWorkers = db.prepare(`SELECT member_id FROM members
    WHERE swarm_id = ? AND role = 'worker' AND (worktree_path IS NOT NULL OR branch_name IS NOT NULL)
    ORDER BY rowid`).all(swarmId).map(r => String(r.member_id));
  if (writeWorkers.length > 0) {
    const workerApproval = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
      FROM audit_verdicts
      WHERE swarm_id = ? AND stage = 'FINAL_AUDIT' AND target_member_id = ?
        AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
      ORDER BY id DESC LIMIT 1`);
    const missing_members = writeWorkers.filter(
      memberId => Number(workerApproval.get(swarmId, memberId)?.approval_id ?? 0) <= preId,
    );
    return {
      approved: preId > 0 && missing_members.length === 0,
      perWorker: true,
      missing_members,
    };
  }
  const row = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
    FROM audit_verdicts WHERE swarm_id = ? AND stage = 'FINAL_AUDIT'
      AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
    ORDER BY id DESC LIMIT 1`).get(swarmId);
  const finalId = Number(row?.approval_id ?? 0);
  return {
    approved: preId > 0 && finalId > preId,
    perWorker: false,
    missing_members: [],
  };
}

export function reveal(ctx: ToolContext, blind_group: string, expected: string[]) {
  const { db, swarmId } = ctx;
  const senders = db.prepare(`SELECT DISTINCT sender_id FROM board_events
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft'`).all(swarmId, blind_group);
  const submitted = new Set(senders.map(row => row.sender_id));
  const missing_members = expected.filter(id => !submitted.has(id));
  if (missing_members.length) {
    throw new BoardError('BLIND_INCOMPLETE', 'Missing blind drafts', { blind_group, missing_members });
  }
  const { changes } = db.prepare(`UPDATE board_events SET blind_locked = 0
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft' AND blind_locked = 1`)
    .run(swarmId, blind_group);
  const firstDraft = db.prepare(`SELECT stage, round FROM board_events
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft'
    ORDER BY id ASC LIMIT 1`).get(swarmId, blind_group);
  const stage = typeof firstDraft?.stage === 'string' && firstDraft.stage ? firstDraft.stage : 'blind';
  const round = typeof firstDraft?.round === 'number' && Number.isInteger(firstDraft.round) && firstDraft.round >= 1
    ? firstDraft.round : 1;
  appendEvent(ctx, 'blind_revealed', { blind_group, expected_members: expected, unlocked_count: changes },
    { stage, round, blind_group });
  const swarm = getSwarm(db, swarmId);
  const safeGroup = blind_group.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'group';
  const rows = db.prepare(`SELECT * FROM board_events
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft' AND blind_locked = 0 ORDER BY id`)
    .all(swarmId, blind_group) as Array<Record<string, unknown>>;
  const revealed_events = rows.map(row => {
    const parsed = parseBlindDraftPayload(row.payload_json);
    const content_bytes = parsed.content === null ? 0 : Buffer.byteLength(parsed.content, 'utf8');
    let paths: { content_md_path: string; content_md_rel_path: string } | undefined;
    if (
      content_bytes >= BLIND_REVEAL_MD_THRESHOLD_BYTES
      && swarm.repo_root
      && existsSync(swarm.repo_root)
    ) {
      try {
        const groupDir = ensureSafeBlindDir(swarm.repo_root, safeGroup);
        if (groupDir) {
          const safeSender = String(row.sender_id).replace(/[^a-zA-Z0-9_-]/g, '_') || 'member';
          const fileName = `${row.id}-${safeSender}.md`;
          const fullPath = join(groupDir, fileName);
          const fileInfo = lstatSync(fullPath, { throwIfNoEntry: false });
          if (!fileInfo || (!fileInfo.isSymbolicLink() && fileInfo.isFile() && fileInfo.nlink === 1)) {
            const md = `# Blind Draft · ${blind_group} · ${row.sender_id} (event #${row.id}, ${row.stage} R${row.round})\n\n${parsed.content}`;
            writeFileSync(fullPath, md, { mode: 0o600 });
            paths = {
              content_md_path: fullPath,
              content_md_rel_path: `.x-swarm/runtime/blind/${safeGroup}/${fileName}`,
            };
          }
        }
      } catch {
        // Best-effort fail-safe export: never abort reveal() on filesystem write issues.
      }
    }
    return {
      id: Number(row.id),
      sender_id: String(row.sender_id),
      stage: row.stage,
      round: row.round,
      blind_group: row.blind_group,
      content_bytes,
      ...paths,
      swarm_id: row.swarm_id,
      target_id: row.target_id,
      event_type: row.event_type,
      blind_locked: row.blind_locked,
      created_at: row.created_at,
      ...(paths ? {} : { payload_json: row.payload_json }),
      ...parsed,
    };
  });
  const files = revealed_events.map(event => ({
    event_id: event.id,
    sender_id: event.sender_id,
    content_bytes: event.content_bytes,
    content_md_path: event.content_md_path ?? null,
    content_md_rel_path: event.content_md_rel_path ?? null,
  }));
  return { files, revealed: true, blind_group, unlocked_count: changes, revealed_events };
}

type Verdict = {
  stage: string; round: number; target_member_id: string;
  verdict: 'ACCEPT_FIX' | 'REJECT_OVERENGINEERING' | 'DEFER' | 'APPROVE'; reason: string; finding_ref?: string;
};

export function castVerdict(ctx: ToolContext, input: Verdict) {
  const { db, swarmId, callerId } = ctx;
  const { stage, round, target_member_id, verdict, reason, finding_ref } = input;
  getMember(db, swarmId, target_member_id);
  const limit = getBreakerLimitForStage(db, swarmId, stage);
  const { lastInsertRowid: verdict_id } = db.prepare(`INSERT INTO audit_verdicts
    (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(swarmId, stage, round, callerId, target_member_id, verdict, reason, finding_ref ?? null);
  appendEvent(ctx, 'verdict_cast', { ...input, verdict_id }, { stage, round, target_id: target_member_id });
  const { rounds } = db.prepare(`SELECT COUNT(DISTINCT round) AS rounds FROM audit_verdicts
    WHERE swarm_id = ? AND stage = ? AND verdict = 'ACCEPT_FIX'`).get(swarmId, stage)!;
  const unconverged = Number(rounds);
  const halted = verdict === 'ACCEPT_FIX' && unconverged >= limit;
  const halted_reason = halted ? `Stage ${stage}: ${rounds} unconverged rounds` : null;
  if (halted) {
    db.prepare(`UPDATE swarms SET status = 'HALTED', halted_reason = ?, updated_at = ${now} WHERE id = ?`)
      .run(halted_reason, swarmId);
    appendEvent(ctx, 'swarm_halted', { halted_reason }, { stage, round });
  }
  return {
    verdict_id,
    stage,
    round,
    verdict,
    reason,
    unconverged_rounds: rounds,
    breaker_limit: limit,
    remaining_rounds: Math.max(0, limit - unconverged),
    swarm_status: halted ? 'HALTED' : 'ACTIVE',
    halted,
    halted_reason,
  };
}

export function switchMember(ctx: ToolContext, input: {
  member_id: string; driver: DriverName; model?: string | null; effort?: EffortLevel | null;
}) {
  const { db, swarmId } = ctx;
  const { member_id, driver } = input;
  const prev = getMember(db, swarmId, member_id);
  if (prev.status === 'working') throw new BoardError('MEMBER_BUSY', `${member_id} is working`);
  const session_cleared = prev.driver !== driver;
  const model = (input.model === undefined && !session_cleared ? prev.model : input.model)?.trim() || null;
  const effort = input.effort === undefined ? (session_cleared ? null : prev.effort) : input.effort;
  if (!isEffortSupportedByDriver(driver, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `${driver} does not support effort "${effort}" (supported: ${DRIVER_CLI_EFFORTS[driver].join(', ')})`,
    );
  }
  if (hasAgyEmbeddedEffortConflict(driver, model, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `agy model "${model}" already embeds a reasoning effort tier; omit effort or set effort to null`,
    );
  }
  const { updated_at } = db.prepare(`UPDATE members SET driver = ?, model = ?, effort = ?, session_id = ?,
      updated_at = ${now} WHERE swarm_id = ? AND member_id = ? RETURNING updated_at`)
    .get(driver, model, effort, session_cleared ? null : prev.session_id, swarmId, member_id)!;
  const result = { member_id, previous_driver: prev.driver, driver, model, effort, session_cleared, updated_at };
  appendEvent(ctx, 'member_switched', result, { target_id: member_id });
  return result;
}

export function addMember(ctx: ToolContext, input: {
  member_id: string; role: 'worker' | 'verifier'; driver: DriverName;
  model?: string | null; effort?: EffortLevel | null; mode?: DriverMode;
}) {
  const { db, swarmId } = ctx;
  const { member_id, role, driver } = input;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(member_id) || member_id === 'coordinator') {
    throw new BoardError('INVALID_ARGUMENT', `Invalid member_id: ${member_id}`);
  }
  if (db.prepare('SELECT 1 FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, member_id)) {
    throw new BoardError('DUPLICATE_MEMBER', `Member already exists: ${member_id}`);
  }
  if (db.prepare(`SELECT 1 FROM board_events
    WHERE swarm_id = ? AND (sender_id = ?
      OR (event_type = 'message' AND target_id = ? AND json_extract(payload_json, '$.metadata.action') = 'member_removed'))
    LIMIT 1`).get(swarmId, member_id, member_id)) {
    throw new BoardError('MEMBER_ID_REUSED', `member_id ${member_id} was used earlier in this swarm; choose a new id`);
  }
  const mode: DriverMode = role === 'verifier'
    ? (input.mode === 'verify' ? 'verify' : 'readonly')
    : (input.mode ?? 'write');
  const model = input.model?.trim() || null;
  const effort = input.effort ?? null;
  if (!isEffortSupportedByDriver(driver, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `${driver} does not support effort "${effort}" (supported: ${DRIVER_CLI_EFFORTS[driver].join(', ')})`,
    );
  }
  if (hasAgyEmbeddedEffortConflict(driver, model, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `agy model "${model}" already embeds a reasoning effort tier; omit effort or set effort to null`,
    );
  }
  const row = db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, model, effort, mode)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .get(swarmId, member_id, role, driver, model, effort, mode) as Member;
  db.prepare(`UPDATE swarms SET updated_at = ${now} WHERE id = ?`).run(swarmId);
  appendEvent(ctx, 'message', {
    content: `成员入队：${member_id}（${role} · ${driver}${model ? ' / ' + model : ''}${effort ? ' · ' + effort : ''}）`,
    metadata: { action: 'member_added', member_id, role, driver, model, effort, mode },
  }, { target_id: member_id });
  return row;
}

export function removeMember(ctx: ToolContext, memberId: string) {
  const { db, swarmId } = ctx;
  const member = getMember(db, swarmId, memberId);
  if (member.role === 'coordinator') throw new BoardError('FORBIDDEN_ROLE', 'Cannot remove coordinator');
  if (member.status === 'working') throw new BoardError('MEMBER_BUSY', `${memberId} is working`);
  if (db.prepare(`SELECT 1 FROM board_events
    WHERE swarm_id = ? AND sender_id = ? AND event_type = 'blind_draft' AND blind_locked = 1 LIMIT 1`).get(swarmId, memberId)) {
    throw new BoardError('BLIND_PENDING', `${memberId} has unrevealed blind drafts; blind_reveal before removing`);
  }
  if (member.worktree_path !== null || member.branch_name !== null) {
    throw new BoardError('UNMERGED_WORKTREE', `${memberId} still has an attached worktree or branch`);
  }
  db.prepare('DELETE FROM members WHERE swarm_id = ? AND member_id = ?').run(swarmId, memberId);
  db.prepare(`UPDATE swarms SET updated_at = ${now} WHERE id = ?`).run(swarmId);
  appendEvent(ctx, 'message', {
    content: `成员移出：${memberId}`,
    metadata: { action: 'member_removed', member_id: memberId },
  }, { target_id: memberId });
  return { removed: true, member_id: memberId };
}

export function recordRunUsage(db: DatabaseSync, entry: {
  swarm_id: string;
  member_id: string;
  run_id: string;
  driver: string;
  model?: string | null;
  usage: TokenUsage;
}): void {
  try {
    db.prepare(`INSERT INTO run_usage
      (swarm_id, member_id, run_id, driver, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, cost_usd, cost_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        entry.swarm_id,
        entry.member_id,
        entry.run_id,
        entry.driver,
        entry.model ?? null,
        entry.usage.input_tokens,
        entry.usage.output_tokens,
        entry.usage.cache_read_tokens,
        entry.usage.cache_creation_tokens,
        entry.usage.total_tokens,
        entry.usage.cost_usd,
        entry.usage.cost_source,
      );
  } catch { /* Non-fatal telemetry write. */ }
}

export type SwarmUsageSummary = {
  runs: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  cost_usd: number | null;
  has_unpriced_runs: boolean;
  budget: {
    max_tokens: number | null;
    max_cost_usd: number | null;
    tokens_exceeded: boolean;
    cost_exceeded: boolean;
  };
  by_member: Record<string, {
    runs: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    total_tokens: number;
    cost_usd: number | null;
  }>;
};

export function summarizeSwarmUsage(db: DatabaseSync, swarmId: string, configJson?: string | null): SwarmUsageSummary {
  const limits = getSwarmBudgetLimits(configJson);
  const empty: SwarmUsageSummary = {
    runs: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_tokens: 0,
    cache_hit_rate: null,
    cost_usd: null,
    has_unpriced_runs: false,
    budget: {
      max_tokens: limits.max_tokens,
      max_cost_usd: limits.max_cost_usd,
      tokens_exceeded: false,
      cost_exceeded: false,
    },
    by_member: {},
  };
  try {
    const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_usage'`).get();
    if (!hasTable) return empty;
    const rows = db.prepare(`SELECT member_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, cost_usd
      FROM run_usage WHERE swarm_id = ?`).all(swarmId) as Array<Record<string, unknown>>;
    if (!rows.length) return empty;
    let totalIn = 0, totalOut = 0, totalCacheRead = 0, totalCacheCreate = 0, totalTok = 0;
    let totalCost = 0, hasAnyCost = false, hasUnpriced = false;
    const byMember: SwarmUsageSummary['by_member'] = {};
    for (const r of rows) {
      const mId = String(r.member_id);
      const inp = Number(r.input_tokens ?? 0);
      const out = Number(r.output_tokens ?? 0);
      const cr = Number(r.cache_read_tokens ?? 0);
      const cc = Number(r.cache_creation_tokens ?? 0);
      const tot = Number(r.total_tokens ?? 0);
      const cost = r.cost_usd === null || r.cost_usd === undefined ? null : Number(r.cost_usd);
      totalIn += inp;
      totalOut += out;
      totalCacheRead += cr;
      totalCacheCreate += cc;
      totalTok += tot;
      if (cost !== null && Number.isFinite(cost)) { totalCost += cost; hasAnyCost = true; }
      else hasUnpriced = true;
      const prev = byMember[mId] ?? { runs: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost_usd: null };
      prev.runs++;
      prev.input_tokens += inp;
      prev.output_tokens += out;
      prev.cache_read_tokens += cr;
      prev.total_tokens += tot;
      if (cost !== null && Number.isFinite(cost)) prev.cost_usd = Number(((prev.cost_usd ?? 0) + cost).toFixed(6));
      byMember[mId] = prev;
    }
    const costUsd = hasAnyCost ? Number(totalCost.toFixed(6)) : null;
    return {
      runs: rows.length,
      input_tokens: totalIn,
      output_tokens: totalOut,
      cache_read_tokens: totalCacheRead,
      cache_creation_tokens: totalCacheCreate,
      total_tokens: totalTok,
      cache_hit_rate: computeCacheHitRate(totalIn, totalCacheRead),
      cost_usd: costUsd,
      has_unpriced_runs: hasUnpriced,
      budget: {
        max_tokens: limits.max_tokens,
        max_cost_usd: limits.max_cost_usd,
        tokens_exceeded: limits.max_tokens !== null && totalTok > limits.max_tokens,
        cost_exceeded: limits.max_cost_usd !== null && costUsd !== null && costUsd > limits.max_cost_usd,
      },
      by_member: byMember,
    };
  } catch {
    return empty;
  }
}

export function listSwarms(db: DatabaseSync, opts: { includeArchived?: boolean; limit?: number } = {}) {
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
  const hasArchived = hasSwarmsColumn(db, 'archived_at');
  const selectArchived = hasArchived ? 'archived_at' : 'NULL AS archived_at';
  const where = !opts.includeArchived && hasArchived ? 'WHERE archived_at IS NULL' : '';
  return db.prepare(`SELECT id, goal, preset_name, repo_root, status, halted_reason, ${selectArchived}, created_at, updated_at
    FROM swarms ${where} ORDER BY (status = 'ACTIVE') DESC, updated_at DESC, rowid DESC LIMIT ?`).all(limit)
    .map(row => ({
      id: String(row.id),
      goal: String(row.goal ?? ''),
      preset_name: String(row.preset_name ?? ''),
      repo_root: String(row.repo_root ?? ''),
      status: String(row.status),
      halted_reason: row.halted_reason === null ? null : String(row.halted_reason),
      archived_at: row.archived_at === null ? null : String(row.archived_at),
      created_at: String(row.created_at ?? ''),
      updated_at: String(row.updated_at ?? ''),
    }));
}

export function archiveSwarm(db: DatabaseSync, swarmId: string, archived = true) {
  return immediate(db, () => {
    const swarm = getSwarm(db, swarmId);
    if (archived && swarm.status === 'ACTIVE') {
      throw new BoardError('SWARM_ACTIVE', 'Cannot archive an ACTIVE swarm; finish or halt it first');
    }
    const archivedAt = archived ? new Date().toISOString() : null;
    db.prepare(`UPDATE swarms SET archived_at = ?, updated_at = ${now} WHERE id = ?`).run(archivedAt, swarmId);
    return { swarm_id: swarmId, archived, archived_at: archivedAt };
  });
}

export function cleanupArchivedSwarms(db: DatabaseSync) {
  return immediate(db, () => {
    if (!hasSwarmsColumn(db, 'archived_at')) return { deleted_swarms: [] as string[], skipped: [] as Array<{ swarm_id: string; reason: string }> };
    const candidates = db.prepare(`SELECT id, status FROM swarms WHERE archived_at IS NOT NULL AND status IN ('COMPLETED', 'FAILED')`).all();
    const deleted_swarms: string[] = [];
    const skipped: Array<{ swarm_id: string; reason: string }> = [];
    for (const row of candidates) {
      const id = String(row.id);
      const open = db.prepare(`SELECT COUNT(*) AS n FROM members WHERE swarm_id = ? AND (worktree_path IS NOT NULL OR branch_name IS NOT NULL)`).get(id);
      if (Number(open?.n ?? 0) > 0) {
        skipped.push({ swarm_id: id, reason: '存在未清理的 Worktree 或分支引用' });
        continue;
      }
      db.prepare('DELETE FROM swarms WHERE id = ?').run(id);
      deleted_swarms.push(id);
    }
    return { deleted_swarms, skipped };
  });
}
