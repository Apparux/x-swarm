import { execFileSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from '../vendor/zod.mjs';
import { startStdioMcpServer, type McpToolAnnotations, type McpToolDefinition } from './stdio.ts';
import {
  addMember, appendEvent, BoardError, getFinalAuditApprovalState, getMember, getSwarm, getSwarmBreakerLimits,
  immediate, MAX_BREAKER_LIMIT, MIN_BREAKER_LIMIT, now, openBoardDb, removeMember, requireActive, summarizeSwarmUsage,
  type Member, type SwarmConfig, type ToolContext,
} from '../db/board.ts';
import {
  readLastRunRecord, readMemberActivity, readMemberRunMeta, writeLastRunRecord,
  type EffortSource, type MemberRunMeta,
} from '../drivers/activity.ts';
import { discoverLocalCatalogSync, resolveEffectiveEffort, type CatalogSnapshot } from '../drivers/catalog.ts';
import { diagnoseDriverError, formatDiagnosisHint } from '../drivers/diagnostics.ts';
import {
  HIGH_TIMEOUT_EFFORTS, MCP_MAX_DISPATCH_TIMEOUT_MS, MCP_SAFE_WAIT_MS, resolveDefaultTimeoutMs, terminateActiveChildren,
} from '../drivers/spawn.ts';
import {
  BLIND_ACTIVITY_TEXT, DRIVER_CLI_EFFORTS, DriverError, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver, X_SWARM_TOOLS,
  type AgentRunResult, type DriverName, type DriverTiming, type EffortLevel, type LiveActivity,
} from '../drivers/types.ts';
import { getEnabledAgentPool, profileIdPattern, readRoleDefaults, resolveMemberAgent, resolveProfileAgent } from '../orchestrator/defaults.ts';
import { driverSchema, effortSchema, loadPreset, memberIdPattern, modeSchema, refineDriverEffort } from '../orchestrator/preset.ts';
import type { DispatchOptions, DispatchTelemetry } from '../orchestrator/runner.ts';
import { runSwarmDoctor } from '../orchestrator/doctor.ts';
import {
  bindLeadConversation, CONVERSATION_UUID_RE, enqueueWakeEvent, readLeadBinding, readWakeHealth,
} from '../orchestrator/wake-queue.ts';
import { preflightWorktreeMerge, summarizeWorktreeDirtyState } from '../orchestrator/worktree.ts';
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
const XSWARM_UI_URL = 'sidecar://x-swarm/xswarm_panel/';
const XSWARM_UI_LINK = `[Open the X-Swarm UI](${XSWARM_UI_URL})`;
const XSWARM_UI_HINT = '在 Antigravity Desktop App / Mobile 中，请在启动后的首条进度消息中单独一行输出 ui_link（一次即可，不重复刷屏）；纯终端 CLI 勿输出。';
const text = z.string().trim().min(1);
const timeoutMs = z.int().min(5_000).max(MCP_MAX_DISPATCH_TIMEOUT_MS).optional();
const waitMsSchema = z.int().min(1_000).max(MCP_SAFE_WAIT_MS).optional();
const breakerLimitSchema = z.int().min(MIN_BREAKER_LIMIT).max(MAX_BREAKER_LIMIT).optional();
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
    pre_audit_max_rounds: breakerLimitSchema,
    final_audit_max_rounds: breakerLimitSchema,
    budget_max_tokens: z.int().positive().optional(),
    budget_max_cost_usd: z.number().positive().optional(),
    lead_conversation_id: z.string().trim().regex(CONVERSATION_UUID_RE, 'Expected a valid conversation UUID').optional(),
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
    member_id: text.optional(),
    member_ids: z.array(text).min(1).max(32).optional(),
    run_id: text.optional(),
    mode: z.enum(['any', 'all']).optional(),
    timeout_ms: waitMsSchema,
  }).superRefine((val, ctx) => {
    const hasSingle = val.member_id !== undefined;
    const hasMulti = val.member_ids !== undefined;
    if (hasSingle === hasMulti) {
      ctx.addIssue({ code: 'custom', path: ['member_id'], message: 'Provide exactly one of member_id or member_ids' });
      return;
    }
    if (hasMulti) {
      if (val.run_id !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['run_id'], message: 'run_id is only supported with single member_id' });
      }
      if (new Set(val.member_ids!).size !== val.member_ids!.length) {
        ctx.addIssue({ code: 'custom', path: ['member_ids'], message: 'Duplicate member_ids' });
      }
    }
    if (hasSingle && val.mode !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['mode'], message: 'mode is only supported with member_ids' });
    }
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
  swarm_bind_lead: z.object({
    conversation_id: z.string().trim().regex(CONVERSATION_UUID_RE, 'Expected a valid conversation UUID'),
  }),
  swarm_doctor: z.object({}),
  worktree_preflight: z.object({
    member_id: text,
  }),
  swarm_finish: z.object({}),
};
const dispatchTimeoutDescription = 'timeout_ms 5000–900000; write default 300000, readonly/verify/blind default 150000. For effective_effort xhigh/max/ultra/persistent, defaults are 600000 and 300000 respectively.';
const descriptions = {
  board_read: 'Read visible events after a cursor; reread from zero after blind reveal. max_bytes accepts 1–262144 (default 32768); values below 1024 round up to 1024.',
  board_post: 'Append a message to the shared board. Optionally attach up to 8 deduplicated workspace-relative artifact_paths.',
  blind_submit: 'Submit one private draft per group, hidden from others until reveal.',
  blind_reveal: 'Coordinator: reveal a group when all expected members have submitted. The files index lists event_id, sender_id, content_bytes, content_md_path and content_md_rel_path (null if not exported). Each revealed_events entry keeps content and metadata; drafts >= 4 KiB exported to .md omit duplicate payload_json. Other entries keep payload_json and omit paths.',
  cast_verdict: 'Verifier or coordinator: record a review verdict with a reason. In PRE_AUDIT, target_member_id may be "coordinator" or the design owner; in FINAL_AUDIT, the coordinator must cast APPROVE individually for each write worker with a bound worktree or branch (target_member_id=<worker_id>).',
  get_worktree_diff: 'Inspect one member’s diff, changed_files, commits_ahead, and untracked_files relative to the swarm base (metadata precedes diff; supports stat_only=true and paths=[...] filter).',
  switch_member: 'Coordinator: change an idle member’s agent profile (profile_id) or driver/model/effort settings. Prefer profile_id from agent_pool; never downgrade a member’s configured effort unless explicitly requested by the user.',
  swarm_init: 'Create a swarm dynamically by default (coordinator-only, returning configured candidate agent_pool for flexible on-demand dispatch) or from an explicit preset_path / repo roster.yaml. Supports optional per-stage breaker limits pre_audit_max_rounds and final_audit_max_rounds (1–10, default 3), optional budget_max_tokens / budget_max_cost_usd, and optional lead_conversation_id for agentapi auto-wake.',
  swarm_status: 'Inspect swarm, active members (including live activity, elapsed_ms, effective_effort, and run_id while working), breaker_limits, usage/budget summary, wake_health, and configured candidate agent_pool. Omit swarm_id to select the latest swarm.',
  add_member: 'Coordinator: dynamically add a named worker or verifier (readonly or verify test mode). Prefer profile_id from agent_pool so the user’s configured driver/model/effort stay strictly locked (profile_id cannot be combined with conflicting overrides), or specify driver/model/effort directly only when requested by the user.',
  remove_member: 'Coordinator: remove an idle member with no attached worktree or branch.',
  swarm_dispatch: `Dispatch one member strictly using its locked configured effort (per-dispatch effort override is disabled). ${dispatchTimeoutDescription} Supports target_member_id for verifiers, wake_mentions, async:true or bounded wait_ms (1000–120000, default 120000) so long runs return status="working"+run_id before MCP 180s timeout (continue via swarm_wait). Defaults record_on_board=true (with optional stage/round) to auto-post the reply and return event_id for cast_verdict.finding_ref. Prefer resume=true only for same-stage, same-directory follow-ups; use a fresh session when switching stages (e.g. PRE_AUDIT -> FINAL_AUDIT) or changing target_member_id. Verify reports workspace_modified and Codex verify_tmpdir_cleaned. Recovered Codex tool failures appear in non_fatal_tool_errors.`,
  swarm_wait: 'Coordinator: wait up to timeout_ms (1000–120000, default 120000) for one member (member_id, optional run_id) OR multiple members in a single call (member_ids with mode="any"|"all", default "any" to wake immediately on first settled member without serial blocking). Returns final results and live snapshots (activity, stdout_bytes, last_output_ms_ago, plus worktree_summary for running non-blind write members when available).',
  swarm_blind_round: `Dispatch readonly blind drafts keyed by member ID, strictly using each member’s configured effort (per-dispatch effort override is disabled). ${dispatchTimeoutDescription} Check submitted_members and missing_members even on errors. Reveal separately (single-call wait_ms <= 120000, continue via swarm_wait(member_ids=[...]) if still working).`,
  swarm_resume_feedback: `Resume members with a summary and verbatim user feedback, strictly using each member’s configured effort (per-dispatch effort override is disabled). ${dispatchTimeoutDescription} Single-call wait_ms <= 120000, continue via swarm_wait(member_ids=[...]) if still working.`,
  swarm_wake_mentions: `Wake members @mentioned in a board message event, resuming their saved session_id automatically. ${dispatchTimeoutDescription} Single-call wait_ms <= 120000; continue via swarm_wait(member_ids=[...]) if multiple members remain working.`,
  swarm_bind_lead: 'Coordinator: bind the current Antigravity conversation UUID to enable optional agentapi auto-wake notifications when background members settle.',
  swarm_doctor: 'Coordinator: run read-only diagnostics covering Node/Git environment, plugin manifest consistency, local CLI drivers & Codex sandbox mode, SQLite WAL quick_check, worktree residue, wake channel health, and recent workspaces.',
  worktree_preflight: 'Coordinator: run a non-destructive git merge-tree --write-tree conflict preflight for one write member’s branch, returning conflict_files, changed_files, out_of_scope_files (from plan.json task_meta.owned_paths), and confirmation_tokens.',
  swarm_finish: 'Verify PRE_AUDIT and per-write-worker FINAL_AUDIT APPROVE (rejects with AUDIT_REQUIRED and details.missing_members when any write worker with a worktree/branch lacks a post-PRE_AUDIT coordinator FINAL_AUDIT APPROVE), verify branch integration, remove clean worktrees, mark COMPLETED, and return closing summary.',
};
const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const READ_ONLY_TOOLS = new Set(['swarm_wait', 'swarm_status', 'board_read', 'get_worktree_diff', 'swarm_doctor', 'worktree_preflight']);
const all = { ...schemas, ...control,
  switch_member: member ? schemas.switch_member : coordinatorSwitchMember,
  cast_verdict: member ? schemas.cast_verdict : schemas.cast_verdict.extend({ finding_ref: text }),
};
const names = member ? X_SWARM_TOOLS : Object.keys(all) as (keyof typeof all)[];
let cachedTools: McpToolDefinition[] | null = null;
const listTools = () => {
  cachedTools ??= names.map(name => {
    const loc = name === 'swarm_init' ? repoOnly.shape : location.shape;
    const input = member ? all[name] : all[name].extend(loc);
    const tool: McpToolDefinition = {
      name,
      description: (member ? '' : guard) + descriptions[name],
      inputSchema: { ...z.toJSONSchema(input, { target: 'draft-7', io: 'input' }), type: 'object' as const },
    };
    if (READ_ONLY_TOOLS.has(name)) tool.annotations = READ_ONLY_ANNOTATIONS;
    return tool;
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

function buildFinishSummary(db: DatabaseSync, swarmId: string) {
  const roundCountStmt = db.prepare('SELECT COUNT(DISTINCT round) AS n FROM audit_verdicts WHERE swarm_id = ? AND stage = ?');
  const pre_audit_rounds = Number(roundCountStmt.get(swarmId, 'PRE_AUDIT')?.n ?? 0);
  const final_audit_rounds = Number(roundCountStmt.get(swarmId, 'FINAL_AUDIT')?.n ?? 0);
  const verdict_counts = {
    ACCEPT_FIX: 0,
    REJECT_OVERENGINEERING: 0,
    DEFER: 0,
    APPROVE: 0,
  };
  for (const row of db.prepare('SELECT verdict, COUNT(*) AS n FROM audit_verdicts WHERE swarm_id = ? GROUP BY verdict').all(swarmId)) {
    const v = String(row.verdict) as keyof typeof verdict_counts;
    if (Object.hasOwn(verdict_counts, v)) verdict_counts[v] = Number(row.n ?? 0);
  }
  const itemStmt = db.prepare(`SELECT id, stage, round, target_member_id, finding_ref, reason
    FROM audit_verdicts WHERE swarm_id = ? AND verdict = ? ORDER BY id ASC`);
  const mapItem = (row: Record<string, unknown>) => ({
    id: Number(row.id),
    stage: String(row.stage),
    round: Number(row.round),
    target_member_id: String(row.target_member_id),
    finding_ref: row.finding_ref === null || row.finding_ref === undefined ? null : String(row.finding_ref),
    reason: String(row.reason),
  });
  const deferred_items = (itemStmt.all(swarmId, 'DEFER') as Array<Record<string, unknown>>).map(mapItem);
  const rejected_items = (itemStmt.all(swarmId, 'REJECT_OVERENGINEERING') as Array<Record<string, unknown>>).map(mapItem);
  return {
    pre_audit_rounds,
    final_audit_rounds,
    verdict_counts,
    deferred_items,
    rejected_items,
  };
}

// M1's disposable-worktree cleanup uses --force. Keep dispatch excluded through non-forced removal.
function finish(ctx: ToolContext) {
  const { db, swarmId } = ctx;
  const outcome = immediate(db, () => {
    const { repo_root: root, base_commit } = requireActive(db, swarmId);
    const preId = requireApproval(ctx, 'PRE_AUDIT');
    const finalState = getFinalAuditApprovalState(db, swarmId, preId);
    if (!finalState.approved) {
      if (finalState.perWorker) {
        throw new BoardError(
          'AUDIT_REQUIRED',
          `Missing valid coordinator FINAL_AUDIT APPROVE for write worker(s): ${finalState.missing_members.join(', ')}`,
          { stage: 'FINAL_AUDIT', missing_members: finalState.missing_members },
        );
      }
      throw new BoardError('AUDIT_REQUIRED', 'Missing valid coordinator FINAL_AUDIT APPROVE');
    }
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
      } catch (error) { return { error }; } // Commit earlier successful removals, never mark partial cleanup complete.
      db.prepare('UPDATE members SET branch_name = NULL WHERE swarm_id = ? AND member_id = ?')
        .run(swarmId, tree.member_id);
    }
    db.prepare(`UPDATE swarms SET status = 'COMPLETED', updated_at = ${now} WHERE id = ?`).run(swarmId);
    return { summary: buildFinishSummary(db, swarmId) };
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  return { swarm_id: swarmId, status: 'COMPLETED', summary: outcome.summary };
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
  readonly: boolean;
  targetMemberId: string | null;
  stage: string | null;
  round: number | null;
  recordOnBoard: boolean;
  driver: DriverName;
  model: string | null;
  effort: EffortLevel | null;
  effectiveEffort: EffortLevel | null;
  effortSource: EffortSource;
  setupMs: number | null;
  stdoutBytes: number;
  lastOutputAt: number | null;
  lastActivity: LiveActivity | null;
  driverTiming: DriverTiming | null;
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

function validateEffortForMember(driver: DriverName, model: string | null, effort: EffortLevel | null) {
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
}

function buildTimingBreakdown(
  startedAt: number,
  timeoutMs: number,
  setupMs: number | null,
  driverTiming: DriverTiming | null,
  endedAt = Date.now(),
) {
  return {
    total_ms: Math.max(0, endedAt - startedAt),
    setup_ms: setupMs,
    driver_ms: driverTiming?.driver_ms ?? null,
    first_output_ms: driverTiming?.first_output_ms ?? null,
    last_output_ms_ago: driverTiming?.last_output_ms_ago ?? null,
    timeout_ms: driverTiming?.timeout_ms ?? timeoutMs,
    stdout_bytes: driverTiming?.stdout_bytes ?? null,
    stderr_bytes: driverTiming?.stderr_bytes ?? null,
  };
}

function formatDispatchResult(
  res: AgentRunResult,
  extra?: {
    runId?: string;
    memberId?: string;
    startedAt?: number;
    timeoutMs?: number;
    model?: string | null;
    effectiveEffort?: EffortLevel | null;
    effortSource?: EffortSource;
    setupMs?: number | null;
  },
) {
  const endedAt = Date.now();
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
  if (extra?.model !== undefined) out.model = extra.model;
  if (extra?.effectiveEffort !== undefined) out.effective_effort = extra.effectiveEffort;
  if (extra?.effortSource !== undefined) out.effort_source = extra.effortSource;
  if (extra?.startedAt !== undefined) {
    out.elapsed_ms = Math.max(0, endedAt - extra.startedAt);
    if (extra.timeoutMs !== undefined) {
      out.timing = buildTimingBreakdown(extra.startedAt, extra.timeoutMs, extra.setupMs ?? null, res.timing ?? null, endedAt);
    }
  } else if (res.timing) {
    out.timing = res.timing;
  }
  if (res.nonFatalToolErrors?.length) out.non_fatal_tool_errors = res.nonFatalToolErrors;
  if (typeof res.workspaceModified === 'boolean') out.workspace_modified = res.workspaceModified;
  if (typeof res.verifyTmpDirCleaned === 'boolean') out.verify_tmpdir_cleaned = res.verifyTmpDirCleaned;
  if (res.boardEventId !== undefined) out.event_id = res.boardEventId;
  if (res.boardRecorded) out.board_recorded = res.boardRecorded;
  if (res.boardTruncated) out.board_truncated = true;
  if (res.reportPath) out.report_path = res.reportPath;
  if (res.usage) out.usage = res.usage;
  return out;
}

type WorkingMeta = {
  runId: string | null;
  startedAt: number | null;
  timeoutMs: number | null;
  driver?: DriverName | null;
  model?: string | null;
  effectiveEffort?: EffortLevel | null;
  effortSource?: EffortSource | null;
  stdoutBytes?: number;
  lastOutputAt?: number | null;
};

function resolveWorkingMeta(
  memberRow: Member,
  active: ManagedRun | undefined,
  runMeta: MemberRunMeta | null,
  catalog: CatalogSnapshot,
  rawUpdatedAt?: unknown,
): WorkingMeta {
  if (active) {
    return {
      runId: active.runId,
      startedAt: active.startedAt,
      timeoutMs: active.timeoutMs,
      driver: active.driver,
      model: active.model,
      effectiveEffort: active.effectiveEffort,
      effortSource: active.effortSource,
      stdoutBytes: active.stdoutBytes,
      lastOutputAt: active.lastOutputAt,
    };
  }
  const driver = runMeta?.driver ?? memberRow.driver;
  const model = runMeta?.model !== undefined ? runMeta.model : memberRow.model;
  const effort = runMeta?.effort !== undefined ? runMeta.effort : memberRow.effort;
  const effortInfo = resolveEffectiveEffort({ driver, model, effort }, catalog.drivers[driver]);
  const startedAt = runMeta?.started_at ?? Date.parse(String(rawUpdatedAt ?? ''));
  return {
    runId: runMeta?.run_id ?? null,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    timeoutMs: runMeta?.timeout_ms ?? null,
    driver,
    model,
    effectiveEffort: runMeta?.effective_effort !== undefined ? runMeta.effective_effort : effortInfo.effective_effort,
    effortSource: runMeta?.effort_source ?? effortInfo.effort_source,
  };
}

function buildWorkingSnapshot(
  root: string,
  swarmId: string,
  memberId: string,
  meta: WorkingMeta,
) {
  const activity = readMemberActivity(root, swarmId, memberId);
  const elapsed_ms = meta.startedAt !== null && Number.isFinite(meta.startedAt)
    ? Math.max(0, Date.now() - meta.startedAt)
    : null;
  const remaining_timeout_ms = meta.timeoutMs !== null && elapsed_ms !== null
    ? Math.max(0, meta.timeoutMs - elapsed_ms)
    : null;
  const last_output_ms_ago = meta.stdoutBytes !== undefined
    ? (meta.lastOutputAt !== null && meta.lastOutputAt !== undefined
      ? Math.max(0, Date.now() - meta.lastOutputAt)
      : null)
    : undefined;
  return {
    member_id: memberId,
    status: 'working' as const,
    run_id: meta.runId,
    ...(meta.driver !== undefined ? { driver: meta.driver } : {}),
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.effectiveEffort !== undefined ? { effective_effort: meta.effectiveEffort } : {}),
    ...(meta.effortSource !== undefined ? { effort_source: meta.effortSource } : {}),
    elapsed_ms,
    timeout_ms: meta.timeoutMs,
    remaining_timeout_ms,
    ...(meta.stdoutBytes !== undefined ? { stdout_bytes: meta.stdoutBytes, last_output_ms_ago } : {}),
    activity,
  };
}

function buildWorkingResponse(
  root: string,
  swarmId: string,
  memberId: string,
  meta: WorkingMeta,
) {
  const snap = buildWorkingSnapshot(root, swarmId, memberId, meta);
  const waitArgs = meta.runId
    ? `member_id=${JSON.stringify(memberId)}, run_id=${JSON.stringify(meta.runId)}`
    : `member_id=${JSON.stringify(memberId)}`;
  return {
    ...snap,
    in_progress: true,
    hint: `Member ${memberId} is still running in the background. Call swarm_wait(${waitArgs}) to continue waiting (up to ${Math.round(MCP_SAFE_WAIT_MS / 1000)}s per call) without hitting MCP client timeout.`,
  };
}

async function attachLiveWorktreeSummary(
  snapshot: ReturnType<typeof buildWorkingSnapshot>,
  memberRow: Member,
  baseCommit: string,
  active?: ManagedRun,
) {
  const blind = active?.blind ?? (snapshot.activity?.text === BLIND_ACTIVITY_TEXT);
  if (blind || memberRow.mode !== 'write' || !memberRow.worktree_path) return snapshot;
  const summary = await summarizeWorktreeDirtyState(memberRow.worktree_path, memberRow.branch_name, baseCommit, {
    maxDirtyFiles: 10, timeoutMs: 2000,
  });
  return summary ? { ...snapshot, worktree_summary: summary } : snapshot;
}

function getBlindSubmissionStatus(db: DatabaseSync, swarmId: string, blindGroup: string, expectedIds: string[]) {
  const rows = db.prepare(`SELECT sender_id FROM board_events
    WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_draft'
    GROUP BY sender_id ORDER BY MIN(id) ASC`).all(swarmId, blindGroup);
  const submitted = new Set(rows.map(row => String(row.sender_id)));
  const expected = new Set(expectedIds);
  return {
    submitted_members: [
      ...expectedIds.filter(id => submitted.has(id)),
      ...[...submitted].filter(id => !expected.has(id)),
    ],
    missing_members: expectedIds.filter(id => !submitted.has(id)),
  };
}

function unwrapOutcome(outcome: ManagedOutcome) {
  if (outcome.ok) return outcome.payload;
  throw new StructuredMcpError(outcome.error.code, outcome.error.message, outcome.error.details);
}

function formatOutcomeForMultiWait(memberId: string, runId: string | null, outcome: ManagedOutcome): Record<string, unknown> {
  if (outcome.ok) {
    return {
      member_id: memberId,
      ...(runId ? { run_id: runId } : {}),
      ...outcome.payload,
    };
  }
  const detailRunId = typeof outcome.error.details.run_id === 'string' ? outcome.error.details.run_id : null;
  return {
    member_id: memberId,
    status: 'error',
    run_id: runId ?? detailRunId,
    code: outcome.error.code,
    error: outcome.error.message,
    details: outcome.error.details,
  };
}

async function formatManagedFailure(
  db: DatabaseSync,
  run: Pick<ManagedRun, 'swarmId' | 'memberId' | 'runId' | 'startedAt' | 'timeoutMs' | 'blind' | 'readonly' | 'targetMemberId' | 'stage' | 'round' | 'recordOnBoard' | 'driver' | 'model' | 'effectiveEffort' | 'effortSource' | 'setupMs' | 'lastActivity' | 'driverTiming'>,
  error: unknown,
): Promise<{ code: string; message: string; details: Record<string, unknown> }> {
  const { swarmId, memberId, runId, startedAt } = run;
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
  const endedAt = Date.now();
  const driverTiming = (error instanceof DriverError ? error.timing : undefined) ?? run.driverTiming ?? null;
  const timing = buildTimingBreakdown(startedAt, run.timeoutMs, run.setupMs, driverTiming, endedAt);
  const details: Record<string, unknown> = {
    ...baseDetails,
    run_id: runId,
    member_id: memberId,
    driver: baseDetails.driver ?? run.driver,
    model: run.model,
    effective_effort: run.effectiveEffort,
    effort_source: run.effortSource,
    elapsed_ms: timing.total_ms,
    timeout_ms: run.timeoutMs,
    last_activity: run.lastActivity,
    timing,
  };

  let canResume = false;
  let hasWorktree = false;
  try {
    if (db.isOpen) {
      const memberRow = getMember(db, swarmId, memberId);
      const swarmRow = getSwarm(db, swarmId);
      canResume = Boolean(memberRow.session_id?.trim());
      hasWorktree = Boolean(memberRow.worktree_path);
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

  if (error instanceof DriverError && error.timedOut) {
    const nextTimeoutMs = Math.min(
      MCP_MAX_DISPATCH_TIMEOUT_MS,
      Math.max(run.timeoutMs + 120_000, Math.round(run.timeoutMs * 1.5)),
    );
    details.recommended_resume = {
      tool: 'swarm_dispatch',
      arguments: {
        swarm_id: swarmId,
        member_id: memberId,
        ...(canResume ? { resume: true } : {}),
        ...(run.readonly ? { readonly: true } : {}),
        ...(run.targetMemberId ? { target_member_id: run.targetMemberId } : {}),
        ...(run.stage ? { stage: run.stage } : {}),
        ...(run.stage && run.round !== null ? { round: run.round } : {}),
        ...(run.recordOnBoard === false ? { record_on_board: false } : {}),
        ...(!run.readonly && hasWorktree ? { keepWorktree: true } : {}),
        timeout_ms: nextTimeoutMs,
      },
      effort_locked: true,
    };
    const timeoutNotes: string[] = [];
    if (run.effectiveEffort && HIGH_TIMEOUT_EFFORTS.has(run.effectiveEffort)) {
      timeoutNotes.push(`Run used locked effective_effort="${run.effectiveEffort}"; consider retrying with a higher timeout_ms (do not downgrade the member's configured effort).`);
    }
    if (timing.first_output_ms === null) {
      timeoutNotes.push('No stdout was emitted before timeout (cold start or silent stall).');
    }
    if (timeoutNotes.length) {
      details.hint = details.hint ? `${details.hint} ${timeoutNotes.join(' ')}` : timeoutNotes.join(' ');
    }
  }

  if (error instanceof DriverError) {
    const diagnosis = diagnoseDriverError(error, {
      driver: typeof details.driver === 'string' ? details.driver : run.driver,
      memberId,
      timeoutMs: run.timeoutMs,
      code,
      redactStdout: run.blind,
    });
    details.diagnosis = diagnosis;
    const diagHint = formatDiagnosisHint(diagnosis);
    details.hint = typeof details.hint === 'string' && details.hint
      ? `${diagHint} ${details.hint}`
      : diagHint;
  }

  return { code, message, details };
}

async function startManagedDispatch(params: {
  root: string;
  dbPath: string;
  swarmId: string;
  targetMember: Member;
  prompt: string;
  dispatchOpts: Omit<DispatchOptions, 'timeoutMs'>;
}): Promise<ManagedRun> {
  const { root, dbPath, swarmId, targetMember, prompt, dispatchOpts } = params;
  const memberId = targetMember.member_id;
  const runner = await import('../orchestrator/runner.ts');
  const runId = dispatchOpts.runId ?? randomUUID();
  const startedAt = Date.now();
  const blind = Boolean(dispatchOpts.blind);
  const timeoutMs = dispatchOpts.explicitTimeoutMs ?? resolveDefaultTimeoutMs({
    mode: dispatchOpts.readonly ? 'readonly' : targetMember.mode,
    isBlind: blind,
    effectiveEffort: resolveEffectiveEffort(targetMember, discoverLocalCatalogSync().drivers[targetMember.driver]).effective_effort,
  });
  const key = runKey(root, swarmId, memberId);
  const runtimeDir = join(root, '.x-swarm', 'runtime', memberId);

  const jobDb = openBoardDb(dbPath);
  let reserved = false;
  let latestTelemetry: DispatchTelemetry | null = null;
  let runRef: ManagedRun | null = null;
  const onTelemetry = (t: DispatchTelemetry) => {
    latestTelemetry = t;
    if (runRef) {
      runRef.setupMs = t.setup_ms;
      runRef.stdoutBytes = t.stdout_bytes;
      runRef.lastOutputAt = t.last_output_at;
      runRef.lastActivity = t.last_activity;
      runRef.driverTiming = t.driver_timing;
    }
  };
  let rawPromise: Promise<AgentRunResult>;
  try {
    rawPromise = runner.dispatchMember(jobDb, swarmId, memberId, prompt, {
      ...dispatchOpts,
      runId,
      startedAt,
      timeoutMs,
      onReserved: () => { reserved = true; },
      onTelemetry,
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

  const snap = latestTelemetry as DispatchTelemetry | null;
  const run: ManagedRun = {
    key,
    root,
    swarmId,
    memberId,
    runId,
    startedAt,
    timeoutMs,
    blind,
    readonly: Boolean(dispatchOpts.readonly),
    targetMemberId: dispatchOpts.targetMemberId ?? null,
    stage: dispatchOpts.stage ?? null,
    round: dispatchOpts.round ?? null,
    recordOnBoard: dispatchOpts.recordOnBoard !== false,
    driver: snap?.driver ?? targetMember.driver,
    model: snap ? snap.model : targetMember.model,
    effort: snap ? snap.effort : targetMember.effort,
    effectiveEffort: snap ? snap.effective_effort : null,
    effortSource: snap?.effort_source ?? 'unknown',
    setupMs: snap?.setup_ms ?? null,
    stdoutBytes: snap?.stdout_bytes ?? 0,
    lastOutputAt: snap?.last_output_at ?? null,
    lastActivity: snap?.last_activity ?? null,
    driverTiming: snap?.driver_timing ?? null,
    settled: false,
    done: null as unknown as Promise<ManagedOutcome>,
  };
  runRef = run;
  activeRuns.set(key, run);

  run.done = (async (): Promise<ManagedOutcome> => {
    try {
      const res = await rawPromise;
      const payload = formatDispatchResult(res, {
        runId,
        memberId,
        startedAt,
        timeoutMs,
        model: run.model,
        effectiveEffort: run.effectiveEffort,
        effortSource: run.effortSource,
        setupMs: run.setupMs,
      });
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
      try {
        const binding = readLeadBinding(root, swarmId);
        if (binding) {
          enqueueWakeEvent({
            repo_root: root,
            swarm_id: swarmId,
            conversation_id: binding.conversation_id,
            member_id: memberId,
            kind: 'completed',
            summary: blind
              ? `${memberId} blind draft completed (call blind_reveal when group ready)`
              : `${memberId} completed${res.boardEventId ? ` (event#${res.boardEventId})` : ''}: ${res.text.slice(0, 260)}`,
          });
        }
      } catch { /* Non-fatal wake queue enqueue. */ }
      return outcome;
    } catch (error) {
      const structured = await formatManagedFailure(jobDb, run, error);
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
      try {
        const binding = readLeadBinding(root, swarmId);
        if (binding) {
          enqueueWakeEvent({
            repo_root: root,
            swarm_id: swarmId,
            conversation_id: binding.conversation_id,
            member_id: memberId,
            kind: 'error',
            summary: `${memberId} failed [${structured.code}]: ${structured.message.slice(0, 260)}`,
          });
        }
      } catch { /* Non-fatal wake queue enqueue. */ }
      return outcome;
    } finally {
      rememberFinishedRun(run);
      try { if (jobDb.isOpen) jobDb.close(); } catch { /* ignore */ }
    }
  })();

  return run;
}

function assertNoDispatchEffortOverride(rawArgs: unknown, toolName: string) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return;
  const record = rawArgs as Record<string, unknown>;
  if (record.effort !== undefined || record.efforts !== undefined) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `${toolName} does not allow per-dispatch effort overrides; members always run strictly with their configured effort`,
    );
  }
}

async function coordinate(name: string, args: unknown) {
  if (!Object.hasOwn(all, name)) throw new BoardError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  const { repo_root, swarm_id } = location.parse(args);
  const root = realpathSync(repo_root), dir = join(root, '.x-swarm'), path = join(dir, 'board.db');
  if (!existsSync(join(root, '.git')) || [dir, path].some(p => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new BoardError('INVALID_ARGUMENT', 'Expected a Git repository root with a local board');
  }
  if (name === 'swarm_doctor') {
    control.swarm_doctor.parse(args);
    return await runSwarmDoctor({ repoRoot: root });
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
      const {
        goal, preset_path, dynamic, coordinator_profile_id, members,
        pre_audit_max_rounds, final_audit_max_rounds,
        budget_max_tokens, budget_max_cost_usd, lead_conversation_id,
      } = control.swarm_init.parse(args);
      const swarmConfig: SwarmConfig | undefined = (
        pre_audit_max_rounds !== undefined
        || final_audit_max_rounds !== undefined
        || budget_max_tokens !== undefined
        || budget_max_cost_usd !== undefined
      )
        ? {
            ...(pre_audit_max_rounds !== undefined ? { pre_audit_max_rounds } : {}),
            ...(final_audit_max_rounds !== undefined ? { final_audit_max_rounds } : {}),
            ...(budget_max_tokens !== undefined ? { budget_max_tokens } : {}),
            ...(budget_max_cost_usd !== undefined ? { budget_max_cost_usd } : {}),
          }
        : undefined;
      const { initSwarm } = await import('../orchestrator/runner.ts');
      const agentPool = getAnnotatedAgentPool();
      let newSwarmId: string;
      if (preset_path || dynamic === false) {
        const { resolveRosterPath } = await import('../orchestrator/coordinator.ts');
        const discovered = resolveRosterPath(root, preset_path);
        const preset = discovered ?? resolve(fileURLToPath(new URL('../../', import.meta.url)), 'presets/default-ultra.yaml');
        if (!loadPreset(preset).members.some(m => m.member_id === 'coordinator' && m.role === 'coordinator')) {
          throw new BoardError('INVALID_ARGUMENT', 'Preset must bind coordinator to the coordinator role');
        }
        newSwarmId = await initSwarm(db, root, goal, preset, swarmConfig);
      } else if (dynamic !== true && members === undefined && !coordinator_profile_id) {
        const { resolveRosterPath } = await import('../orchestrator/coordinator.ts');
        const repoRoster = resolveRosterPath(root);
        if (repoRoster) {
          if (!loadPreset(repoRoster).members.some(m => m.member_id === 'coordinator' && m.role === 'coordinator')) {
            throw new BoardError('INVALID_ARGUMENT', 'Preset must bind coordinator to the coordinator role');
          }
          newSwarmId = await initSwarm(db, root, goal, repoRoster, swarmConfig);
        } else {
          newSwarmId = await initSwarm(db, root, goal, { dynamic: true, coordinator_profile_id, members, config: swarmConfig });
        }
      } else {
        newSwarmId = await initSwarm(db, root, goal, { dynamic: true, coordinator_profile_id, members, config: swarmConfig });
      }
      const created = getSwarm(db, newSwarmId);
      if (lead_conversation_id) {
        bindLeadConversation(root, newSwarmId, lead_conversation_id);
      }
      return {
        swarm_id: newSwarmId,
        status: 'ACTIVE',
        breaker_limits: getSwarmBreakerLimits(created.config_json),
        wake_health: readWakeHealth({ repoRoot: root, swarmId: newSwarmId }),
        agent_pool: agentPool,
        ui_link: XSWARM_UI_LINK,
        ui_hint: XSWARM_UI_HINT,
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
          ...(isWorking && active ? {
            stdout_bytes: active.stdoutBytes,
            last_output_ms_ago: active.lastOutputAt !== null ? Math.max(0, Date.now() - active.lastOutputAt) : null,
          } : {}),
          run_id,
        };
      });
      const agent_pool = getAnnotatedAgentPool(catalog);
      const usage = summarizeSwarmUsage(db, swarmId, swarm.config_json);
      const wake_health = readWakeHealth({ repoRoot: root, swarmId });
      return {
        ...swarm,
        swarm_id: swarmId,
        breaker_limits: getSwarmBreakerLimits(swarm.config_json),
        usage,
        wake_health,
        members,
        agent_pool,
        ui_link: XSWARM_UI_LINK,
      };
    }
    if (name === 'swarm_bind_lead') {
      const { conversation_id } = control.swarm_bind_lead.parse(args);
      const binding = bindLeadConversation(root, swarmId, conversation_id);
      return {
        bound: true,
        ...binding,
        wake_health: readWakeHealth({ repoRoot: root, swarmId }),
      };
    }
    if (name === 'worktree_preflight') {
      const { member_id } = control.worktree_preflight.parse(args);
      const target = getMember(db, swarmId, member_id);
      if (!target.branch_name) throw new BoardError('NO_WORKTREE', `Member ${member_id} has no bound worktree branch`);
      let ownedPaths: string[] | undefined;
      try {
        const planPath = join(root, '.x-swarm', 'plan.json');
        if (existsSync(planPath)) {
          const parsed = JSON.parse(readFileSync(planPath, 'utf8'));
          const rawOwned = parsed?.task_meta?.[member_id]?.owned_paths;
          if (Array.isArray(rawOwned)) {
            ownedPaths = rawOwned.filter((x: unknown): x is string => typeof x === 'string' && Boolean(x.trim()));
          }
        }
      } catch { /* ignore malformed plan.json during preflight */ }
      return await preflightWorktreeMerge({
        repoRoot: root,
        swarmId,
        memberId: member_id,
        worktreePath: target.worktree_path,
        branchName: target.branch_name,
        baseCommit: swarm.base_commit,
        ownedPaths,
      });
    }
    if (name === 'swarm_wait') {
      const { member_id, member_ids, run_id, mode, timeout_ms } = control.swarm_wait.parse(args);
      const waitMs = Math.min(timeout_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const catalog = discoverLocalCatalogSync();

      if (member_ids) {
        const waitMode = mode ?? 'any';
        for (const id of member_ids) getMember(db, swarmId, id);
        const waitStartedAt = Date.now();
        const deadline = waitStartedAt + waitMs;
        const seenExternalRunIds = new Map<string, string | null>();
        const settledCache = new Map<string, Record<string, unknown>>();

        type InspectedMember =
          | { state: 'settled'; entry: Record<string, unknown>; cacheable?: boolean }
          | { state: 'working'; source: 'local'; active: ManagedRun; snapshot: ReturnType<typeof buildWorkingSnapshot> }
          | { state: 'working'; source: 'external'; snapshot: ReturnType<typeof buildWorkingSnapshot> };

        const inspectTarget = async (id: string): Promise<InspectedMember> => {
          const key = runKey(root, swarmId, id);
          const active = activeRuns.get(key);
          if (active) {
            if (!active.settled) {
              return {
                state: 'working',
                source: 'local',
                active,
                snapshot: buildWorkingSnapshot(root, swarmId, id, {
                  runId: active.runId,
                  startedAt: active.startedAt,
                  timeoutMs: active.timeoutMs,
                  driver: active.driver,
                  model: active.model,
                  effectiveEffort: active.effectiveEffort,
                  effortSource: active.effortSource,
                  stdoutBytes: active.stdoutBytes,
                  lastOutputAt: active.lastOutputAt,
                }),
              };
            }
            if (active.outcome) {
              return { state: 'settled', entry: formatOutcomeForMultiWait(id, active.runId, active.outcome) };
            }
          }

          const current = getMember(db, swarmId, id);
          const runMeta = readMemberRunMeta(root, swarmId, id);
          if (current.status !== 'working') {
            const latest = latestRunByKey.get(key);
            let persisted = readLastRunRecord(root, swarmId, id);
            const expectedExtRunId = seenExternalRunIds.get(id);
            if (expectedExtRunId !== undefined && (!persisted || (expectedExtRunId && persisted.run_id !== expectedExtRunId)) && Date.now() < deadline) {
              await delay(Math.min(150, Math.max(0, deadline - Date.now())));
              persisted = readLastRunRecord(root, swarmId, id);
            }
            const isMidFlush = expectedExtRunId !== undefined
              && (!persisted || (expectedExtRunId !== null && persisted.run_id !== expectedExtRunId));
            const cacheable = !isMidFlush;
            if (latest && latest.settled && latest.outcome && (!persisted || persisted.run_id === latest.runId)) {
              return { state: 'settled', cacheable, entry: formatOutcomeForMultiWait(id, latest.runId, latest.outcome) };
            }
            if (persisted) {
              if (persisted.ok && persisted.result) {
                return {
                  state: 'settled',
                  cacheable,
                  entry: { member_id: id, run_id: persisted.run_id, ...persisted.result },
                };
              }
              if (!persisted.ok && persisted.error) {
                return {
                  state: 'settled',
                  cacheable,
                  entry: {
                    member_id: id,
                    status: 'error',
                    run_id: persisted.run_id,
                    code: persisted.error.code,
                    error: persisted.error.message,
                    details: persisted.error.details,
                  },
                };
              }
            }
            const worktreeSummary = current.worktree_path
              ? await summarizeWorktreeDirtyState(current.worktree_path, current.branch_name, swarm.base_commit)
              : null;
            return {
              state: 'settled',
              cacheable,
              entry: {
                member_id: id,
                status: current.status,
                in_progress: false,
                can_resume: Boolean(current.session_id?.trim()),
                ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
              },
            };
          }

          if (runMeta && runMeta.pid !== process.pid && !isProcessAlive(runMeta.pid)) {
            const worktreeSummary = current.worktree_path
              ? await summarizeWorktreeDirtyState(current.worktree_path, current.branch_name, swarm.base_commit)
              : null;
            return {
              state: 'settled',
              entry: {
                member_id: id,
                status: 'error',
                run_id: runMeta.run_id,
                code: 'PROCESS_EXITED',
                error: `Dispatcher process (pid=${runMeta.pid}) for ${id} exited unexpectedly while member was working`,
                details: {
                  member_id: id,
                  run_id: runMeta.run_id,
                  stale_pid: runMeta.pid,
                  can_resume: Boolean(current.session_id?.trim()),
                  ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
                  hint: `Re-dispatching ${id} will automatically reap the stale working lock.`,
                },
              },
            };
          }

          seenExternalRunIds.set(id, runMeta?.run_id ?? null);
          const rawUpdated = db.prepare('SELECT updated_at FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, id)?.updated_at;
          const workingMeta = resolveWorkingMeta(current, undefined, runMeta, catalog, rawUpdated);
          return {
            state: 'working',
            source: 'external',
            snapshot: buildWorkingSnapshot(root, swarmId, id, workingMeta),
          };
        };

        for (;;) {
          const settled: Array<Record<string, unknown>> = [];
          const stillWorking: Array<ReturnType<typeof buildWorkingSnapshot>> = [];
          const localActives: ManagedRun[] = [];
          let hasExternalWorking = false;

          for (const id of member_ids) {
            const cached = settledCache.get(id);
            if (cached) {
              settled.push(cached);
              continue;
            }
            const info = await inspectTarget(id);
            if (info.state === 'settled') {
              if (info.cacheable !== false) settledCache.set(id, info.entry);
              settled.push(info.entry);
            } else {
              stillWorking.push(info.snapshot);
              if (info.source === 'local') localActives.push(info.active);
              else hasExternalWorking = true;
            }
          }

          const allSettled = stillWorking.length === 0;
          const anySatisfied = waitMode === 'any' && settled.length > 0;
          const remaining = deadline - Date.now();
          const timedOut = !allSettled && !anySatisfied && remaining <= 0;

          if (allSettled || anySatisfied || timedOut) {
            const liveSnapshots = await Promise.all(stillWorking.map(snapshot => attachLiveWorktreeSummary(
              snapshot, getMember(db, swarmId, snapshot.member_id), swarm.base_commit,
              activeRuns.get(runKey(root, swarmId, snapshot.member_id)),
            )));
            const status = allSettled ? 'completed' : settled.length > 0 ? 'partial' : 'working';
            let hint: string;
            if (allSettled) {
              const failedCount = settled.filter(s => s.status === 'error').length;
              hint = failedCount > 0
                ? `All ${member_ids.length} member(s) settled (${failedCount} failed). Inspect settled entries for errors and worktree_summary.`
                : `All ${member_ids.length} member(s) settled.`;
            } else if (stillWorking.length === 1) {
              const rem = stillWorking[0];
              const waitArgs = rem.run_id
                ? `member_id=${JSON.stringify(rem.member_id)}, run_id=${JSON.stringify(rem.run_id)}`
                : `member_id=${JSON.stringify(rem.member_id)}`;
              hint = `Member ${rem.member_id} is still running in the background. Call swarm_wait(${waitArgs}) to continue waiting.`;
            } else {
              const remIds = stillWorking.map(s => s.member_id);
              hint = `${stillWorking.length} member(s) are still running in the background. Call swarm_wait(member_ids=${JSON.stringify(remIds)}, mode=${JSON.stringify(waitMode)}) to continue waiting (up to ${Math.round(MCP_SAFE_WAIT_MS / 1000)}s per call) without serial blocking.`;
            }
            const wake_health = stillWorking.length > 0 ? readWakeHealth({ repoRoot: root, swarmId }) : undefined;
            if (wake_health?.ready) {
              hint += ' Auto-wake consumer is healthy and Lead is bound: you may end this turn to wait for automatic agentapi wake.';
            }
            return {
              mode: waitMode,
              status,
              in_progress: stillWorking.length > 0,
              timed_out: timedOut,
              waited_ms: Math.max(0, Date.now() - waitStartedAt),
              timeout_ms: waitMs,
              settled,
              still_working: liveSnapshots,
              ...(wake_health ? { wake_health } : {}),
              hint,
            };
          }

          const sliceMs = hasExternalWorking ? Math.min(300, remaining) : remaining;
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              ...localActives.map(r => r.done.then(() => undefined)),
              new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(1, sliceMs)); }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      }

      const targetMemberId = member_id!;
      const memberRow = getMember(db, swarmId, targetMemberId);
      const key = runKey(root, swarmId, targetMemberId);

      if (run_id) {
        const byId = recentRunsById.get(run_id);
        if (byId && byId.key === key && byId.settled && byId.outcome) {
          return unwrapOutcome(byId.outcome);
        }
      }

      const active = activeRuns.get(key);
      if (active) {
        if (run_id && active.runId !== run_id) {
          throw new BoardError('RUN_MISMATCH', `Active run for ${targetMemberId} is ${active.runId}, not ${run_id}`, {
            active_run_id: active.runId,
            requested_run_id: run_id,
          });
        }
        const raced = await raceWithTimeout(active.done, waitMs);
        if (raced === TIMED_OUT_WAIT) {
          const latest = getMember(db, swarmId, targetMemberId);
          const response = buildWorkingResponse(root, swarmId, targetMemberId, resolveWorkingMeta(latest, active, null, catalog));
          return attachLiveWorktreeSummary(response, latest, swarm.base_commit, active);
        }
        return unwrapOutcome(raced);
      }

      if (memberRow.status !== 'working') {
        const latest = latestRunByKey.get(key);
        if (latest && latest.settled && latest.outcome && (!run_id || latest.runId === run_id)) {
          return unwrapOutcome(latest.outcome);
        }
        const persisted = readLastRunRecord(root, swarmId, targetMemberId);
        if (persisted && (!run_id || persisted.run_id === run_id)) {
          if (persisted.ok && persisted.result) return persisted.result;
          if (!persisted.ok && persisted.error) {
            throw new StructuredMcpError(persisted.error.code, persisted.error.message, persisted.error.details);
          }
        }
        if (run_id) {
          throw new BoardError('UNKNOWN_RUN', `No recorded run ${run_id} for ${targetMemberId}`);
        }
        const worktreeSummary = memberRow.worktree_path
          ? await summarizeWorktreeDirtyState(memberRow.worktree_path, memberRow.branch_name, swarm.base_commit)
          : null;
        return {
          status: memberRow.status,
          in_progress: false,
          member_id: targetMemberId,
          can_resume: Boolean(memberRow.session_id?.trim()),
          ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
        };
      }

      // Cross-process fallback: member is marked working by another dispatcher process.
      const deadline = Date.now() + waitMs;
      for (;;) {
        const current = getMember(db, swarmId, targetMemberId);
        const runMeta = readMemberRunMeta(root, swarmId, targetMemberId);
        if (current.status !== 'working') {
          let persisted = readLastRunRecord(root, swarmId, targetMemberId);
          if ((!persisted || (run_id && persisted.run_id !== run_id)) && Date.now() < deadline) {
            await delay(Math.min(150, Math.max(0, deadline - Date.now())));
            persisted = readLastRunRecord(root, swarmId, targetMemberId);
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
            member_id: targetMemberId,
            can_resume: Boolean(current.session_id?.trim()),
            ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
          };
        }
        if (run_id && runMeta?.run_id && runMeta.run_id !== run_id) {
          throw new BoardError('RUN_MISMATCH', `Active run for ${targetMemberId} is ${runMeta.run_id}, not ${run_id}`, {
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
            `Dispatcher process (pid=${runMeta.pid}) for ${targetMemberId} exited unexpectedly while member was working`,
            {
              member_id: targetMemberId,
              run_id: runMeta.run_id,
              stale_pid: runMeta.pid,
              can_resume: Boolean(current.session_id?.trim()),
              ...(worktreeSummary ? { worktree_summary: worktreeSummary } : {}),
              hint: `Re-dispatching ${targetMemberId} will automatically reap the stale working lock.`,
            },
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const latest = getMember(db, swarmId, targetMemberId);
          const rawUpdated = db.prepare('SELECT updated_at FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, targetMemberId)?.updated_at;
          const response = buildWorkingResponse(
            root, swarmId, targetMemberId,
            resolveWorkingMeta(latest, undefined, runMeta, catalog, rawUpdated),
          );
          return attachLiveWorktreeSummary(response, latest, swarm.base_commit);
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
      return m;
    };
    const runWorkingMeta = (r: ManagedRun): WorkingMeta => ({
      runId: r.runId,
      startedAt: r.startedAt,
      timeoutMs: r.timeoutMs,
      driver: r.driver,
      model: r.model,
      effectiveEffort: r.effectiveEffort,
      effortSource: r.effortSource,
      stdoutBytes: r.stdoutBytes,
      lastOutputAt: r.lastOutputAt,
    });
    if (name === 'swarm_dispatch') {
      assertNoDispatchEffortOverride(args, name);
      const {
        member_id, prompt, target_member_id, wake_mentions, timeout_ms,
        async: runAsync, wait_ms, record_on_board, stage, round, ...options
      } = control.swarm_dispatch.parse(args);
      const targetMember = check(member_id, options.readonly);
      validateEffortForMember(targetMember.driver, targetMember.model, targetMember.effort);
      const run = await startManagedDispatch({
        root,
        dbPath: path,
        swarmId,
        targetMember,
        prompt,
        dispatchOpts: {
          ...options,
          explicitTimeoutMs: timeout_ms,
          targetMemberId: target_member_id,
          wakeMentions: wake_mentions,
          recordOnBoard: record_on_board,
          stage,
          round,
        },
      });
      if (runAsync) {
        return buildWorkingResponse(root, swarmId, member_id, runWorkingMeta(run));
      }
      const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const raced = await raceWithTimeout(run.done, waitBudget);
      if (raced === TIMED_OUT_WAIT) {
        return buildWorkingResponse(root, swarmId, member_id, runWorkingMeta(run));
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
            timeoutMs: timeout_ms,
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
            : error instanceof DriverError ? (() => {
                const diagnosis = diagnoseDriverError(error, { driver: error.driver, code });
                return {
                  driver: error.driver,
                  exitCode: error.exitCode,
                  timed_out: error.timedOut,
                  diagnosis,
                  hint: formatDiagnosisHint(diagnosis),
                };
              })()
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
        const hint = working.length > 1
          ? `Mentioned members are still running in the background. Call swarm_wait(member_ids=${JSON.stringify(working)}, mode="any") or inspect swarm_status.`
          : 'Mentioned members are still running in the background. Inspect swarm_status or call swarm_wait(member_id=...) for the working member.';
        return {
          status: 'working',
          in_progress: true,
          event_id,
          working_members: working,
          hint,
        };
      }
      return unwrapOutcome(raced);
    }
    if (name === 'swarm_blind_round') {
      assertNoDispatchEffortOverride(args, name);
      const { blind_group, prompts, timeout_ms, wait_ms } = control.swarm_blind_round.parse(args);
      const ids = Object.keys(prompts);
      if (ids.length < 2) throw new BoardError('INVALID_ARGUMENT', 'Blind round requires at least two members');
      const targets = ids.map(id => {
        const m = check(id, true);
        precheckMemberIdle(db, root, id);
        validateEffortForMember(m.driver, m.model, m.effort);
        return m;
      });
      const runs = await Promise.all(targets.map(targetMember => startManagedDispatch({
        root,
        dbPath: path,
        swarmId,
        targetMember,
        prompt: `${prompts[targetMember.member_id]}\nUse x_swarm blind_submit with blind_group=${JSON.stringify(blind_group)}, then call board_read.`,
        dispatchOpts: {
          readonly: true,
          blind: true,
          keepWorktree: true,
          recordOnBoard: false,
          explicitTimeoutMs: timeout_ms,
        },
      })));
      const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
      const raced = await raceWithTimeout(Promise.all(runs.map(r => r.done)), waitBudget);
      const submissions = getBlindSubmissionStatus(db, swarmId, blind_group, ids);
      if (raced === TIMED_OUT_WAIT) {
        const workingIds = runs.filter(r => !r.settled).map(r => r.memberId);
        const hint = workingIds.length > 1
          ? `One or more blind-round members are still running. Call swarm_wait(member_ids=${JSON.stringify(workingIds)}, mode="any") to collect results without serial blocking, then call blind_reveal.`
          : `One or more blind-round members are still running. Call swarm_wait(member_id=${JSON.stringify(workingIds[0] ?? ids[0])}) to continue waiting, then call blind_reveal.`;
        return {
          status: 'working',
          in_progress: true,
          blind_group,
          ...submissions,
          members: runs.map(r => r.settled
            ? { member_id: r.memberId, run_id: r.runId, status: r.outcome?.ok ? 'completed' : 'error' }
            : buildWorkingResponse(root, swarmId, r.memberId, runWorkingMeta(r))),
          hint,
        };
      }
      const failures = raced.filter((o): o is Extract<ManagedOutcome, { ok: false }> => !o.ok);
      if (failures.length === 1) {
        const { error } = failures[0];
        throw new StructuredMcpError(error.code, error.message, { ...error.details, blind_group, ...submissions });
      }
      if (failures.length > 1) {
        throw new StructuredMcpError(failures[0].error.code, failures.map(f => f.error.message).join('; '), {
          blind_group,
          ...submissions,
          failures: failures.map(f => f.error),
        });
      }
      return { blind_group, status: 'completed', ...submissions, results: raced.map(unwrapOutcome) };
    }
    assertNoDispatchEffortOverride(args, name);
    const { member_ids, summary, user_verbatim, timeout_ms, wait_ms } = control.swarm_resume_feedback.parse(args);
    if (new Set(member_ids).size !== member_ids.length) {
      throw new BoardError('INVALID_ARGUMENT', 'Duplicate member_ids');
    }
    const targets = immediate(db, () => {
      requireActive(db, swarmId);
      const members = member_ids.map(id => check(id));
      for (const m of members) {
        precheckMemberIdle(db, root, m.member_id);
        if (!m.session_id?.trim()) throw new BoardError('NO_SESSION', `No session to resume for ${m.member_id}`);
        validateEffortForMember(m.driver, m.model, m.effort);
      }
      appendEvent({ db, swarmId, callerId: 'user' }, 'user_feedback', {
        summary,
        user_verbatim,
        target_members: member_ids,
      });
      return members;
    });
    const feedbackPrompt = `【上轮汇总结论】\n${summary}\n\n【用户原话（请逐字核对响应）】\n${user_verbatim}`;
    const runs = await Promise.all(targets.map(targetMember => startManagedDispatch({
      root,
      dbPath: path,
      swarmId,
      targetMember,
      prompt: feedbackPrompt,
      dispatchOpts: {
        resume: true,
        keepWorktree: true,
        recordOnBoard: false,
        explicitTimeoutMs: timeout_ms,
      },
    })));
    const waitBudget = Math.min(wait_ms ?? MCP_SAFE_WAIT_MS, MCP_SAFE_WAIT_MS);
    const raced = await raceWithTimeout(Promise.all(runs.map(r => r.done)), waitBudget);
    if (raced === TIMED_OUT_WAIT) {
      const workingIds = runs.filter(r => !r.settled).map(r => r.memberId);
      const hint = workingIds.length > 1
        ? `One or more resumed members are still running. Call swarm_wait(member_ids=${JSON.stringify(workingIds)}, mode="any") to collect results without serial blocking.`
        : `One or more resumed members are still running. Call swarm_wait(member_id=${JSON.stringify(workingIds[0] ?? member_ids[0])}) to continue waiting.`;
      return {
        status: 'working',
        in_progress: true,
        members: runs.map(r => r.settled
          ? { member_id: r.memberId, run_id: r.runId, status: r.outcome?.ok ? 'completed' : 'error' }
          : buildWorkingResponse(root, swarmId, r.memberId, runWorkingMeta(r))),
        hint,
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
      const baseDetails = error instanceof StructuredMcpError ? error.details
        : error instanceof BoardError ? error.details
        : error instanceof DriverError ? { driver: error.driver, exitCode: error.exitCode, timed_out: error.timedOut }
        : {};
      const details = error instanceof DriverError
        ? (() => {
            const diagnosis = diagnoseDriverError(error, { driver: error.driver, code });
            return { ...baseDetails, diagnosis, hint: formatDiagnosisHint(diagnosis) };
          })()
        : baseDetails;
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
