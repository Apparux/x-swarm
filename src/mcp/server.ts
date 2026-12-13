import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BoardError, getMember, getSwarm, openBoardDb } from '../db/board.ts';
import { X_SWARM_TOOLS } from '../drivers/types.ts';
import { callTool, schemas } from './tools.ts';

const { X_SWARM_DB_PATH: path, X_SWARM_SWARM_ID: swarmId,
  X_SWARM_MEMBER_ID: callerId, X_SWARM_REPO_ROOT: repoRoot } = process.env;
if (!path || !swarmId || !callerId || !repoRoot) throw new Error('Missing x_swarm MCP binding');
const db = openBoardDb(path);
const ctx = { db, swarmId, callerId };
getMember(db, swarmId, callerId);
if (getSwarm(db, swarmId).repo_root !== repoRoot) throw new Error('Mismatched repo root');

const server = new Server({ name: 'x_swarm', version: '1.0.0' }, { capabilities: { tools: {} } });
const descriptions = {
  board_read: 'Read visible events after a cursor; reread from zero after blind reveal.',
  board_post: 'Append a message to the shared board.',
  blind_submit: 'Submit one private draft per group, hidden from others until reveal.',
  blind_reveal: 'Coordinator: reveal a group when all expected members have submitted.',
  cast_verdict: 'Verifier or coordinator: record a review verdict with a reason.',
  get_worktree_diff: 'Inspect one member’s diff and untracked paths relative to the swarm base.',
  switch_member: 'Coordinator: change an idle member’s driver or settings.',
};
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: X_SWARM_TOOLS.map(name => ({
    name, description: descriptions[name],
    inputSchema: { ...z.toJSONSchema(schemas[name], { target: 'draft-7', io: 'input' }), type: 'object' as const },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const result = await callTool(ctx, params.name, params.arguments ?? {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    const code = error instanceof BoardError ? error.code : error instanceof z.ZodError ? 'INVALID_ARGUMENT' : 'TOOL_ERROR';
    const details = error instanceof BoardError ? error.details : {};
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message, code, details }) }] };
  }
});
server.onclose = () => db.close();
await server.connect(new StdioServerTransport());
