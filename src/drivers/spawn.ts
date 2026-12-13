import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DriverError, X_SWARM_TOOLS, mcpEnv } from './types.ts';
import type { AgentDriver, AgentRunRequest, AgentRunResult, McpBinding } from './types.ts';

export function writeMcpConfig(binding: McpBinding, agy = false) {
  const dir = agy ? join(binding.runtimeDir, '.agents') : binding.runtimeDir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, agy ? 'mcp_config.json' : 'mcp.json');
  const tools = agy ? Object.fromEntries(X_SWARM_TOOLS.map(name => [name, { eager: true }])) : undefined;
  const x_swarm = { command: 'node', args: [binding.serverScriptPath], env: mcpEnv(binding), tools };
  writeFileSync(path, JSON.stringify({ mcpServers: { x_swarm } }));
  return path;
}

type Output = Pick<AgentRunResult, 'rawStdout' | 'rawStderr' | 'durationMs' | 'exitCode'>;

export function spawnCli(cmd: string, args: string[], cwd: string, timeoutMs = 180_000,
                         env: NodeJS.ProcessEnv = process.env): Promise<Output> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(cmd, args, { shell: false, detached: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let rawStdout = '', rawStderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { rawStdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { rawStderr += chunk; });
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });

    // CLI 和它拉起的 stdio MCP 同属独立进程组。只杀父进程会留下占用管道的孙进程。
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      signalGroup('SIGTERM');
      grace = setTimeout(() => signalGroup('SIGKILL'), 3000);
    }, timeoutMs);

    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      // 组长退出且管道关闭后，仍可能有关闭了 stdio 的子进程。
      signalGroup('SIGKILL');
      if (grace || failure || exitCode !== 0) {
        const cause = failure ?? (signal ? new Error(signal) : undefined);
        reject(new DriverError(cmd, args, cwd, exitCode, !!grace, rawStderr, rawStdout, cause));
      } else {
        resolve({ rawStdout, rawStderr, exitCode, durationMs: Date.now() - start });
      }
    });
  });
}

export function sessionId(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing session ID');
  return value;
}

export async function runAgent(driver: AgentDriver, req: AgentRunRequest,
  parse: (stdout: string) => { sessionId: string; text: string }): Promise<AgentRunResult> {
  const { args, spawnCwd } = driver.buildArgs(req);
  const output = await spawnCli(driver.name, args, spawnCwd, req.timeoutMs);
  try {
    return { ...output, driver: driver.name, ...parse(output.rawStdout) };
  } catch (error) {
    throw new DriverError(driver.name, args, spawnCwd, output.exitCode, false,
      output.rawStderr, output.rawStdout, error);
  }
}
