import type { AgentDriver } from './types.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';

export function parseClaude(stdout: string) {
  const result = JSON.parse(stdout);
  if (result.is_error === true || result.subtype !== 'success') {
    throw new Error(`Claude ${result.subtype}: ${result.result ?? result.error}`);
  }
  return { sessionId: sessionId(result.session_id), text: typeof result.result === 'string' ? result.result : '' };
}

export const claudeDriver: AgentDriver = {
  name: 'claude',
  buildArgs({ prompt, mode, targetDir, model, effort, resumeSessionId, mcp }) {
    const args = ['-p', '--output-format', 'json', '--permission-mode'];
    if (mode === 'write') args.push('bypassPermissions');
    else args.push('dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*');
    args.push('--mcp-config', writeMcpConfig(mcp), '--strict-mcp-config');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    args.push('--', prompt);
    return { args, spawnCwd: targetDir };
  },
  run(req) { return runAgent(claudeDriver, req, parseClaude); },
};
