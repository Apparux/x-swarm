import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { mcpEnv, X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS, type AgentDriver, type AgentRunRequest } from './types.ts';
import { runAgent, sessionId as requireId } from './spawn.ts';

export type CodexSandboxCompat = 'v2' | 'legacy';

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function resolveWorktreeGitWritablePaths(targetDir: string): string[] {
  try {
    const dotGitPath = join(targetDir, '.git');
    const dotGitStat = statSync(dotGitPath, { throwIfNoEntry: false });
    if (!dotGitStat?.isFile()) return [];

    const dotGitContent = readFileSync(dotGitPath, 'utf8');
    const gitDirMatch = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
    if (!gitDirMatch) return [];

    const baseDir = canonicalPath(targetDir);
    const gitDir = canonicalPath(resolve(baseDir, gitDirMatch[1].trim()));

    let rawCommonDir = resolve(gitDir, '../..');
    try {
      const commonDirFile = join(gitDir, 'commondir');
      if (statSync(commonDirFile, { throwIfNoEntry: false })?.isFile()) {
        const commonRel = readFileSync(commonDirFile, 'utf8').trim();
        if (commonRel) rawCommonDir = resolve(gitDir, commonRel);
      }
    } catch { /* Fallback to parent-of-worktrees directory. */ }
    const gitCommonDir = canonicalPath(rawCommonDir);

    const paths: string[] = [gitDir, join(gitCommonDir, 'objects')];

    try {
      const headFile = join(gitDir, 'HEAD');
      if (statSync(headFile, { throwIfNoEntry: false })?.isFile()) {
        const headContent = readFileSync(headFile, 'utf8');
        const refMatch = /^ref:\s*(.+)$/m.exec(headContent);
        if (refMatch) {
          const refName = refMatch[1].trim();
          const refsRoot = join(gitCommonDir, 'refs');
          const logsRefsRoot = join(gitCommonDir, 'logs', 'refs');
          const refPath = resolve(gitCommonDir, refName);
          const logPath = resolve(join(gitCommonDir, 'logs'), refName);
          if (refName.startsWith('refs/') && refPath.startsWith(refsRoot + sep) && logPath.startsWith(logsRefsRoot + sep)) {
            const refsHeadsDir = join(refsRoot, 'heads');
            const logsHeadsDir = join(logsRefsRoot, 'heads');
            const refDir = dirname(refPath);
            const logDir = dirname(logPath);
            const isScopedSubdir = refDir !== refsHeadsDir && refDir.startsWith(refsHeadsDir + sep);
            if (isScopedSubdir) {
              paths.push(refDir);
              if (logDir !== logsHeadsDir && logDir.startsWith(logsHeadsDir + sep) && existsSync(logDir)) {
                paths.push(logDir);
              } else {
                paths.push(logPath, `${logPath}.lock`);
              }
            } else {
              // Flat top-level branch (e.g. refs/heads/foo): never grant all of refs/heads.
              paths.push(refPath, `${refPath}.lock`, logPath, `${logPath}.lock`);
            }
          }
        }
      }
    } catch { /* Detached or unreadable HEAD: keep gitDir + objects. */ }

    return [...new Set(paths)];
  } catch {
    return [];
  }
}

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

export function buildCodexArgs(
  req: AgentRunRequest & { sandboxCompat?: CodexSandboxCompat },
): { args: string[]; spawnCwd: string } {
  const { prompt, mode, targetDir, model, effort, resumeSessionId, mcp } = req;
  const compat: CodexSandboxCompat = req.sandboxCompat
    ?? (process.env.XSWARM_CODEX_SANDBOX_COMPAT === 'legacy' ? 'legacy' : 'v2');
  const gitWritablePaths = mode === 'write' ? resolveWorktreeGitWritablePaths(targetDir) : [];

  const args: string[] = [];
  if (compat === 'legacy') {
    const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
    if (resumeSessionId) {
      args.push('exec', 'resume', '--json', '-c', `sandbox_mode="${sandbox}"`);
    } else {
      args.push('exec', '--json', '-s', sandbox, '-C', targetDir);
    }
    if (mode === 'write' && gitWritablePaths.length > 0) {
      args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(gitWritablePaths)}`);
    }
  } else {
    if (resumeSessionId) {
      args.push('exec', 'resume', '--json');
    } else {
      args.push('exec', '--json', '-C', targetDir);
    }
    if (mode === 'readonly') {
      args.push('-c', 'default_permissions=":read-only"');
    } else {
      const baseProfile = mode === 'write' ? ':workspace' : ':read-only';
      args.push(
        '--enable', 'network_proxy',
        '-c', 'default_permissions="xswarm"',
        '-c', `permissions.xswarm.extends="${baseProfile}"`,
        '-c', 'permissions.xswarm.network.enabled=true',
        '-c', 'permissions.xswarm.network.allow_local_binding=true',
        '-c', 'permissions.xswarm.network.mode="limited"',
      );
      if (mode === 'write' && gitWritablePaths.length > 0) {
        const fsTable = gitWritablePaths.map(p => `${JSON.stringify(p)}="write"`).join(', ');
        args.push('-c', `permissions.xswarm.filesystem={ ${fsTable} }`);
      }
    }
  }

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
}

export const codexDriver: AgentDriver = {
  name: 'codex',
  buildArgs(req) { return buildCodexArgs(req); },
  async run(req) {
    const res = await runAgent(codexDriver, req, parseCodex);
    return { ...res, timing: res.timing };
  },
};
