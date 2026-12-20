import type { AgentDriver } from './types.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';

function extractClaudeResult(stdout: string): Record<string, any> {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('Empty Claude output');
  try {
    const single = JSON.parse(trimmed);
    if (single && typeof single === 'object' && ('subtype' in single || 'is_error' in single || 'result' in single)) {
      return single;
    }
  } catch { /* Fall through to NDJSON stream-json parsing. */ }

  let resultEvent: Record<string, any> | null = null;
  let lastSession: string | null = null;
  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const ev = JSON.parse(t);
    if (typeof ev.session_id === 'string' && ev.session_id.trim()) lastSession = ev.session_id;
    if (ev.type === 'result') resultEvent = ev;
  }
  if (!resultEvent) throw new Error('Missing Claude stream-json result event');
  if (!resultEvent.session_id && lastSession) resultEvent.session_id = lastSession;
  return resultEvent;
}

export function parseClaude(stdout: string) {
  const result = extractClaudeResult(stdout);
  if (result.is_error === true || result.subtype !== 'success') {
    throw new Error(`Claude ${result.subtype}: ${result.result ?? result.error}`);
  }
  return { sessionId: sessionId(result.session_id), text: typeof result.result === 'string' ? result.result : '' };
}

export const claudeDriver: AgentDriver = {
  name: 'claude',
  buildArgs({ prompt, mode, targetDir, model, effort, resumeSessionId, mcp }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode'];
    if (mode === 'write') args.push('bypassPermissions');
    else if (mode === 'verify') args.push('dontAsk', '--tools', 'Read,Glob,Grep,Bash',
      '--allowedTools', 'Read,Glob,Grep,Bash,mcp__x_swarm__*', '--disallowedTools', 'Edit,Write,NotebookEdit');
    else args.push('dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*');
    args.push('--mcp-config', writeMcpConfig(mcp), '--strict-mcp-config');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    args.push('--', prompt);
    return { args, spawnCwd: targetDir };
  },
  async run(req) {
    const res = await runAgent(claudeDriver, req, parseClaude);
    return { ...res, timing: res.timing };
  },
};
