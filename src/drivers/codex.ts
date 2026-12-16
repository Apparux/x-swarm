import { mcpEnv, X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS, type AgentDriver } from './types.ts';
import { runAgent, sessionId as requireId } from './spawn.ts';

export function parseCodex(stdout: string) {
  let sessionId: unknown;
  let last = '', final: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (ev.type === 'error' || ev.type === 'turn.failed' ||
        (ev.item?.type === 'mcp_tool_call' && ev.item.status === 'failed')) {
      throw new Error(`Codex ${ev.type}: ${JSON.stringify(ev.error ?? ev.item?.error ?? ev.message ?? ev)}`);
    }
    if (ev.type === 'thread.started' && sessionId === undefined) sessionId = ev.thread_id ?? null;
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
      last = typeof ev.item.text === 'string' ? ev.item.text : '';
      if (ev.item.phase === 'final_answer') final = last;
    }
  }
  return { sessionId: requireId(sessionId), text: final ?? last };
}

export const codexDriver: AgentDriver = {
  name: 'codex',
  buildArgs({ prompt, mode, targetDir, model, effort, resumeSessionId, mcp }) {
    const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
    const args = resumeSessionId
      ? ['exec', 'resume', '--json', '-c', `sandbox_mode="${sandbox}"`]
      : ['exec', '--json', '-s', sandbox, '-C', targetDir];
    args.push('-c', 'approval_policy="never"');
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
    const prefix = 'mcp_servers.x_swarm';
    const serverArgs = mcp.coordinator ? [mcp.serverScriptPath, '--coordinator'] : [mcp.serverScriptPath];
    args.push('-c', `${prefix}.command="node"`, '-c', `${prefix}.args=${JSON.stringify(serverArgs)}`);
    const envEntries = mcp.coordinator
      ? (mcp.coordinatorRunToken ? { X_SWARM_COORDINATOR_RUN_TOKEN: mcp.coordinatorRunToken } : null)
      : mcpEnv(mcp);
    if (envEntries) {
      const env = Object.entries(envEntries).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',');
      args.push('-c', `${prefix}.env={${env}}`);
    }
    const tools = mcp.coordinator ? [...X_SWARM_TOOLS, ...X_SWARM_COORDINATOR_TOOLS] : [...X_SWARM_TOOLS];
    for (const tool of tools) args.push('-c', `${prefix}.tools.${tool}.approval_mode="approve"`);
    args.push('--');
    if (resumeSessionId) args.push(resumeSessionId);
    args.push(prompt);
    return { args, spawnCwd: targetDir };
  },
  run(req) { return runAgent(codexDriver, req, parseCodex); },
};
