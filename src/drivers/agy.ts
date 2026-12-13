import type { AgentDriver } from './types.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';

export function parseAgy(stdout: string) {
  const result = JSON.parse(stdout);
  if (result.status !== 'SUCCESS') throw new Error(`agy ${result.status}: ${JSON.stringify(result.error)}`);
  return { sessionId: sessionId(result.conversation_id), text: typeof result.response === 'string' ? result.response.trimEnd() : '' };
}

export const agyDriver: AgentDriver = {
  name: 'agy',
  buildArgs({ prompt, mode, targetDir, model, effort, resumeSessionId, mcp }) {
    writeMcpConfig(mcp, true);
    const args = ['-p', prompt, '--output-format', 'json', '--mode'];
    if (mode === 'write') args.push('auto', '--dangerously-skip-permissions', '--add-dir', targetDir);
    else args.push('plan', '--add-dir', targetDir, '--settings',
      '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","command(*)"]}}');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeSessionId) args.push('--conversation', resumeSessionId);
    return { args, spawnCwd: mcp.runtimeDir };
  },
  run(req) { return runAgent(agyDriver, req, parseAgy); },
};
