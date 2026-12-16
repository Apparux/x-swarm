import { execFileSync } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from '../vendor/zod.mjs';
import { startStdioMcpServer } from './stdio.ts';
import { addMember, BoardError, getMember, getSwarm, immediate, now, openBoardDb, removeMember, requireActive, type ToolContext } from '../db/board.ts';
import { MCP_DISPATCH_TIMEOUT_MS, terminateActiveChildren } from '../drivers/spawn.ts';
import { DriverError, X_SWARM_TOOLS, type AgentRunResult } from '../drivers/types.ts';
import { getEnabledAgentPool, profileIdPattern, readRoleDefaults, resolveMemberAgent, resolveProfileAgent } from '../orchestrator/defaults.ts';
import { driverSchema, effortSchema, loadPreset, memberIdPattern, modeSchema, refineDriverEffort } from '../orchestrator/preset.ts';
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
    keepWorktree: z.literal(true).default(true),
  }),
  swarm_blind_round: z.object({
    blind_group: text,
    prompts: z.record(z.string().regex(memberIdPattern), text),
    timeout_ms: timeoutMs,
  }),
  swarm_resume_feedback: z.object({
    member_ids: z.array(text).min(1),
    summary: text,
    user_verbatim: z.string().min(1),
    timeout_ms: timeoutMs,
  }),
  swarm_wake_mentions: z.object({
    event_id: z.int().min(1),
    wake_mentions: z.boolean().optional(),
    timeout_ms: timeoutMs,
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
  swarm_status: 'Inspect swarm, active members, and configured candidate agent_pool. Omit swarm_id to select the latest swarm.',
  add_member: 'Coordinator: dynamically add a named worker or verifier (readonly or verify test mode). Choose profile_id from agent_pool to match subtask specialty, or specify driver/model/effort directly.',
  remove_member: 'Coordinator: remove an idle member with no attached worktree or branch.',
  swarm_dispatch: 'Dispatch one member. Supports target_member_id for verifiers to inspect/test a worker worktree, and wake_mentions to auto-resume @mentioned members (optional timeout_ms 5000–600000, default 150000).',
  swarm_blind_round: 'Dispatch readonly blind drafts keyed by member ID. Reveal separately (optional timeout_ms 5000–600000, default 150000).',
  swarm_resume_feedback: 'Resume members with a summary and verbatim user feedback (optional timeout_ms 5000–600000, default 150000).',
  swarm_wake_mentions: 'Wake members @mentioned in a board message event, resuming their saved session_id automatically (optional timeout_ms 5000–600000, default 150000).',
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

const resultText = ({ driver, text, durationMs, workspaceModified }: AgentRunResult) =>
  workspaceModified ? { driver, text, durationMs, workspace_modified: true } : { driver, text, durationMs };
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
      const agentPool = getEnabledAgentPool(readRoleDefaults().defaults);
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
      const members = db.prepare(`SELECT member_id, role, driver, model, effort, mode, status, worktree_path, branch_name
        FROM members WHERE swarm_id = ? ORDER BY rowid`).all(swarmId);
      const agent_pool = getEnabledAgentPool(readRoleDefaults().defaults);
      return { ...swarm, swarm_id: swarmId, members, agent_pool };
    }
    if (name === 'swarm_finish') return finish(ctx);
    if (name === 'add_member') {
      const spec = control.add_member.parse(args);
      return immediate(db, () => {
        requireActive(db, swarmId);
        const roleCount = Number(db.prepare('SELECT count(*) n FROM members WHERE swarm_id = ? AND role = ?').get(swarmId, spec.role)?.n ?? 0);
        const agent = resolveMemberAgent(readRoleDefaults().defaults, spec, roleCount);
        const added = addMember(ctx, { member_id: spec.member_id, role: spec.role, mode: spec.mode, ...agent });
        return spec.profile_id ? { ...added, profile_id: spec.profile_id } : added;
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
        });
        return { ...switched, profile_id: parsed.profile_id };
      }
      return await callTool(ctx, 'switch_member', parsed);
    }
    if (name === 'cast_verdict') z.object({ finding_ref: text }).parse(args);
    if (Object.hasOwn(schemas, name)) return await callTool(ctx, name, args);
    requireActive(db, swarmId);
    const check = (id: string, readonly = false) => {
      const m = getMember(db, swarmId, id);
      if (m.role === 'coordinator') throw new BoardError('FORBIDDEN_ROLE', 'Cannot dispatch a coordinator');
      if (!readonly && m.mode === 'write') requireApproval(ctx, 'PRE_AUDIT');
    };
    const runner = await import('../orchestrator/runner.ts');
    if (name === 'swarm_dispatch') {
      const { member_id, prompt, target_member_id, wake_mentions, timeout_ms, ...options } = control.swarm_dispatch.parse(args);
      check(member_id, options.readonly);
      return resultText(await runner.dispatchMember(db, swarmId, member_id, prompt, {
        ...options,
        timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
        targetMemberId: target_member_id,
        wakeMentions: wake_mentions,
      }));
    }
    if (name === 'swarm_wake_mentions') {
      const { event_id, wake_mentions, timeout_ms } = control.swarm_wake_mentions.parse(args);
      const woken = await runner.wakeMentionedMembers(db, swarmId, event_id, {
        keepWorktree: true,
        timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
        wakeMentions: wake_mentions,
      });
      return { event_id, woken: woken.map(w => ({ member_id: w.member_id, resumed: w.resumed, ...resultText(w.result) })) };
    }
    if (name === 'swarm_blind_round') {
      const { blind_group, prompts, timeout_ms } = control.swarm_blind_round.parse(args);
      const ids = Object.keys(prompts);
      if (ids.length < 2) throw new BoardError('INVALID_ARGUMENT', 'Blind round requires at least two members');
      for (const id of ids) check(id, true);
      return (await runner.dispatchBlindRound(db, swarmId, blind_group, prompts, {
        keepWorktree: true,
        timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
      })).map(resultText);
    }
    const { member_ids, summary, user_verbatim, timeout_ms } = control.swarm_resume_feedback.parse(args);
    for (const id of member_ids) check(id);
    return (await runner.resumeWithUserFeedback(db, swarmId, member_ids, summary, user_verbatim, {
      keepWorktree: true,
      timeoutMs: timeout_ms ?? MCP_DISPATCH_TIMEOUT_MS,
    })).map(resultText);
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
      const code = error instanceof BoardError ? error.code
        : error instanceof DriverError ? (error.timedOut ? 'DRIVER_TIMEOUT' : 'DRIVER_ERROR')
        : error instanceof z.ZodError ? 'INVALID_ARGUMENT'
        : 'TOOL_ERROR';
      const details = error instanceof BoardError ? error.details
        : error instanceof DriverError ? { driver: error.driver, exitCode: error.exitCode, timed_out: error.timedOut }
        : {};
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, code, details }) }] };
    }
  },
  onSignal: () => terminateActiveChildren(1200),
  onClose: () => member?.db.close(),
});
