import { z } from '../vendor/zod.mjs';
import {
  appendEvent, BoardError, castVerdict, extractMentions, getMember, getSwarm, immediate, listMemberIds, readBoard,
  requireActive, reveal, switchMember, type ToolContext,
} from '../db/board.ts';
import type { X_SWARM_TOOLS } from '../drivers/types.ts';
import { driverSchema, effortSchema, refineDriverEffort } from '../orchestrator/preset.ts';
import { getWorktreeDiff } from '../orchestrator/worktree.ts';

export type { ToolContext };
export type ToolName = typeof X_SWARM_TOOLS[number];
const nonempty = z.string().min(1);
const round = z.int().min(1);
const message = {
  content: nonempty.refine(value => Buffer.byteLength(value, 'utf8') <= 65536,
    '正文超过 64 KiB，请写入工作区文件后在消息板贴路径与摘要'),
  round: round.default(1), metadata: z.record(z.string(), z.unknown()).optional(),
};

const relArtifactPathSchema = z.string().min(1).max(240).refine(value => {
  if (value.trim() !== value) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) return false;
  const parts = value.replace(/\\/g, '/').split('/');
  return !parts.some(seg => seg === '..' || seg === '');
}, 'artifact_paths must be normalized workspace-relative file paths without ".." or control characters');

const artifactPathsSchema = z.array(relArtifactPathSchema).max(8)
  .transform(list => Array.from(new Set(list.map(p => p.replace(/\\/g, '/'))))).optional();

export const schemas = {
  board_read: z.object({
    after_id: z.int().min(0).default(0), limit: z.int().min(1).max(200).default(20),
    max_bytes: z.int().min(1).max(262144).default(32768).transform(v => Math.max(1024, v)),
    stage: z.string().optional(), event_type: z.string().optional(),
  }),
  board_post: z.object({ ...message, stage: z.string().default('default'), target_id: z.string().optional(), artifact_paths: artifactPathsSchema }),
  blind_submit: z.object({ ...message, stage: z.string().default('blind'), blind_group: nonempty }),
  blind_reveal: z.object({
    blind_group: nonempty,
    expected_members: z.array(z.string()).min(1).refine(ids => new Set(ids).size === ids.length, 'Duplicate members'),
  }),
  cast_verdict: z.object({
    stage: nonempty, round, target_member_id: nonempty,
    verdict: z.enum(['ACCEPT_FIX', 'REJECT_OVERENGINEERING', 'DEFER', 'APPROVE']),
    reason: z.string().trim().min(1), finding_ref: z.string().optional(),
  }),
  get_worktree_diff: z.object({
    member_id: nonempty,
    max_bytes: z.int().min(1024).max(262144).default(65536),
    paths: z.array(nonempty.refine(p => !p.includes('\0') && !p.startsWith('-'), 'Invalid path')).min(1).max(100).optional(),
    stat_only: z.boolean().optional(),
  }),
  switch_member: z.object({
    member_id: nonempty, driver: driverSchema, model: z.string().nullish(), effort: effortSchema.nullish(),
  }).superRefine(refineDriverEffort),
} satisfies Record<ToolName, z.ZodObject>;

export async function callTool(ctx: ToolContext, name: string, args: unknown) {
  const { db, swarmId, callerId } = ctx;
  const caller = getMember(db, swarmId, callerId);
  if (name === 'board_read') return readBoard(ctx, schemas.board_read.parse(args));
  if (name === 'get_worktree_diff') {
    const { member_id, max_bytes, paths, stat_only } = schemas.get_worktree_diff.parse(args);
    const member = getMember(db, swarmId, member_id);
    if (!member.worktree_path || !member.branch_name) throw new BoardError('NO_WORKTREE', 'No bound worktree');
    const { base_commit } = getSwarm(db, swarmId);
    const {
      diff, changedFiles, untrackedFiles, commitsAhead, truncated, totalBytes,
    } = await getWorktreeDiff(member.worktree_path, base_commit, max_bytes, { paths, statOnly: stat_only });
    return {
      member_id,
      branch_name: member.branch_name,
      base_commit,
      truncated,
      total_bytes: totalBytes,
      commits_ahead: commitsAhead,
      changed_files: changedFiles,
      untracked_files: untrackedFiles,
      diff,
    };
  }

  return immediate(db, () => {
    requireActive(db, swarmId);
    if (((name === 'blind_reveal' || name === 'switch_member') && caller.role !== 'coordinator') ||
        (name === 'cast_verdict' && caller.role === 'worker')) {
      throw new BoardError('FORBIDDEN_ROLE', `${caller.role} cannot call ${name}`);
    }
    switch (name) {
      case 'board_post': {
        const { content, metadata, target_id, stage, round, artifact_paths } = schemas.board_post.parse(args);
        const mentions = extractMentions(content, listMemberIds(db, swarmId), callerId, target_id);
        const payload: Record<string, unknown> = { content };
        if (metadata !== undefined) payload.metadata = metadata;
        if (mentions.length) payload.mentions = mentions;
        if (artifact_paths?.length) payload.artifact_paths = artifact_paths;
        const event = appendEvent(ctx, 'message', payload, { target_id: target_id ?? (mentions.length === 1 ? mentions[0] : undefined), stage, round });
        return {
          ...event, swarm_id: swarmId, sender_id: callerId,
          target_id: target_id ?? (mentions.length === 1 ? mentions[0] : null),
          mentions,
          ...(artifact_paths?.length ? { artifact_paths } : {}),
          stage, round,
        };
      }
      case 'blind_submit': {
        const { content, metadata, blind_group, stage, round } = schemas.blind_submit.parse(args);
        if (db.prepare(`SELECT 1 FROM board_events
          WHERE swarm_id = ? AND blind_group = ? AND event_type = 'blind_revealed' LIMIT 1`).get(swarmId, blind_group)) {
          throw new BoardError('BLIND_ALREADY_REVEALED', `Blind group "${blind_group}" has already been revealed`);
        }
        const event = appendEvent(ctx, 'blind_draft', { content, metadata }, { blind_group, stage, round });
        return { ...event, blind_group, sender_id: callerId, blind_locked: 1 };
      }
      case 'blind_reveal': {
        const { blind_group, expected_members } = schemas.blind_reveal.parse(args);
        return reveal(ctx, blind_group, expected_members);
      }
      case 'cast_verdict': return castVerdict(ctx, schemas.cast_verdict.parse(args));
      case 'switch_member': return switchMember(ctx, schemas.switch_member.parse(args));
      default: throw new BoardError('UNKNOWN_TOOL', `Unknown tool: ${name}`);
    }
  });
}
