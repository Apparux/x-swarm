import { execFileSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from '../vendor/zod.mjs';
import { startStdioMcpServer } from './stdio.ts';
import { addMember, appendEvent, BoardError, getMember, getSwarm, immediate, now, openBoardDb, removeMember, requireActive, type ToolContext } from '../db/board.ts';
import { readLastRunRecord, readMemberActivity, readMemberRunMeta, writeLastRunRecord } from '../drivers/activity.ts';
import { discoverLocalCatalogSync, resolveEffectiveEffort, type CatalogSnapshot } from '../drivers/catalog.ts';
import { MCP_DISPATCH_TIMEOUT_MS, MCP_SAFE_WAIT_MS, terminateActiveChildren } from '../drivers/spawn.ts';
import { DriverError, X_SWARM_TOOLS, type AgentRunResult, type DriverName, type EffortLevel } from '../drivers/types.ts';
import { getEnabledAgentPool, profileIdPattern, readRoleDefaults, resolveMemberAgent, resolveProfileAgent } from '../orchestrator/defaults.ts';
import { driverSchema, effortSchema, loadPreset, memberIdPattern, modeSchema, refineDriverEffort } from '../orchestrator/preset.ts';
import type { DispatchOptions } from '../orchestrator/runner.ts';
import { summarizeWorktreeDirtyState } from '../orchestrator/worktree.ts';
import { callTool, schemas } from './tools.ts';

function bindMember() {
  const { X_SWARM_DB_PATH: path, X_SWARM_SWARM_ID: swarmId,
    X_SWARM_MEMBER_ID: callerId, X_SWARM_REPO_ROOT: repoRoot } = process.env;
  if (!path || !swarmId || !callerId || !repoRoot) throw new Error('Missing x_swarm MCP binding');
  const db = openBoardDb(path);
  getMember(db, swarmId, callerId);
  if (getSwarm(db, swarmId).repo_root !== repoRoot) throw new Error('Mismatched repo root');
  return { db, swarmId, callerId };
}

const member = process.argv.slice(2).includes('--coordinator') ? null : bindMember();
const guard = '仅限用户显式触发 /xswarm（或 /x-swarm:xswarm）或 repo_root/.x-swarm/board.db 已有 ACTIVE Swarm 时调用；严禁普通对话自行 swarm_init 或拉起外部 CLI 消耗配额。';
const text = z.string().trim().min(1);
const timeoutMs = z.int().min(5_000).max(600_000).optional();
const waitMsSchema = z.int().min(1_000).max(MCP_SAFE_WAIT_MS).optional();
const repoOnly = z.object({ repo_root: text.refine(isAbsolute, 'Absolute repository path required') });
const location = repoOnly.extend({ swarm_id: text.optional() });
const profileIdSchema = z.string().trim().regex(profileIdPattern);
const dynamicMember = z.object({
  member_id: text.regex(memberIdPattern),
  role: z.enum(['worker', 'verifier']),
  profile_id: profileIdSchema.nullish(),
  driver: driverSchema.optional(),
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
  mode: modeSchema.optional(),
}).superRefine(refineDriverEffort);
const coordinatorSwitchMember = z.object({
  member_id: text,
  profile_id: profileIdSchema.nullish(),
  driver: driverSchema.optional(),
  model: z.string().nullish(),
  effort: effortSchema.nullish(),
}).superRefine((val, ctx) => {
  if (!val.profile_id && !val.driver) {
    ctx.addIssue({ code: 'custom', path: ['driver'], message: 'Either driver or profile_id is required' });
    return;
  }
  if (val.driver) refineDriverEffort({ driver: val.driver, model: val.model, effort: val.effort }, ctx);
});
const control = {
  swarm_init: z.object({
    goal: text,
    preset_path: text.optional(),
    dynamic: z.boolean().optional(),
    coordinator_profile_id: profileIdSchema.nullish(),
    members: z.array(dynamicMember).optional(),
  }),
  swarm_status: z.object({}),
  add_member: dynamicMember,
  remove_member: z.object({ member_id: text }),
  swarm_dispatch: z.object({
    member_id: text,
    prompt: text,
    readonly: z.boolean().optional(),
    resume: z.boolean().optional(),
    target_member_id: text.optional(),
    wake_mentions: z.boolean().optional(),
    timeout_ms: timeoutMs,
    async: z.boolean().optional(),
    wait_ms: waitMsSchema,
    record_on_board: z.boolean().default(true),
    stage: text.optional(),
    round: z.int().min(1).default(1),
    keepWorktree: z.literal(true).default(true),
  }),
  swarm_wait: z.object({
    member_id: text,
    run_id: text.optional(),
    timeout_ms: waitMsSchema,
  }),
  swarm_blind_round: z.object({
    blind_group: text,
    prompts: z.record(z.string().regex(memberIdPattern), text),
    timeout_ms: timeoutMs,
    wait_ms: waitMsSchema,
  }),
  swarm_resume_feedback: z.object({
    member_ids: z.array(text).min(1),
    summary: text,
    user_verbatim: z.string().min(1),
    timeout_ms: timeoutMs,
    wait_ms: waitMsSchema,
  }),
  swarm_wake_mentions: z.object({
    event_id: z.int().min(1),
    wake_mentions: z.boolean().optional(),
    timeout_ms: timeoutMs,
    wait_ms: waitMsSchema,
  }),
  swarm_finish: z.object({}),
};
const descriptions = {
  board_read: 'Read visible events after a cursor; reread from zero after blind reveal.',
  board_post: 'Append a message to the shared board.',
  blind_submit: 'Submit one private draft per group, hidden from others until reveal.',
  blind_reveal: 'Coordinator: reveal a group when all expected members have submitted.',
  cast_verdict: 'Verifier or coordinator: record a review verdict with a reason.',
  get_worktree_diff: 'Inspect one member’s diff and untracked paths relative to the swarm base.',
  switch_member: 'Coordinator: change an idle member’s agent profile (profile_id) or driver/model/effort settings.',
  swarm_init: 'Create a swarm dynamically by default (coordinator-only, returning configured candidate agent_pool for flexible on-demand dispatch) or from an explicit preset_path / repo roster.yaml.',
  swarm_status: 'Inspect swarm, active members (including live activity, elapsed_ms, and run_id while working), and configured candidate agent_pool. Omit swarm_id to select the latest swarm.',
  add_member: 'Coordinator: dynamically add a named worker or verifier (readonly or verify test mode). Choose profile_id from agent_pool to match subtask specialty, or specify driver/model/effort directly.',
  remove_member: 'Coordinator: remove an idle member with no attached worktree or branch.',
  swarm_dispatch: 'Dispatch one member. Supports target_member_id for verifiers, wake_mentions, async:true or bounded wait_ms (1000–120000, default 120000) so long runs (timeout_ms 5000–600000, default 150000) return status="working"+run_id before MCP 180s timeout (continue via swarm_wait). Defaults record_on_board=true (with optional stage/round) to auto-post the reply and return event_id for cast_verdict.finding_ref. Prefer resume=true only for same-stage, same-directory follow-ups; use a fresh session when switching stages (e.g. PRE_AUDIT -> FINAL_AUDIT) or changing target_member_id.',
  swarm_wait: 'Coordinator: wait up to timeout_ms (1000–120000, default 120000) for an active or recently finished member dispatch. Returns the final result (including event_id) when done, or {status:"working", elapsed_ms, activity} if still running.',
  swarm_blind_round: 'Dispatch readonly blind drafts keyed by member ID. Reveal separately (timeout_ms 5000–600000, default 150000; single-call wait_ms <= 120000, continue via swarm_wait if still working).',
  swarm_resume_feedback: 'Resume members with a summary and verbatim user feedback (timeout_ms 5000–600000, default 150000; single-call wait_ms <= 120000, continue via swarm_wait if still working).',
  swarm_wake_mentions: 'Wake members @mentioned in a board message event, resuming their saved session_id automatically (timeout_ms 5000–600000, default 150000; single-call wait_ms <= 120000).',
  swarm_finish: 'After both approvals, verify integration, remove clean worktrees and mark COMPLETED.',
};
const all = { ...schemas, ...control,
  switch_member: member ? schemas.switch_member : coordinatorSwitchMember,
  cast_verdict: member ? schemas.cast_verdict : schemas.cast_verdict.extend({ finding_ref: text }),
};
const names = member ? X_SWARM_TOOLS : Object.keys(all) as (keyof typeof all)[];
let cachedTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> | null = null;
const listTools = () => {
  cachedTools ??= names.map(name => {
    const loc = name === 'swarm_init' ? repoOnly.shape : location.shape;
    const input = member ? all[name] : all[name].extend(loc);
    return { name, description: (member ? '' : guard) + descriptions[name],
      inputSchema: { ...z.toJSONSchema(input, { target: 'draft-7', io: 'input' }), type: 'object' as const } };
  });
  return { tools: cachedTools };
};

function requireApproval({ db, swarmId }: ToolContext, stage: string, after = 0) {
  const row = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
    FROM audit_verdicts WHERE swarm_id = ? AND stage = ?
      AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
    ORDER BY id DESC LIMIT 1`).get(swarmId, stage);
  const id = Number(row?.approval_id ?? 0);
  if (id <= after) throw new BoardError('AUDIT_REQUIRED', `Missing valid coordinator ${stage} APPROVE`);
  return id;
}

function isActiveCoordinatorRun(root: string, swarmId: string): boolean {
  const envToken = process.env.X_SWARM_COORDINATOR_RUN_TOKEN;
  if (!envToken) return false;
  const file = join(root, '.x-swarm', 'runtime', 'coordinator', 'coordinator-run.json');
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1) return false;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.swarm_id !== swarmId || typeof parsed?.token !== 'string') return false;
    const a = Buffer.from(parsed.token, 'utf8');
    const b = Buffer.from(envToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// M1's disposable-worktree cleanup uses --force. Keep dispatch excluded through non-forced removal.
function finish(ctx: ToolContext) {
  const { db, swarmId } = ctx;
  const failure = immediate(db, () => {
    const { repo_root: root, base_commit } = requireActive(db, swarmId);
    const preId = requireApproval(ctx, 'PRE_AUDIT');
    requireApproval(ctx, 'FINAL_AUDIT', preId);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['--literal-pathspecs', ...args],
      { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
    const target = () => {
      try { return git(root, 'symbolic-ref', '-q', 'HEAD').trim(); }
      catch { throw new BoardError('UNMERGED_WORKTREE', 'Check out the target branch, not a detached HEAD'); }
    };
    const targetRef = target();
    if (targetRef.startsWith('refs/heads/x-swarm/')) throw new BoardError('UNMERGED_WORKTREE', 'Check out a non-worker target branch');
    const trees = [];
    for (const { member_id } of db.prepare('SELECT member_id FROM members WHERE swarm_id = ?').all(swarmId)) {
      const m = getMember(db, swarmId, String(member_id));
      if (m.status === 'working' && !(m.member_id === 'coordinator' && isActiveCoordinatorRun(root, swarmId))) {
        throw new BoardError('MEMBER_BUSY', `${member_id} is working`);
      }
      const path = m.worktree_path;
      if (!path && !m.branch_name) continue;
      const branch = `x-swarm/${swarmId}/${member_id}`, ref = `refs/heads/${branch}`;
      const allowedPaths = [join(root, '.x-swarm/wt', swarmId, m.member_id), join(root, '.x-swarm/wt', m.member_id)];
      let resolvedPath: string | null = null;
      if (path) {
        try {
          resolvedPath = realpathSync(path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new BoardError('UNSAFE_WORKTREE', `Worktree path missing for ${branch}: ${path}`);
          }
          throw err;
        }
      }
      if (!memberIdPattern.test(m.member_id) || m.branch_name !== branch ||
          (path && (!allowedPaths.includes(path) || resolvedPath !== path ||
            git(path, 'symbolic-ref', 'HEAD').trim() !== ref))) {
        throw new BoardError('UNSAFE_WORKTREE', `Check worktree binding for ${branch}`);
      }
      if (path) {
        const dirty = git(path, 'status', '--porcelain', '--untracked-files=all');
        if (dirty) throw new BoardError('UNSAFE_WORKTREE', `Commit or move files in ${path}: ${dirty.slice(0, 512)}`);
      } else if (git(root, 'worktree', 'list', '--porcelain', '-z').split('\0').includes(`branch ${ref}`)) {
        throw new BoardError('UNSAFE_WORKTREE', `${branch} is checked out elsewhere`);
      }
      const tip = git(root, 'rev-parse', '--verify', ref).trim();
      if (git(root, 'rev-list', '-1', `${targetRef}..${tip}`)) {
        // For cherry-picks require equivalent patches AND identical final content on owned paths.
        const files = git(root, 'diff', '--no-renames', '--name-only', '-z', base_commit, tip).split('\0').filter(Boolean);
        if (!files.length || git(root, 'rev-list', '-1', '--merges', `${targetRef}..${tip}`) ||
            /^\+/m.test(git(root, 'cherry', targetRef, tip)) || git(root, 'diff', '--name-only', targetRef, tip, '--', ...files)) {
          throw new BoardError('UNMERGED_WORKTREE', `Merge or cherry-pick ${branch} into ${targetRef} first`);
        }
      }
      trees.push({ path, branch, tip, member_id });
    }
    if (target() !== targetRef) throw new BoardError('UNMERGED_WORKTREE', 'Target branch changed during verification');
    for (const tree of trees) {
      try {
        if (tree.path) {
          git(root, 'worktree', 'remove', tree.path);
          // A locked ref can be retried without touching an already removed worktree.
          db.prepare('UPDATE members SET worktree_path = NULL WHERE swarm_id = ? AND member_id = ?').run(swarmId, tree.member_id);
        }
        git(root, 'update-ref', '-d', `refs/heads/${tree.branch}`, tree.tip);
      } catch (error) { return error; } // Commit earlier successful removals, never mark partial cleanup complete.
      db.prepare('UPDATE members SET branch_name = NULL WHERE swarm_id = ? AND member_id = ?')
        .run(swarmId, tree.member_id);
    }
    db.prepare(`UPDATE swarms SET status = 'COMPLETED', updated_at = ${now} WHERE id = ?`).run(swarmId);
  });
  if (failure) throw failure;
  return { swarm_id: swarmId, status: 'COMPLETED' };
}

class StructuredMcpError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

type ManagedOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } };

type ManagedRun = {
  key: string;
  root: string;
  swarmId: string;
  memberId: string;
  runId: string;
  startedAt: number;
  timeoutMs: number;
  blind: boolean;
  settled: boolean;
  outcome?: ManagedOutcome;
  done: Promise<ManagedOutcome>;
};

const MAX_RECENT_RUNS = 64;
const activeRuns = new Map<string, ManagedRun>();
const recentRunsById = new Map<string, ManagedRun>();
const latestRunByKey = new Map<string, ManagedRun>();
const backgroundJobs = new Set<Promise<unknown>>();

function runKey(root: string, swarmId: string, memberId: string) {
  return `${root}\0${swarmId}\0${memberId}`;
}

function rememberFinishedRun(run: ManagedRun) {
  if (activeRuns.get(run.key) === run) activeRuns.delete(run.key);
  recentRunsById.delete(run.runId);
  recentRunsById.set(run.runId, run);
  while (recentRunsById.size > MAX_RECENT_RUNS) {
    const oldest = recentRunsById.keys().next().value;
    if (oldest === undefined) break;
    recentRunsById.delete(oldest);
  }
  latestRunByKey.delete(run.key);
  latestRunByKey.set(run.key, run);
  while (latestRunByKey.size > MAX_RECENT_RUNS) {
    const oldest = latestRunByKey.keys().next().value;
    if (oldest === undefined) break;
    latestRunByKey.delete(oldest);
  }
}

async function drainManagedRuns(graceMs = 1500) {
  const pending: Promise<unknown>[] = [
    ...[...activeRuns.values()].map(r => r.done),
    ...backgroundJobs,
  ];
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function precheckMemberIdle(db: DatabaseSync, root: string, memberId: string) {
  const rows = db.prepare(`SELECT m.swarm_id FROM members m
    JOIN swarms s ON s.id = m.swarm_id
    WHERE m.member_id = ? AND m.status = 'working' AND s.status = 'ACTIVE'`).all(memberId);
  if (!rows.length) return;
  const pidPath = join(root, '.x-swarm', 'runtime', memberId, 'run.pid');
  let deadSwarmId: string | null = null;
  try {
    const info = lstatSync(pidPath, { throwIfNoEntry: false });
    if (info?.isFile() && info.nlink === 1) {
      const parsed = JSON.parse(readFileSync(pidPath, 'utf8'));
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
          && parsed.pid !== process.pid && typeof parsed?.swarm_id === 'string' && !isProcessAlive(parsed.pid)) {
        deadSwarmId = parsed.swarm_id;
      }
    }
  } catch { /* Treat unreadable pid file conservatively as busy. */ }
  for (const row of rows) {
    if (!deadSwarmId || String(row.swarm_id) !== deadSwarmId) {
      throw new BoardError('MEMBER_BUSY', `${memberId} is working`);
    }
  }
}

const TIMED_OUT_WAIT = Symbol('TIMED_OUT_WAIT');
async function raceWithTimeout<T>(promise: Promise<T>, waitMs: number): Promise<T | typeof TIMED_OUT_WAIT> {
  if (waitMs <= 0) return TIMED_OUT_WAIT;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT_WAIT>(resolve => {
        timer = setTimeout(() => resolve(TIMED_OUT_WAIT), waitMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function enrichAgentEffort<T extends { driver: DriverName; model?: string | null; effort?: EffortLevel | null }>(
  spec: T,
  catalog: CatalogSnapshot,
): T & { effective_effort: EffortLevel | null; effort_warning?: string } {
  const resolved = resolveEffectiveEffort(spec, catalog.drivers[spec.driver]);
  return resolved.effort_warning
    ? { ...spec, effective_effort: resolved.effective_effort, effort_warning: resolved.effort_warning }
    : { ...spec, effective_effort: resolved.effective_effort };
}

function getAnnotatedAgentPool(catalog = discoverLocalCatalogSync()) {
  return getEnabledAgentPool(readRoleDefaults().defaults).map(p => enrichAgentEffort(p, catalog));
}

function formatDispatchResult(res: AgentRunResult, extra?: { runId?: string; memberId?: string }) {
  const out: Record<string, unknown> = {
    driver: res.driver,
    text: res.text,
    durationMs: res.durationMs,
  };
  if (extra?.runId) {
    out.status = 'completed';
    out.run_id = extra.runId;
  }
  if (extra?.memberId) out.member_id = extra.memberId;
  if (res.workspaceModified) out.workspace_modified = true;
  if (res.boardEventId !== undefined) out.event_id = res.boardEventId;
  if (res.boardRecorded) out.board_recorded = res.boardRecorded;
  if (res.boardTruncated) out.board_truncated = true;
  if (res.reportPath) out.report_path = res.reportPath;
  return out;
}

function buildWorkingResponse(
  root: string,
  swarmId: string,
  memberId: string,
  runId: string | null,
  startedAt: number | null,
  timeoutMs: number | null,
) {
  const activity = readMemberActivity(root, swarmId, memberId);
  const elapsed_ms = startedAt !== null && Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null;
  const waitArgs = runId
    ? `member_id=${JSON.stringify(memberId)}, run_id=${JSON.stringify(runId)}`
    : `member_id=${JSON.stringify(memberId)}`;
  return {
    status: 'working',
    in_progress: true,
    run_id: runId,
    member_id: memberId,
    elapsed_ms,
    timeout_ms: timeoutMs,
    activity,
    hint: `Member ${memberId} is still running in the background. Call swarm_wait(${waitArgs}) to continue waiting (up to ${Math.round(MCP_SAFE_WAIT_MS / 1000)}s per call) without hitting MCP client timeout.`,
  };
}

function unwrapOutcome(outcome: ManagedOutcome) {
  if (outcome.ok) return outcome.payload;
  throw new StructuredMcpError(outcome.error.code, outcome.error.message, outcome.error.details);
}

async function formatManagedFailure(
  db: DatabaseSync,
  swarmId: string,
  memberId: string,
  runId: string,
  startedAt: number,
  error: unknown,
): Promise<{ code: string; message: string; details: Record<string, unknown> }> {
  const code = error instanceof StructuredMcpError ? error.code
    : error instanceof BoardError ? error.code
    : error instanceof DriverError ? (error.timedOut ? 'DRIVER_TIMEOUT' : 'DRIVER_ERROR')
    : error instanceof z.ZodError ? 'INVALID_ARGUMENT'
    : 'TOOL_ERROR';
  const baseDetails: Record<string, unknown> = error instanceof StructuredMcpError ? { ...error.details }
    : error instanceof BoardError ? { ...(error.details as Record<string, unknown>) }
    : error instanceof DriverError ? { driver: error.driver, exitCode: error.exitCode, timed_out: error.timedOut }
    : {};
  const message = error instanceof Error ? error.message : String(error);
  const details: Record<string, unknown> = {
    ...baseDetails,
    run_id: runId,
    member_id: memberId,
    elapsed_ms: Math.max(0, Date.now() - startedAt),
  };

  try {
    if (db.isOpen) {
      const memberRow = getMember(db, swarmId, memberId);
      const swarmRow = getSwarm(db, swarmId);
      const canResume = Boolean(memberRow.session_id?.trim());
      details.can_resume = canResume;
      if (memberRow.worktree_path) {
        const wt = await summarizeWorktreeDirtyState(memberRow.worktree_path, memberRow.branch_name, swarmRow.base_commit);
        if (wt) {
          details.worktree_summary = wt;
          const aheadNote = wt.commits_ahead !== null ? ` (${wt.commits_ahead} commit(s) ahead)` : '';
          if (!wt.clean) {
            details.hint = canResume
              ? `Worktree has ${wt.total_dirty_files} uncommitted change(s)${aheadNote}. Call swarm_dispatch(member_id=${JSON.stringify(memberId)}, resume=true, ...) to finish tests and git commit.`
              : `Worktree has ${wt.total_dirty_files} uncommitted change(s)${aheadNote}. Start a fresh swarm_dispatch(member_id=${JSON.stringify(memberId)}, ...) in the preserved worktree to finish tests and git commit.`;
          } else {
            details.hint = `Worktree is clean${aheadNote}.`
              + (canResume ? ` Call swarm_dispatch(member_id=${JSON.stringify(memberId)}, resume=true, ...) if follow-up is needed.` : '');
          }
        }
      } else if (canResume && error instanceof DriverError && error.timedOut) {
        details.hint = `Session was saved before timeout. You can resume with swarm_dispatch(member_id=${JSON.stringify(memberId)}, resume=true, ...), or start a fresh session if switching stages.`;
      }
    }
  } catch { /* Never mask original failure when collecting diagnostics. */ }

  return { code, message, details };
}

async function startManagedDispatch(params: {
  root: string;
  dbPath: string;
  swarmId: string;
  memberId: string;
  prompt: string;
  dispatchOpts: DispatchOptions;
}): Promise<ManagedRun> {
  const { root, dbPath, swarmId, memberId, prompt, dispatchOpts } = params;
  const runner = await import('../orchestrator/runner.ts');
  const runId = dispatchOpts.runId ?? randomUUID();
  const startedAt = Date.now();
  const timeoutMs = dispatchOpts.timeoutMs ?? MCP_DISPATCH_TIMEOUT_MS;
  const blind = Boolean(dispatchOpts.blind);
  const key = runKey(root, swarmId, memberId);
  const runtimeDir = join(root, '.x-swarm', 'runtime', memberId);

  const jobDb = openBoardDb(dbPath);
  let reserved = false;
  let rawPromise: Promise<AgentRunResult>;
  try {
    rawPromise = runner.dispatchMember(jobDb, swarmId, memberId, prompt, {
      ...dispatchOpts,
      runId,
      startedAt,
      timeoutMs,
      onReserved: () => { reserved = true; },
    });
  } catch (syncError) {
    jobDb.close();
    throw syncError;
  }

  if (!reserved) {
    try {
      await rawPromise;
    } finally {
      if (jobDb.isOpen) jobDb.close();
    }
  }

  const run: ManagedRun = {
    key,
    root,
    swarmId,
    memberId,
    runId,
    startedAt,
    timeoutMs,
    blind,
    settled: false,
    done: null as unknown as Promise<ManagedOutcome>,
  };
  activeRuns.set(key, run);

  run.done = (async (): Promise<ManagedOutcome> => {
    try {
      const res = await rawPromise;
      const payload = formatDispatchResult(res, { runId, memberId });
      const outcome: ManagedOutcome = { ok: true, payload };
      run.outcome = outcome;
      run.settled = true;
      writeLastRunRecord(runtimeDir, {
        swarm_id: swarmId,
        member_id: memberId,
        run_id: runId,
        started_at: startedAt,
        finished_at: Date.now(),
        timeout_ms: timeoutMs,
        ok: true,
        result: blind
          ? { ...payload, text: '[blind draft run completed; call blind_reveal and board_read]' }
          : payload,
      });
      return outcome;
    } catch (error) {
      const structured = await formatManagedFailure(jobDb, swarmId, memberId, runId, startedAt, error);
      const outcome: ManagedOutcome = { ok: false, error: structured };
      run.outcome = outcome;
      run.settled = true;
      writeLastRunRecord(runtimeDir, {
        swarm_id: swarmId,
        member_id: memberId,
        run_id: runId,
        started_at: startedAt,
        finished_at: Date.now(),
        timeout_ms: timeoutMs,
        ok: false,
        error: structured,
      });
      return outcome;
    } finally {
      rememberFinishedRun(run);
      try { if (jobDb.isOpen) jobDb.close(); } catch { /* ignore */ }
    }
  })();

  return run;
}

async function coordinate(name: string, args: unknown) {
  if (!Object.hasOwn(all, name)) throw new BoardError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  const { repo_root, swarm_id } = location.parse(args);
  const root = realpathSync(repo_root), dir = join(root, '.x-swarm'), path = join(dir, 'board.db');
  if (!existsSync(join(root, '.git')) || [dir, path].some(p => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new BoardError('INVALID_ARGUMENT', 'Expected a Git repository root with a local board');
  }
  if (name !== 'swarm_init' && !existsSync(path)) throw new BoardError('UNKNOWN_SWARM', 'No swarm board');
  if (name === 'swarm_init') {
    control.swarm_init.parse(args);
    try {
      execFileSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
    } catch {
      throw new BoardError('INVALID_ARGUMENT', 'Git repository has no commits yet (git rev-parse HEAD failed)');
    }
  }
  const db = openBoardDb(path);
  try {
    if (name === 'swarm_init') {
      const existing = db.prepare(`SELECT id FROM swarms WHERE status = 'ACTIVE' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
      if (existing) throw new BoardError('SWARM_ALREADY_ACTIVE', '请先续办或完结现有 Swarm', { swarm_id: existing.id });
      const { goal, preset_path, dynamic, coordinator_profile_id, members } = control.swarm_init.parse(args);
      const { initSwarm } = await import('../orchestrator/runner.ts');
      const agentPool = getAnnotatedAgentPool();
      if (preset_path || dynamic === false) {
        const { resolveRosterPath } = await import('../orchestrator/coordinator.ts');
        const discovered = resolveRosterPath(root, preset_path);
        const preset = discovered ?? resolve(fileURLToPath(new URL('../../', import.meta.url)), 'presets/default-ultra.yaml');
        if (!loadPreset(preset).members.some(m => m.member_id === 'coordinator' && m.role === 'coordinator')) {
          throw new BoardError('INVALID_ARGUMENT', 'Preset must bind coordinator to the coordinator role');
        }
        return { swarm_id: await initSwarm(db, root, goal, preset), status: 'ACTIVE', agent_pool: agentPool };
      }
      if (dynamic !== true && members === undefined && !coordinator_profile_id) {
        const { resolveRosterPath } = await import('../orchestrator/coordinator.ts');
        const repoRoster = resolveRosterPath(root);
        if (repoRoster) {
          if (!loadPreset(repoRoster).members.some(m => m.member_id === 'coordinator' && m.role === 'coordinator')) {
            throw new BoardError('INVALID_ARGUMENT', 'Preset must bind coordinator to the coordinator role');
          }
          return { swarm_id: await initSwarm(db, root, goal, repoRoster), status: 'ACTIVE', agent_pool: agentPool };
        }
      }
      return {
        swarm_id: await initSwarm(db, root, goal, { dynamic: true, coordinator_profile_id, members }),
        status: 'ACTIVE',
        agent_pool: agentPool,
      };
    }
    const swarmId = swarm_id ?? db.prepare('SELECT id FROM swarms ORDER BY updated_at DESC, rowid DESC LIMIT 1').get()?.id;
    if (typeof swarmId !== 'string') throw new BoardError('UNKNOWN_SWARM', 'No swarm');
    const ctx = { db, swarmId, callerId: 'coordinator' };
    const swarm = getSwarm(db, swarmId);
    if (swarm.repo_root !== root || getMember(db, swarmId, ctx.callerId).role !== 'coordinator') {
      throw new BoardError('FORBIDDEN_ROLE', 'Mismatched coordinator binding');
    }
    if (name === 'swarm_status') {
      const catalog = discoverLocalCatalogSync();
      const rawMembers = db.prepare(`SELECT member_id, role, driver, model, effort, mode, status, worktree_path, branch_name, updated_at
        FROM members WHERE swarm_id = ? ORDER BY rowid`).all(swarmId) as Array<Record<string, unknown>>;
      const members = rawMembers.map(m => {
        const memberId = String(m.member_id);
        const isWorking = m.status === 'working';
        const activity = isWorking ? readMemberActivity(root, swarmId, memberId) : null;
        const active = isWorking ? activeRuns.get(runKey(root, swarmId, memberId)) : undefined;
        const meta = isWorking ? readMemberRunMeta(root, swarmId, memberId) : null;
        const startedAt = active?.startedAt ?? meta?.started_at ?? (isWorking ? Date.parse(String(m.updated_at ?? '')) : NaN);
        const elapsed_ms = isWorking && Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null;
        const run_id = isWorking ? (active?.runId ?? meta?.run_id ?? null) : null;
        const { updated_at: _updatedAt, ...rest } = m;
        const effortInfo = resolveEffectiveEffort({
          driver: String(m.driver) as DriverName,
          model: typeof m.model === 'string' ? m.model : null,
          effort: typeof m.effort === 'string' ? (m.effort as EffortLevel) : null,
        }, catalog.drivers[String(m.driver) as DriverName]);
        return {
          ...rest,
          effective_effort: effortInfo.effective_effort,
          ...(effortInfo.effort_warning ? { effort_warning: effortInfo.effort_warning } : {}),
          activity,
          elapsed_ms,
          run_id,
        };
      });
      const agent_pool = getAnnotatedAgentPool(catalog);
      return { ...swarm, swarm_id: swarmId, members, agent_pool };
    }
    if (name === 'swarm_wait') {
      const { member_id, run_id, timeout_ms } = control.swarm_wait.parse(args);
      const memberRow = getMember(db, swarmId, member_id);
      const waitMs = timeout_ms ?? MCP_SAFE_WAIT_MS;
      const key = runKey(root, swarmId, member_id);

      if (run_id) {
        const byId = recentRunsById.get(run_id);
        if (byId && byId.key === key && byId.settled && byId.outcome) {
          return unwrapOutcome(byId.outcome);
        }
      }

      const active = activeRuns.get(key);
      if (active) {
        if (run_id && active.runId !== run_id) {
          throw new BoardError('RUN_MISMATCH', `Active run for ${member_id} is ${active.runId}, not ${run_id}`, {
            active_run_id: active.runId,
            requested_run_id: run_id,
          });
        }
        const raced = await raceWithTimeout(active.done, waitMs);
        if (raced === TIMED_OUT_WAIT) {
          return buildWorkingResponse(root, swarmId, member_id, active.runId, active.startedAt, active.timeoutMs);
        }
        return unwrapOutcome(raced);
      }

      if (memberRow.status !== 'working') {
        const latest = latestRunByKey.get(key);
        if (latest && latest.settled && latest.outcome && (!run_id || latest.runId === run_id)) {
          return unwrapOutcome(latest.outcome);
        }
        const persisted = readLastRunRecord(root, swarmId, member_id);
        if (persisted && (!run_id || persisted.run_id === run_id)) {
          if (persisted.ok && persisted.result) return persisted.result;
          if (!persisted.ok && persisted.error) {
            throw new StructuredMcpError(persisted.error.code, persisted.error.message, persisted.error.details);
          }
        }
        if (run_id) {
          throw new BoardError('UNKNOWN_RUN', `No recorded run ${run_id} for ${member_id}`);
        }
        const worktreeSummary = memberRow.worktree_path
          ? await summarizeWorktreeDirtyState(memberRow.worktree_path, memberRow.branch_name, swarm.base_commit)
          : null;
        return {
          status: memberRow.status,
          in_progress: false,
          member_id,
          can_resume: Boolean(memberRow.session_id?.trim()),
          ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
        };
      }

      // Cross-process fallback: member is marked working by another dispatcher process.
      const deadline = Date.now() + waitMs;
      for (;;) {
        const current = getMember(db, swarmId, member_id);
        const runMeta = readMemberRunMeta(root, swarmId, member_id);
        if (current.status !== 'working') {
          let persisted = readLastRunRecord(root, swarmId, member_id);
          if ((!persisted || (run_id && persisted.run_id !== run_id)) && Date.now() < deadline) {
            await delay(Math.min(150, Math.max(0, deadline - Date.now())));
            persisted = readLastRunRecord(root, swarmId, member_id);
          }
          if (persisted && (!run_id || persisted.run_id === run_id)) {
            if (persisted.ok && persisted.result) return persisted.result;
            if (!persisted.ok && persisted.error) {
              throw new StructuredMcpError(persisted.error.code, persisted.error.message, persisted.error.details);
            }
          }
          const worktreeSummary = current.worktree_path
            ? await summarizeWorktreeDirtyState(current.worktree_path, current.branch_name, swarm.base_commit)
            : null;
          return {
            status: current.status,
            in_progress: false,
            member_id,
            can_resume: Boolean(current.session_id?.trim()),
            ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
          };
        }
        if (run_id && runMeta?.run_id && runMeta.run_id !== run_id) {
          throw new BoardError('RUN_MISMATCH', `Active run for ${member_id} is ${runMeta.run_id}, not ${run_id}`, {
            active_run_id: runMeta.run_id,
            requested_run_id: run_id,
          });
        }
        if (runMeta && runMeta.pid !== process.pid && !isProcessAlive(runMeta.pid)) {
          const worktreeSummary = current.worktree_path
            ? await summarizeWorktreeDirtyState(current.worktree_path, current.branch_name, swarm.base_commit)
            : null;
          throw new StructuredMcpError(
            'PROCESS_EXITED',
            `Dispatcher process (pid=${runMeta.pid}) for ${member_id} exited unexpectedly while member was working`,
            {
              member_id,
              run_id: runMeta.run_id,
              stale_pid: runMeta.pid,
              can_resume: Boolean(current.session_id?.trim()),
              ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
              hint: `Re-dispatching ${member_id} will automatically reap the stale working lock.`,
            },
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const rawUpdated = db.prepare('SELECT updated_at FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, member_id)?.updated_at;
          const startedAt = runMeta?.started_at ?? Date.parse(String(rawUpdated ?? ''));
          return buildWorkingResponse(
            root, swarmId, member_id,
            runMeta?.run_id ?? null,
            Number.isFinite(startedAt) ? startedAt : null,
            runMeta?.timeout_ms ?? null,
          );
        }
        await delay(Math.min(300, remaining));
      }
    }
    if (name === 'swarm_finish') return finish(ctx);
    if (name === 'add_member') {
      const spec = control.add_member.parse(args);
      return immediate(db, () => {
        requireActive(db, swarmId);
        const roleCount = Number(db.prepare('SELECT count(*) n FROM members WHERE swarm_id = ? AND role = ?').get(swarmId, spec.role)?.n ?? 0);
        const agent = resolveMemberAgent(readRoleDefaults().defaults, spec, roleCount);
        const added = addMember(ctx, { member_id: spec.member_id, role: spec.role, mode: spec.mode, ...agent });
        const enriched = enrichAgentEffort(added, discoverLocalCatalogSync());
        return spec.profile_id ? { ...enriched, profile_id: spec.profile_id } : enriched;
      });
    }
    if (name === 'remove_member') {
      const { member_id } = control.remove_member.parse(args);
      return immediate(db, () => {
        requireActive(db, swarmId);
        return removeMember(ctx, member_id);
      });
    }
    if (name === 'switch_member') {
      const parsed = coordinatorSwitchMember.parse(args);
      const catalog = discoverLocalCatalogSync();
      if (parsed.profile_id) {
        const current = getMember(db, swarmId, parsed.member_id);
        const resolved = resolveProfileAgent(readRoleDefaults().defaults, current.role, parsed.profile_id, {
          driver: parsed.driver,
          model: parsed.model,
          effort: parsed.effort,
        });
        const switched = await callTool(ctx, 'switch_member', {
          member_id: parsed.member_id,
          driver: resolved.driver,
          model: resolved.model,
          effort: resolved.effort,
        }) as Record<string, unknown>;
        const effortInfo = resolveEffectiveEffort(resolved, catalog.drivers[resolved.driver]);
        return {
          ...switched,
          profile_id: parsed.profile_id,
          effective_effort: effortInfo.effective_effort,
          ...(effortInfo.effort_warning ? { effort_warning: effortInfo.effort_warning } : {}),
        };
      }
      const switched = await callTool(ctx, 'switch_member', parsed) as Record<string, unknown>;
      const updated = getMember(db, swarmId, parsed.member_id);
      const effortInfo = resolveEffectiveEffort(updated, catalog.drivers[updated.driver]);
      return {
        ...switched,
        effective_effort: effortInfo.effective_effort,
        ...(effortInfo.effort_warning ? { effort_warning: effortInfo.effort_warning } : {}),
      };
    }
    if (name === 'cast_verdict') z.object({ finding_ref: text }).parse(args);
    if (Object.hasOwn(schemas, name)) return await callTool(ctx, name, args);
    requireActive(db, swarmId);
    const check = (id: string, readonly = false) => {
      const m = getMember(db, swarmId, id);
      if (m.role === 'coordinator') throw new BoardError('FORBIDDEN_ROLE', 'Cannot dispatch a coordinator');
      if (!readonly && m.mode === 'write') requireApproval(ctx, 'PRE_AUDIT');
    };
    if (name === 'swarm_dispatch') {
      const {
        member_id, prompt, target_member_id, wake_mentions, timeout_ms,
        async: runAsync, wait_ms, record_on_board, stage, round, ...options
      } = control.swarm_dispatch.parse(args);
      check(member_id, options.readonly);
      const run = await startManagedDispatch({
        root,
        dbPath: path,
        swarmId,
        memberId: member_id,
        prompt,
        dispatchOpts: {
          ...options,
          timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
          targetMemberId: target_member_id,
          wakeMentions: wake_mentions,
          recordOnBoard: record_on_board,
          stage,
          round,
        },
      });
      if (runAsync) {
        return buildWorkingResponse(root, swarmId, member_id, run.runId, run.startedAt, run.timeoutMs);
      }
      const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const raced = await raceWithTimeout(run.done, waitBudget);
      if (raced === TIMED_OUT_WAIT) {
        return buildWorkingResponse(root, swarmId, member_id, run.runId, run.startedAt, run.timeoutMs);
      }
      return unwrapOutcome(raced);
    }
    if (name === 'swarm_wake_mentions') {
      const { event_id, wake_mentions, timeout_ms, wait_ms } = control.swarm_wake_mentions.parse(args);
      const runner = await import('../orchestrator/runner.ts');
      const jobDb = openBoardDb(path);
      const jobPromise = (async (): Promise<ManagedOutcome> => {
        try {
          const woken = await runner.wakeMentionedMembers(jobDb, swarmId, event_id, {
            keepWorktree: true,
            timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
            wakeMentions: wake_mentions,
          });
          return {
            ok: true,
            payload: {
              event_id,
              woken: woken.map(w => ({ member_id: w.member_id, resumed: w.resumed, ...formatDispatchResult(w.result) })),
            },
          };
        } catch (error) {
          const code = error instanceof BoardError ? error.code
            : error instanceof DriverError ? (error.timedOut ? 'DRIVER_TIMEOUT' : 'DRIVER_ERROR')
            : 'TOOL_ERROR';
          const details = error instanceof BoardError ? { ...(error.details as Record<string, unknown>) }
            : error instanceof DriverError ? { driver: error.driver, exitCode: error.exitCode, timed_out: error.timedOut }
            : {};
          return { ok: false, error: { code, message: error instanceof Error ? error.message : String(error), details } };
        } finally {
          try { if (jobDb.isOpen) jobDb.close(); } catch { /* ignore */ }
        }
      })();
      backgroundJobs.add(jobPromise);
      void jobPromise.finally(() => backgroundJobs.delete(jobPromise));
      const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const raced = await raceWithTimeout(jobPromise, waitBudget);
      if (raced === TIMED_OUT_WAIT) {
        const working = db.prepare(`SELECT member_id FROM members WHERE swarm_id = ? AND status = 'working' AND role != 'coordinator' ORDER BY rowid`)
          .all(swarmId).map(r => String(r.member_id));
        return {
          status: 'working',
          in_progress: true,
          event_id,
          working_members: working,
          hint: 'Mentioned members are still running in the background. Inspect swarm_status or call swarm_wait(member_id=...) for each working member.',
        };
      }
      return unwrapOutcome(raced);
    }
    if (name === 'swarm_blind_round') {
      const { blind_group, prompts, timeout_ms, wait_ms } = control.swarm_blind_round.parse(args);
      const ids = Object.keys(prompts);
      if (ids.length < 2) throw new BoardError('INVALID_ARGUMENT', 'Blind round requires at least two members');
      for (const id of ids) {
        check(id, true);
        precheckMemberIdle(db, root, id);
      }
      const runs = await Promise.all(ids.map(id => startManagedDispatch({
        root,
        dbPath: path,
        swarmId,
        memberId: id,
        prompt: `${prompts[id]}\nUse x_swarm blind_submit with blind_group=${JSON.stringify(blind_group)}, then call board_read.`,
        dispatchOpts: {
          readonly: true,
          blind: true,
          keepWorktree: true,
          recordOnBoard: false,
          timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
        },
      })));
      const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const raced = await raceWithTimeout(Promise.all(runs.map(r => r.done)), waitBudget);
      if (raced === TIMED_OUT_WAIT) {
        return {
          status: 'working',
          in_progress: true,
          blind_group,
          members: runs.map(r => r.settled
            ? { member_id: r.memberId, run_id: r.runId, status: r.outcome?.ok ? 'completed' : 'error' }
            : buildWorkingResponse(root, swarmId, r.memberId, r.runId, r.startedAt, r.timeoutMs)),
          hint: 'One or more blind-round members are still running. Call swarm_wait(member_id=..., run_id=...) for each working member, then call blind_reveal.',
        };
      }
      const failures = raced.filter((o): o is Extract<ManagedOutcome, { ok: false }> => !o.ok);
      if (failures.length === 1) throw new StructuredMcpError(failures[0].error.code, failures[0].error.message, failures[0].error.details);
      if (failures.length > 1) {
        throw new StructuredMcpError(failures[0].error.code, failures.map(f => f.error.message).join('; '), {
          failures: failures.map(f => f.error),
        });
      }
      return raced.map(o => (o as Extract<ManagedOutcome, { ok: true }>).payload);
    }
    const { member_ids, summary, user_verbatim, timeout_ms, wait_ms } = control.swarm_resume_feedback.parse(args);
    if (new Set(member_ids).size !== member_ids.length) {
      throw new BoardError('INVALID_ARGUMENT', 'Duplicate member_ids');
    }
    for (const id of member_ids) check(id);
    immediate(db, () => {
      requireActive(db, swarmId);
      for (const id of member_ids) {
        precheckMemberIdle(db, root, id);
        const m = getMember(db, swarmId, id);
        if (!m.session_id?.trim()) throw new BoardError('NO_SESSION', `No session to resume for ${id}`);
      }
      appendEvent({ db, swarmId, callerId: 'user' }, 'user_feedback', {
        summary,
        user_verbatim,
        target_members: member_ids,
      });
    });
    const feedbackPrompt = `【上轮汇总结论】\n${summary}\n\n【用户原话（请逐字核对响应）】\n${user_verbatim}`;
    const runs = await Promise.all(member_ids.map(id => startManagedDispatch({
      root,
      dbPath: path,
      swarmId,
      memberId: id,
      prompt: feedbackPrompt,
      dispatchOpts: {
        resume: true,
        keepWorktree: true,
        recordOnBoard: false,
        timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
      },
    })));
    const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
    const raced = await raceWithTimeout(Promise.all(runs.map(r => r.done)), waitBudget);
    if (raced === TIMED_OUT_WAIT) {
      return {
        status: 'working',
        in_progress: true,
        members: runs.map(r => r.settled
          ? { member_id: r.memberId, run_id: r.runId, status: r.outcome?.ok ? 'completed' : 'error' }
          : buildWorkingResponse(root, swarmId, r.memberId, r.runId, r.startedAt, r.timeoutMs)),
        hint: 'One or more resumed members are still running. Call swarm_wait(member_id=..., run_id=...) for each working member.',
      };
    }
    const failures = raced.filter((o): o is Extract<ManagedOutcome, { ok: false }> => !o.ok);
    if (failures.length === 1) throw new StructuredMcpError(failures[0].error.code, failures[0].error.message, failures[0].error.details);
    if (failures.length > 1) {
      throw new StructuredMcpError(failures[0].error.code, failures.map(f => f.error.message).join('; '), {
        failures: failures.map(f => f.error),
      });
    }
    return raced.map(o => (o as Extract<ManagedOutcome, { ok: true }>).payload);
  } finally { db.close(); }
}

startStdioMcpServer({
  name: 'x_swarm',
  version: '1.0.0',
  listTools,
  async callTool({ params }) {
    try {
      const args = params.arguments ?? {};
      const result = member ? await callTool(member, params.name, args) : await coordinate(params.name, args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const code = error instanceof StructuredMcpError ? error.code
        : error instanceof BoardError ? error.code
        : error instanceof DriverError ? (error.timedOut ? 'DRIVER_TIMEOUT' : 'DRIVER_ERROR')
        : error instanceof z.ZodError ? 'INVALID_ARGUMENT'
        : 'TOOL_ERROR';
      const details = error instanceof StructuredMcpError ? error.details
        : error instanceof BoardError ? error.details
        : error instanceof DriverError ? { driver: error.driver, exitCode: error.exitCode, timed_out: error.timedOut }
        : {};
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, code, details }) }] };
    }
  },
  onSignal: async () => {
    await terminateActiveChildren(1200);
    await drainManagedRuns(1500);
  },
  onClose: () => {
    member?.db.close();
    if (!member && (activeRuns.size > 0 || backgroundJobs.size > 0)) {
      void terminateActiveChildren(1200);
    }
  },
});
