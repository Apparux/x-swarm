import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DriverMode, DriverName, EffortLevel } from '../drivers/types.ts';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
export const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export function openBoardDb(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
             PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA synchronous = NORMAL;`);
    db.exec(schema);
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

export function getMember(db: DatabaseSync, swarmId: string, id: string) {
  const row = db.prepare('SELECT * FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, id);
  if (!row) throw new BoardError('UNKNOWN_MEMBER', `No such member: ${id}`);
  return row as Member;
}

export function getSwarm(db: DatabaseSync, swarmId: string) {
  const row = db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId);
  if (!row) throw new BoardError('UNKNOWN_SWARM', 'No such swarm');
  return row as { repo_root: string; base_commit: string; status: string; halted_reason: string | null };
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
  appendEvent(ctx, 'blind_revealed', { blind_group, expected_members: expected, unlocked_count: changes },
    { stage: 'blind', blind_group });
  const revealed_events = db.prepare(`SELECT * FROM board_events
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft' AND blind_locked = 0 ORDER BY id`)
    .all(swarmId, blind_group);
  return { revealed: true, blind_group, unlocked_count: changes, revealed_events };
}

type Verdict = {
  stage: string; round: number; target_member_id: string;
  verdict: 'ACCEPT_FIX' | 'REJECT_OVERENGINEERING' | 'DEFER' | 'APPROVE'; reason: string; finding_ref?: string;
};

export function castVerdict(ctx: ToolContext, input: Verdict) {
  const { db, swarmId, callerId } = ctx;
  const { stage, round, target_member_id, verdict, reason, finding_ref } = input;
  getMember(db, swarmId, target_member_id);
  const { lastInsertRowid: verdict_id } = db.prepare(`INSERT INTO audit_verdicts
    (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(swarmId, stage, round, callerId, target_member_id, verdict, reason, finding_ref ?? null);
  appendEvent(ctx, 'verdict_cast', { ...input, verdict_id }, { stage, round, target_id: target_member_id });
  const { rounds } = db.prepare(`SELECT COUNT(DISTINCT round) AS rounds FROM audit_verdicts
    WHERE swarm_id = ? AND stage = ? AND verdict = 'ACCEPT_FIX'`).get(swarmId, stage)!;
  const halted = verdict === 'ACCEPT_FIX' && Number(rounds) >= 3;
  const halted_reason = halted ? `Stage ${stage}: ${rounds} unconverged rounds` : null;
  if (halted) {
    db.prepare(`UPDATE swarms SET status = 'HALTED', halted_reason = ?, updated_at = ${now} WHERE id = ?`)
      .run(halted_reason, swarmId);
    appendEvent(ctx, 'swarm_halted', { halted_reason }, { stage, round });
  }
  return { verdict_id, stage, round, verdict, reason, unconverged_rounds: rounds,
    swarm_status: halted ? 'HALTED' : 'ACTIVE', halted, halted_reason };
}

export function switchMember(ctx: ToolContext, input: {
  member_id: string; driver: DriverName; model?: string | null; effort?: EffortLevel | null;
}) {
  const { db, swarmId } = ctx;
  const { member_id, driver } = input;
  const prev = getMember(db, swarmId, member_id);
  if (prev.status === 'working') throw new BoardError('MEMBER_BUSY', `${member_id} is working`);
  const session_cleared = prev.driver !== driver;
  const model = input.model === undefined && !session_cleared ? prev.model : input.model ?? null;
  const effort = input.effort === undefined ? prev.effort : input.effort;
  const { updated_at } = db.prepare(`UPDATE members SET driver = ?, model = ?, effort = ?, session_id = ?,
      updated_at = ${now} WHERE swarm_id = ? AND member_id = ? RETURNING updated_at`)
    .get(driver, model, effort, session_cleared ? null : prev.session_id, swarmId, member_id)!;
  const result = { member_id, previous_driver: prev.driver, driver, model, effort, session_cleared, updated_at };
  appendEvent(ctx, 'member_switched', result, { target_id: member_id });
  return result;
}
