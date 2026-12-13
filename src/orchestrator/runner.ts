import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { appendEvent, BoardError, getMember, getSwarm, immediate, now, requireActive } from '../db/board.ts';
import { getDriver } from '../drivers/index.ts';
import { spawnCli } from '../drivers/spawn.ts';
import { loadPreset } from './preset.ts';
import { cleanupWorktree, createWorktree, resolveMemberTargetDir } from './worktree.ts';

export { SwarmHaltedError } from '../db/board.ts';

export async function initSwarm(db: DatabaseSync, repoRoot: string, goal: string, presetPath?: string | URL) {
  const preset = loadPreset(presetPath);
  const root = realpathSync(repoRoot);
  const { rawStdout } = await spawnCli('git', ['-C', root, 'rev-parse', 'HEAD'], root);
  const swarmId = randomUUID();
  immediate(db, () => {
    db.prepare('INSERT INTO swarms (id, goal, preset_name, repo_root, base_commit) VALUES (?, ?, ?, ?, ?)')
      .run(swarmId, goal, preset.name, root, rawStdout.trim());
    const add = db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, model, effort, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const m of preset.members) {
      add.run(swarmId, m.member_id, m.role, m.driver, m.model ?? null, m.effort ?? null, m.mode);
    }
  });
  return swarmId;
}

type Options = {
  timeoutMs?: number;
  // A multi-turn caller owns the worktrees until cleanupSwarmWorktrees in its finally block.
  keepWorktree?: boolean;
};

function requireSession(session: string | null, id: string) {
  if (!session?.trim()) throw new BoardError('NO_SESSION', `No session to resume for ${id}`);
  return session;
}

export async function dispatchMember(db: DatabaseSync, swarmId: string, memberId: string, prompt: string,
                                     opts: Options & { readonly?: boolean; resume?: boolean } = {}) {
  const ids = [swarmId, memberId] as const;
  const { swarm, member, resumeSessionId } = immediate(db, () => {
    const swarm = requireActive(db, swarmId);
    const member = getMember(db, ...ids);
    // runtime/<member_id> is shared by swarms in one repo. Never overwrite a live MCP binding.
    if (db.prepare("SELECT 1 FROM members WHERE member_id = ? AND status = 'working'").get(memberId)) {
      throw new BoardError('MEMBER_BUSY', `${memberId} is working`);
    }
    const resumeSessionId = opts.resume ? requireSession(member.session_id, memberId) : undefined;
    db.prepare(`UPDATE members SET status = 'working', updated_at = ${now} WHERE swarm_id = ? AND member_id = ?`)
      .run(...ids);
    return { swarm, member, resumeSessionId };
  });
  const repoRoot = swarm.repo_root;
  const mode = opts.readonly ? 'readonly' : member.mode;
  let keepWorktree = Boolean(opts.keepWorktree);
  let worktreeBound = Boolean(member.worktree_path);
  let result;
  let runError: unknown;
  let cleanupError: unknown;
  try {
    if (mode === 'write' && !member.worktree_path) {
      keepWorktree = false;
      const wt = await createWorktree(repoRoot, swarmId, memberId, swarm.base_commit);
      member.worktree_path = wt.worktreePath;
      member.branch_name = wt.branchName;
      db.prepare(`UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?`)
        .run(wt.worktreePath, wt.branchName, ...ids);
      worktreeBound = true;
      keepWorktree = Boolean(opts.keepWorktree);
    }
    const targetDir = resolveMemberTargetDir({ ...member, mode }, repoRoot);
    const driver = getDriver(member.driver);
    // A verdict may have halted the swarm while Git was running. Serialize launch with that verdict.
    const { pending } = immediate(db, () => {
      requireActive(db, swarmId);
      const pending = driver.run({
        prompt, mode, targetDir, model: member.model, effort: member.effort, resumeSessionId, timeoutMs: opts.timeoutMs,
        mcp: {
          serverScriptPath: fileURLToPath(new URL('../mcp/server.ts', import.meta.url)),
          dbPath: join(repoRoot, '.x-swarm', 'board.db'), swarmId, memberId, repoRoot,
          runtimeDir: join(repoRoot, '.x-swarm', 'runtime', memberId),
        },
      });
      return { pending };
    });
    result = await pending;
    return result;
  } catch (error) {
    runError = error;
    throw error;
  } finally {
    try {
      if (mode === 'write' && !keepWorktree && member.worktree_path && member.branch_name) {
        await cleanupWorktree(repoRoot, member.worktree_path, member.branch_name);
        if (worktreeBound) {
          db.prepare('UPDATE members SET worktree_path = NULL, branch_name = NULL WHERE swarm_id = ? AND member_id = ?')
            .run(...ids);
        }
      }
    } catch (error) {
      cleanupError = error;
    }
    const status = result && !cleanupError ? 'waiting' : 'error';
    let statusError: unknown;
    try {
      db.prepare(`UPDATE members SET status = ?, session_id = COALESCE(?, session_id), updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ?`).run(status, result?.sessionId ?? null, ...ids);
    } catch (error) {
      statusError = error;
    }
    const errors = [runError, cleanupError, statusError].filter(error => error != null);
    if (errors.length > 1) throw new AggregateError(errors, `Dispatch finalization failed: ${memberId}`);
    if (runError == null && errors.length) throw errors[0];
  }
}

// Wait for surviving siblings before callers inspect the board or remove a worktree.
async function finishAll<T>(jobs: Promise<T>[]) {
  const settled = await Promise.allSettled(jobs);
  const failures = settled.filter(r => r.status === 'rejected').map(r => r.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Multiple swarm operations failed');
  return settled.filter(r => r.status === 'fulfilled').map(r => r.value);
}

export async function dispatchBlindRound(db: DatabaseSync, swarmId: string, group: string,
                                         prompts: Record<string, string>, opts: Options = {}) {
  requireActive(db, swarmId);
  return finishAll(Object.entries(prompts).map(([id, prompt]) => dispatchMember(db, swarmId, id,
    `${prompt}\nUse x_swarm blind_submit with blind_group=${JSON.stringify(group)}, then call board_read.`,
    { ...opts, readonly: true })));
}

export async function resumeWithUserFeedback(db: DatabaseSync, swarmId: string, memberIds: string[],
                                             summary: string, userVerbatim: string, opts: Options = {}) {
  immediate(db, () => {
    requireActive(db, swarmId);
    appendEvent({ db, swarmId, callerId: 'user' }, 'user_feedback',
      { summary, user_verbatim: userVerbatim, target_members: memberIds });
  });
  for (const id of memberIds) requireSession(getMember(db, swarmId, id).session_id, id);
  const prompt = `【上轮汇总结论】\n${summary}\n\n【用户原话（请逐字核对响应）】\n${userVerbatim}`;
  return finishAll(memberIds.map(id => dispatchMember(db, swarmId, id, prompt, { ...opts, resume: true })));
}

export async function cleanupSwarmWorktrees(db: DatabaseSync, swarmId: string) {
  const { repo_root } = getSwarm(db, swarmId);
  const members = db.prepare(`SELECT member_id FROM members WHERE swarm_id = ? AND worktree_path IS NOT NULL`)
    .all(swarmId);
  await finishAll(members.map(async row => {
    const m = immediate(db, () => {
      const member = getMember(db, swarmId, String(row.member_id));
      if (member.status === 'working') throw new BoardError('MEMBER_BUSY', `${member.member_id} is working`);
      db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = ?")
        .run(swarmId, member.member_id);
      return member;
    });
    try {
      await cleanupWorktree(repo_root, m.worktree_path!, m.branch_name!);
      db.prepare(`UPDATE members SET worktree_path = NULL, branch_name = NULL, status = ?, updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ?`).run(m.status, swarmId, m.member_id);
    } catch (error) {
      db.prepare("UPDATE members SET status = 'error' WHERE swarm_id = ? AND member_id = ?").run(swarmId, m.member_id);
      throw error;
    }
  }));
}
