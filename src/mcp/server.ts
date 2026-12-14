import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BoardError, getMember, getSwarm, immediate, now, openBoardDb, requireActive, type ToolContext } from '../db/board.ts';
import { X_SWARM_TOOLS, type AgentRunResult } from '../drivers/types.ts';
import { loadPreset, memberIdPattern } from '../orchestrator/preset.ts';
import { dispatchBlindRound, dispatchMember, initSwarm, resumeWithUserFeedback } from '../orchestrator/runner.ts';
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
const server = new Server({ name: 'x_swarm', version: '1.0.0' }, { capabilities: { tools: {} } });
const guard = '仅限用户显式触发 /xswarm（或 /x-swarm:xswarm）或 repo_root/.x-swarm/board.db 已有 ACTIVE Swarm 时调用；严禁普通对话自行 swarm_init 或拉起外部 CLI 消耗配额。';
const text = z.string().trim().min(1);
const location = z.object({ repo_root: text.refine(isAbsolute, 'Absolute repository path required'), swarm_id: text.optional() });
const control = {
  swarm_init: z.object({ goal: text, preset_path: text.default('presets/default-ultra.yaml') }),
  swarm_status: z.object({}),
  swarm_dispatch: z.object({ member_id: text, prompt: text, readonly: z.boolean().optional(),
    resume: z.boolean().optional(), keepWorktree: z.literal(true).default(true) }),
  swarm_blind_round: z.object({ blind_group: text, prompts: z.record(z.string().regex(memberIdPattern), text) }),
  swarm_resume_feedback: z.object({ member_ids: z.array(text).min(1), summary: text, user_verbatim: z.string().min(1) }),
  swarm_finish: z.object({}),
};
const descriptions = {
  board_read: 'Read visible events after a cursor; reread from zero after blind reveal.',
  board_post: 'Append a message to the shared board.',
  blind_submit: 'Submit one private draft per group, hidden from others until reveal.',
  blind_reveal: 'Coordinator: reveal a group when all expected members have submitted.',
  cast_verdict: 'Verifier or coordinator: record a review verdict with a reason.',
  get_worktree_diff: 'Inspect one member’s diff and untracked paths relative to the swarm base.',
  switch_member: 'Coordinator: change an idle member’s driver or settings.',
  swarm_init: 'Create a swarm using a plugin-relative or absolute preset path.',
  swarm_status: 'Inspect swarm and members. Omit swarm_id to select the latest swarm.',
  swarm_dispatch: 'Dispatch one member. Keep write worktrees for review and integration.',
  swarm_blind_round: 'Dispatch readonly blind drafts keyed by member ID. Reveal separately.',
  swarm_resume_feedback: 'Resume members with a summary and verbatim user feedback.',
  swarm_finish: 'After both approvals, verify integration, remove clean worktrees and mark COMPLETED.',
};
const all = { ...schemas, ...control,
  cast_verdict: member ? schemas.cast_verdict : schemas.cast_verdict.extend({ finding_ref: text }),
};
const names = member ? X_SWARM_TOOLS : Object.keys(all) as (keyof typeof all)[];
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: names.map(name => {
    const input = member ? all[name] : all[name].extend(location.shape);
    return { name, description: (member ? '' : guard) + descriptions[name],
      inputSchema: { ...z.toJSONSchema(input, { target: 'draft-7', io: 'input' }), type: 'object' as const } };
  }),
}));

function requireApproval({ db, swarmId }: ToolContext, stage: string, after = 0) {
  const row = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
    FROM audit_verdicts WHERE swarm_id = ? AND stage = ?
      AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
    ORDER BY id DESC LIMIT 1`).get(swarmId, stage);
  const id = Number(row?.approval_id ?? 0);
  if (id <= after) throw new BoardError('AUDIT_REQUIRED', `Missing valid coordinator ${stage} APPROVE`);
  return id;
}

// M1's disposable-worktree cleanup uses --force. Keep dispatch excluded through non-forced removal.
function finish(ctx: ToolContext) {
  const { db, swarmId } = ctx;
  const failure = immediate(db, () => {
    const { repo_root: root, base_commit } = requireActive(db, swarmId);
    const preId = requireApproval(ctx, 'PRE_AUDIT');
    requireApproval(ctx, 'FINAL_AUDIT', preId);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['--literal-pathspecs', ...args],
      { cwd, encoding: 'utf8', stdio: 'pipe' });
    const target = () => {
      try { return git(root, 'symbolic-ref', '-q', 'HEAD').trim(); }
      catch { throw new BoardError('UNMERGED_WORKTREE', 'Check out the target branch, not a detached HEAD'); }
    };
    const targetRef = target();
    if (targetRef.startsWith('refs/heads/x-swarm/')) throw new BoardError('UNMERGED_WORKTREE', 'Check out a non-worker target branch');
    const trees = [];
    for (const { member_id } of db.prepare('SELECT member_id FROM members WHERE swarm_id = ?').all(swarmId)) {
      const m = getMember(db, swarmId, String(member_id));
      if (m.status === 'working') throw new BoardError('MEMBER_BUSY', `${member_id} is working`);
      const path = m.worktree_path;
      if (!path && !m.branch_name) continue;
      const branch = `x-swarm/${swarmId}/${member_id}`, ref = `refs/heads/${branch}`;
      if (!memberIdPattern.test(m.member_id) || m.branch_name !== branch ||
          (path && (path !== join(root, '.x-swarm/wt', m.member_id) || realpathSync(path) !== path ||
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

const resultText = ({ driver, text, durationMs }: AgentRunResult) => ({ driver, text, durationMs });
async function coordinate(name: string, args: unknown) {
  if (!Object.hasOwn(all, name)) throw new BoardError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  const { repo_root, swarm_id } = location.parse(args);
  const root = realpathSync(repo_root), dir = join(root, '.x-swarm'), path = join(dir, 'board.db');
  if (!existsSync(join(root, '.git')) || [dir, path].some(p => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new BoardError('INVALID_ARGUMENT', 'Expected a Git repository root with a local board');
  }
  if (name !== 'swarm_init' && !existsSync(path)) throw new BoardError('UNKNOWN_SWARM', 'No swarm board');
  const db = openBoardDb(path);
  try {
    if (name === 'swarm_init') {
      const existing = db.prepare(`SELECT id FROM swarms WHERE status = 'ACTIVE' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
      if (existing) throw new BoardError('SWARM_ALREADY_ACTIVE', '请先续办或完结现有 Swarm', { swarm_id: existing.id });
      const { goal, preset_path } = control.swarm_init.parse(args);
      const preset = resolve(fileURLToPath(new URL('../../', import.meta.url)), preset_path);
      if (!loadPreset(preset).members.some(m => m.member_id === 'coordinator' && m.role === 'coordinator')) {
        throw new BoardError('INVALID_ARGUMENT', 'Preset must bind coordinator to the coordinator role');
      }
      return { swarm_id: await initSwarm(db, root, goal, preset), status: 'ACTIVE' };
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
      return { ...swarm, swarm_id: swarmId, members };
    }
    if (name === 'swarm_finish') return finish(ctx);
    if (name === 'cast_verdict') z.object({ finding_ref: text }).parse(args);
    if (Object.hasOwn(schemas, name)) return await callTool(ctx, name, args);
    requireActive(db, swarmId);
    const check = (id: string, readonly = false) => {
      const m = getMember(db, swarmId, id);
      if (m.role === 'coordinator') throw new BoardError('FORBIDDEN_ROLE', 'Cannot dispatch a coordinator');
      if (!readonly && m.mode === 'write') requireApproval(ctx, 'PRE_AUDIT');
    };
    const opts = { keepWorktree: true };
    if (name === 'swarm_dispatch') {
      const { member_id, prompt, ...options } = control.swarm_dispatch.parse(args);
      check(member_id, options.readonly);
      return resultText(await dispatchMember(db, swarmId, member_id, prompt, options));
    }
    if (name === 'swarm_blind_round') {
      const { blind_group, prompts } = control.swarm_blind_round.parse(args);
      const ids = Object.keys(prompts);
      if (ids.length < 2) throw new BoardError('INVALID_ARGUMENT', 'Blind round requires at least two members');
      for (const id of ids) check(id, true);
      return (await dispatchBlindRound(db, swarmId, blind_group, prompts, opts)).map(resultText);
    }
    const { member_ids, summary, user_verbatim } = control.swarm_resume_feedback.parse(args);
    for (const id of member_ids) check(id);
    return (await resumeWithUserFeedback(db, swarmId, member_ids, summary, user_verbatim, opts)).map(resultText);
  } finally { db.close(); }
}

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const args = params.arguments ?? {};
    const result = member ? await callTool(member, params.name, args) : await coordinate(params.name, args);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    const code = error instanceof BoardError ? error.code : error instanceof z.ZodError ? 'INVALID_ARGUMENT' : 'TOOL_ERROR';
    const details = error instanceof BoardError ? error.details : {};
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, code, details }) }] };
  }
});
server.onclose = () => member?.db.close();
await server.connect(new StdioServerTransport());
