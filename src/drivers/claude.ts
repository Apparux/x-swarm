import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { DriverError, type AgentDriver, type AgentRunRequest } from './types.ts';
import { runAgent, sessionId, writeMcpConfig } from './spawn.ts';
import { extractClaudeUsage } from './usage.ts';
import { resolveWorktreeGitWritablePaths } from './worktree-git.ts';

const CLAUDE_SETTINGS_REJECTION_RE =
  /unknown option ['"]--settings['"]|settings passed with --settings.*failed validation|unexpected argument ['"]--settings['"]/i;

const claudeSkipSandboxCache = new Map<string, boolean>();

function resolveBinaryCacheKey(bin: string): string {
  const sigFor = (candidate: string): string | null => {
    try {
      const info = statSync(candidate, { throwIfNoEntry: false, bigint: true });
      if (!info?.isFile()) return null;
      accessSync(candidate, constants.X_OK);
      let real = candidate;
      try { real = realpathSync(candidate); } catch { /* Keep candidate path. */ }
      const realInfo = statSync(real, { throwIfNoEntry: false, bigint: true }) ?? info;
      return `${real}:${realInfo.ino}:${realInfo.size}:${realInfo.mtimeNs}`;
    } catch {
      return null;
    }
  };
  if (bin.includes('/') || bin.includes(sep)) {
    return sigFor(bin) ?? `path:${bin}`;
  }
  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const hit = sigFor(join(dir, bin));
    if (hit) return hit;
  }
  return `missing:${rawPath}:${bin}`;
}

export function toClaudeSandboxPath(absPath: string): string {
  return absPath.startsWith('/') && !absPath.startsWith('//') ? `/${absPath}` : absPath;
}

export function isClaudeSettingsRejectionError(stderr: string): boolean {
  return CLAUDE_SETTINGS_REJECTION_RE.test(stderr);
}

export function clearClaudeFallbackCache(): void {
  claudeSkipSandboxCache.clear();
}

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

export function parseClaude(stdout: string, model?: string | null) {
  const result = extractClaudeResult(stdout);
  if (result.is_error === true || result.subtype !== 'success') {
    throw new Error(`Claude ${result.subtype}: ${result.result ?? result.error}`);
  }
  const usage = extractClaudeUsage(result, model);
  return {
    sessionId: sessionId(result.session_id),
    text: typeof result.result === 'string' ? result.result : '',
    ...(usage ? { usage } : {}),
  };
}

export function buildClaudeArgs(
  req: AgentRunRequest & { skipSandboxSettings?: boolean },
): { args: string[]; spawnCwd: string } {
  const { prompt, mode, targetDir, model, effort, resumeSessionId, mcp, skipSandboxSettings } = req;
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode'];
  if (mode === 'write') args.push('bypassPermissions');
  else if (mode === 'verify') args.push('dontAsk', '--tools', 'Read,Glob,Grep,Bash',
    '--allowedTools', 'Read,Glob,Grep,Bash,mcp__x_swarm__*', '--disallowedTools', 'Edit,Write,NotebookEdit');
  else args.push('dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*');

  if (!skipSandboxSettings && mode !== 'readonly') {
    // Additive merge only: NEVER set sandbox.enabled so host/user sandbox choice is preserved.
    const sandbox: Record<string, unknown> = { network: { allowLocalBinding: true } };
    if (mode === 'write') {
      const gitPaths = resolveWorktreeGitWritablePaths(targetDir);
      if (gitPaths.length > 0) {
        sandbox.filesystem = { allowWrite: gitPaths.map(toClaudeSandboxPath) };
      }
    }
    args.push('--settings', JSON.stringify({ sandbox }));
  }

  args.push('--mcp-config', writeMcpConfig(mcp), '--strict-mcp-config');
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  args.push('--', prompt);
  return { args, spawnCwd: targetDir };
}

export const claudeDriver: AgentDriver = {
  name: 'claude',
  buildArgs(req) { return buildClaudeArgs(req); },
  async run(req) {
    const cacheKey = resolveBinaryCacheKey('claude');
    const skip = claudeSkipSandboxCache.get(cacheKey) === true;
    const runWithSkip = (skipSandboxSettings: boolean) => {
      const runner: AgentDriver = {
        ...claudeDriver,
        buildArgs: (r) => buildClaudeArgs({ ...r, skipSandboxSettings }),
      };
      return runAgent(runner, req, stdout => parseClaude(stdout, req.model));
    };

    try {
      const res = await runWithSkip(skip);
      return { ...res, timing: res.timing };
    } catch (err) {
      if (
        !skip &&
        req.mode !== 'readonly' &&
        err instanceof DriverError &&
        !err.timedOut &&
        (err.timing?.stdout_bytes ?? 0) === 0 &&
        !err.stdoutSnippet.trim() &&
        isClaudeSettingsRejectionError(err.stderr)
      ) {
        if (claudeSkipSandboxCache.size > 32) claudeSkipSandboxCache.clear();
        claudeSkipSandboxCache.set(cacheKey, true);
        const retryRes = await runWithSkip(true);
        return { ...retryRes, timing: retryRes.timing };
      }
      throw err;
    }
  },
};
