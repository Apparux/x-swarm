import type { AgentDriver } from './types.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';

function extractAgyResult(stdout: string): Record<string, any> {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('Empty agy output');
  try {
    const single = JSON.parse(trimmed);
    if (single && typeof single === 'object' && 'status' in single) {
      return single;
    }
  } catch { /* Fall through to NDJSON stream-json parsing. */ }

  let resultPayload: Record<string, any> | null = null;
  let initConvId: string | null = null;
  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const ev = JSON.parse(t);
    if (ev.event === 'init' && typeof ev.conversation_id === 'string' && ev.conversation_id.trim()) {
      initConvId = ev.conversation_id;
    }
    if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
      resultPayload = ev.result;
    }
  }
  if (!resultPayload) throw new Error('Missing agy stream-json result event');
  if (!resultPayload.conversation_id && initConvId) resultPayload.conversation_id = initConvId;
  return resultPayload;
}

export function parseAgy(stdout: string) {
  const result = extractAgyResult(stdout);
  if (result.status !== 'SUCCESS') throw new Error(`agy ${result.status}: ${JSON.stringify(result.error)}`);
  return { sessionId: sessionId(result.conversation_id), text: typeof result.response === 'string' ? result.response.trimEnd() : '' };
}

export const agyDriver: AgentDriver = {
  name: 'agy',
  buildArgs({ prompt, mode, targetDir, model, effort, resumeSessionId, mcp }) {
    writeMcpConfig(mcp, true);
    const args = ['-p', prompt, '--output-format', 'stream-json', '--mode'];
    if (mode === 'write') args.push('auto', '--dangerously-skip-permissions', '--add-dir', targetDir);
    else if (mode === 'verify') args.push('plan', '--add-dir', targetDir, '--settings',
      '{"permissions":{"allow":["mcp(x_swarm/*)","command(*)"],"deny":["write_file(*)","edit_file(*)"]}}');
    else args.push('plan', '--add-dir', targetDir, '--settings',
      '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","command(*)"]}}');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeSessionId) args.push('--conversation', resumeSessionId);
    return { args, spawnCwd: mcp.runtimeDir };
  },
  async run(req) {
    const res = await runAgent(agyDriver, req, parseAgy);
    return { ...res, timing: res.timing };
  },
};
