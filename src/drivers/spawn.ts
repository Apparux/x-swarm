import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DriverError, X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS, mcpEnv } from './types.ts';
import type {
  AgentDriver, AgentRunRequest, AgentRunResult, DriverMode, DriverTiming, EffortLevel, McpBinding, NonFatalToolError, SpawnResult,
} from './types.ts';
import type { TokenUsage } from './usage.ts';
import { extractActivityFromLine, extractSessionIdFromLine } from './activity.ts';

export type { SpawnResult };

export function writeMcpConfig(binding: McpBinding, agy = false) {
  const dir = agy ? join(binding.runtimeDir, '.agents') : binding.runtimeDir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, agy ? 'mcp_config.json' : 'mcp.json');
  const toolList = binding.coordinator ? [...X_SWARM_TOOLS, ...X_SWARM_COORDINATOR_TOOLS] : [...X_SWARM_TOOLS];
  const tools = agy ? Object.fromEntries(toolList.map(name => [name, { eager: true }])) : undefined;
  const args = binding.coordinator ? [binding.serverScriptPath, '--coordinator'] : [binding.serverScriptPath];
  const env = binding.coordinator
    ? (binding.coordinatorRunToken ? { X_SWARM_COORDINATOR_RUN_TOKEN: binding.coordinatorRunToken } : {})
    : mcpEnv(binding);
  const x_swarm = { command: 'node', args, env, tools };
  writeFileSync(path, JSON.stringify({ mcpServers: { x_swarm } }));
  return path;
}

type ActiveChild = {
  pid: number;
  detached: boolean;
  terminate: (signal: NodeJS.Signals) => void;
  closed: Promise<void>;
};
const activeChildren = new Set<ActiveChild>();

export async function terminateActiveChildren(graceMs = 1500): Promise<void> {
  const snapshot = [...activeChildren];
  if (!snapshot.length) return;
  for (const entry of snapshot) entry.terminate('SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(snapshot.map(entry => entry.closed)),
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  for (const entry of snapshot) {
    if (activeChildren.has(entry)) entry.terminate('SIGKILL');
  }
}

export const RAW_STDOUT_LIMIT = 16 * 1024 * 1024;
export const RAW_STDOUT_HEAD = 1024 * 1024;
export const RAW_STDERR_LIMIT = 1024 * 1024;
export const RAW_STDERR_HEAD = 64 * 1024;
export const EXIT_CLOSE_GRACE_MS = 1000;
export const MCP_DISPATCH_TIMEOUT_MS = 150_000;
export const MCP_WRITE_DISPATCH_TIMEOUT_MS = 300_000;
export const MCP_XHIGH_DISPATCH_TIMEOUT_MS = 300_000;
export const MCP_XHIGH_WRITE_DISPATCH_TIMEOUT_MS = 600_000;
export const MCP_MAX_DISPATCH_TIMEOUT_MS = 900_000;
export const MCP_SAFE_WAIT_MS = 120_000;
export const HIGH_TIMEOUT_EFFORTS = new Set<EffortLevel>(['xhigh', 'max', 'ultra', 'persistent']);

export function resolveDefaultTimeoutMs({ mode, isBlind, effectiveEffort }: {
  mode: DriverMode;
  isBlind: boolean;
  effectiveEffort: EffortLevel | null;
}) {
  const highEffort = effectiveEffort !== null && HIGH_TIMEOUT_EFFORTS.has(effectiveEffort);
  if (mode === 'write' && !isBlind) {
    return highEffort ? MCP_XHIGH_WRITE_DISPATCH_TIMEOUT_MS : MCP_WRITE_DISPATCH_TIMEOUT_MS;
  }
  return highEffort ? MCP_XHIGH_DISPATCH_TIMEOUT_MS : MCP_DISPATCH_TIMEOUT_MS;
}

export function capRawOutput(text: string, limit: number, head: number): string {
  if (text.length <= limit) return text;
  let headEnd = text.lastIndexOf('\n', head);
  if (headEnd < 0) headEnd = text.indexOf('\n', head);
  if (headEnd >= 0 && headEnd + 1 < limit) {
    const tailStart = text.indexOf('\n', text.length - (limit - (headEnd + 1)));
    if (tailStart > headEnd) {
      return text.slice(0, headEnd + 1) + text.slice(tailStart + 1);
    }
  }
  return text.slice(0, head) + text.slice(-(limit - head));
}

export function spawnCli(cmd: string, args: string[], cwd: string, timeoutMs = 180_000,
                         env: NodeJS.ProcessEnv = process.env, detached = true,
                         onStdoutLine?: (line: string) => void,
                         onProgress?: (progress: { stdoutBytes: number; lastOutputAt: number }) => void): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(cmd, args, { shell: false, detached, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let rawStdout = '', rawStderr = '', lineBuf = '';
    let firstStdoutAt: number | null = null;
    let lastStdoutAt: number | null = null;
    let lastProgressAt = 0;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (chunk.length > 0) {
        const nowMs = Date.now();
        const isFirstChunk = firstStdoutAt === null;
        if (isFirstChunk) firstStdoutAt = nowMs;
        lastStdoutAt = nowMs;
        stdoutBytes += Buffer.byteLength(chunk, 'utf8');
        if (onProgress && (isFirstChunk || nowMs - lastProgressAt >= 250)) {
          lastProgressAt = nowMs;
          try { onProgress({ stdoutBytes, lastOutputAt: nowMs }); } catch { /* Non-fatal live progress callback. */ }
        }
      }
      rawStdout += chunk;
      if (rawStdout.length > RAW_STDOUT_LIMIT * 1.25) {
        rawStdout = capRawOutput(rawStdout, RAW_STDOUT_LIMIT, RAW_STDOUT_HEAD);
      }
      if (!onStdoutLine) return;
      lineBuf += chunk;
      let nl = lineBuf.indexOf('\n');
      while (nl >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        try { onStdoutLine(line); } catch { /* Non-fatal live activity callback. */ }
        nl = lineBuf.indexOf('\n');
      }
      if (lineBuf.length > 4 * 1024 * 1024) lineBuf = '';
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (chunk.length > 0) stderrBytes += Buffer.byteLength(chunk, 'utf8');
      rawStderr += chunk;
      if (rawStderr.length > RAW_STDERR_LIMIT * 1.25) {
        rawStderr = capRawOutput(rawStderr, RAW_STDERR_LIMIT, RAW_STDERR_HEAD);
      }
    });
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });

    // CLI 是独立组长；MCP 的 git 叶子继承该组，自己超时时只终止自身。
    const terminate = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (!detached) {
        try { child.kill(signal); } catch { /* ignore */ }
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      }
    };
    let resolveClosed!: () => void;
    const closed = new Promise<void>(r => { resolveClosed = r; });
    let activeEntry: ActiveChild | undefined;
    const track = () => {
      if (activeEntry || !child.pid) return;
      activeEntry = { pid: child.pid, detached, terminate, closed };
      activeChildren.add(activeEntry);
    };
    track();
    child.once('spawn', track);
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      terminate('SIGTERM');
      grace = setTimeout(() => terminate('SIGKILL'), 3000);
    }, timeoutMs);
    let exitGrace: NodeJS.Timeout | undefined;
    let exitDestroy: NodeJS.Timeout | undefined;
    child.once('exit', () => {
      exitGrace = setTimeout(() => {
        terminate('SIGKILL');
        if (!detached) {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } else {
          exitDestroy = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, 150);
          exitDestroy.unref?.();
        }
      }, EXIT_CLOSE_GRACE_MS);
    });

    child.once('close', (exitCode, signal) => {
      if (activeEntry) activeChildren.delete(activeEntry);
      resolveClosed();
      if (onStdoutLine && lineBuf.trim()) {
        try { onStdoutLine(lineBuf); } catch { /* Non-fatal trailing line. */ }
        lineBuf = '';
      }
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      if (exitGrace) clearTimeout(exitGrace);
      if (exitDestroy) clearTimeout(exitDestroy);
      // 组长退出且管道关闭后，仍可能有关闭了 stdio 的子进程。
      if (detached) terminate('SIGKILL');
      const closedAt = Date.now();
      const driverMs = Math.max(0, closedAt - start);
      const timing: DriverTiming = {
        driver_ms: driverMs,
        first_output_ms: firstStdoutAt === null ? null : Math.max(0, firstStdoutAt - start),
        last_output_ms_ago: lastStdoutAt === null ? null : Math.max(0, closedAt - lastStdoutAt),
        timeout_ms: timeoutMs,
        stdout_bytes: stdoutBytes,
        stderr_bytes: stderrBytes,
      };
      if (grace || failure || exitCode !== 0) {
        const cause = failure ?? (signal ? new Error(signal) : undefined);
        reject(new DriverError(cmd, args, cwd, exitCode, !!grace, rawStderr, rawStdout, cause, timing));
      } else {
        resolve({ rawStdout, rawStderr, exitCode, durationMs: driverMs, timing });
      }
    });
  });
}

export function sessionId(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing session ID');
  return value;
}

export async function runAgent(driver: AgentDriver, req: AgentRunRequest,
  parse: (stdout: string) => { sessionId: string; text: string; nonFatalToolErrors?: NonFatalToolError[]; usage?: TokenUsage },
  env: NodeJS.ProcessEnv = process.env): Promise<AgentRunResult> {
  const { args, spawnCwd } = driver.buildArgs(req);
  let reportedSession = false;
  const onLine = req.onActivity || req.onSessionId || req.onStdoutLine
    ? (line: string) => {
        if (req.onStdoutLine) req.onStdoutLine(line);
        if (req.onSessionId && !reportedSession) {
          const sid = extractSessionIdFromLine(driver.name, line);
          if (sid) {
            reportedSession = true;
            req.onSessionId(sid);
          }
        }
        if (req.onActivity) {
          const act = extractActivityFromLine(driver.name, line);
          if (act) req.onActivity(act);
        }
      }
    : undefined;
  const output = await spawnCli(driver.name, args, spawnCwd, req.timeoutMs, env, true, onLine, req.onProgress);
  try {
    const parsed = parse(output.rawStdout);
    if (req.resumeSessionId && parsed.sessionId !== req.resumeSessionId) {
      throw new Error(`Resume session mismatch: expected ${req.resumeSessionId}, got ${parsed.sessionId}`);
    }
    return { ...output, driver: driver.name, ...parsed, timing: output.timing };
  } catch (error) {
    throw new DriverError(driver.name, args, spawnCwd, output.exitCode, false,
      output.rawStderr, output.rawStdout, error, output.timing);
  }
}
