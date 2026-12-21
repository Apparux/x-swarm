import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import {
  DriverError, mcpEnv, X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS,
  type AgentDriver, type AgentRunRequest, type AgentRunResult, type NonFatalToolError,
} from './types.ts';
import { runAgent, sessionId as requireId } from './spawn.ts';
import { extractCodexUsage } from './usage.ts';
import { resolveWorktreeGitWritablePaths } from './worktree-git.ts';

export { resolveWorktreeGitWritablePaths };

export type CodexSandboxCompat = 'v2' | 'legacy';
export type CodexSandboxCompatSetting = 'auto' | CodexSandboxCompat;

export interface CodexSandboxCapability {
  compat: CodexSandboxCompat;
  enableNetworkProxyFlag: boolean;
}

export interface CodexFeatureEntry {
  name: string;
  stage: string;
  effective: boolean;
}

const FEATURE_LINE_RE = /^([a-z0-9_.-]+)\s+(.+?)\s+(true|false)\s*$/;
const UNKNOWN_NETWORK_PROXY_FLAG_RE = /Unknown feature flag:\s*network_proxy/i;
const CODEX_V2_REJECTION_RE =
  /Unknown feature flag:\s*network_proxy|unknown configuration field\s+[`'"]?(?:default_permissions|permissions\.|shell_environment_policy)|\b(?:default_permissions|permissions(?:\.xswarm|\s+profile|\s+table)|shell_environment_policy(?:\.set)?)\b.*(?:requires|unknown|unsupported|invalid|expected|unrecognized)|(?:Error loading config\.toml|failed to load (?:bootstrap )?configuration)[\s\S]*\b(?:permissions|default_permissions|network_proxy|shell_environment_policy)\b|unexpected argument\s+'--enable'/i;

const PROBE_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const LEGACY_CAPABILITY: CodexSandboxCapability = Object.freeze({
  compat: 'legacy',
  enableNetworkProxyFlag: false,
});

const codexCapCache = new Map<string, CodexSandboxCapability>();
const codexCapInFlight = new Map<string, Promise<CodexSandboxCapability>>();

const CODEX_WRITE_GIT_CONFIG_ENTRIES: readonly [string, string][] = [
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['gc.autoPackLimit', '0'],
];
const CODEX_WRITE_GIT_CONFIG_PARAMETERS = "'gc.auto=0' 'maintenance.auto=false' 'gc.autoPackLimit=0'";

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Returns an environment for Codex `write` runs that disables background git auto-GC,
 * maintenance, and auto-repacking via both `GIT_CONFIG_COUNT`/`KEY`/`VALUE` and `GIT_CONFIG_PARAMETERS`.
 */
export function buildCodexWriteGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const rawCount = env.GIT_CONFIG_COUNT?.trim() ?? '';
  const parsedCount = /^\d+$/.test(rawCount) ? Number.parseInt(rawCount, 10) : 0;
  const existingCount = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  for (let i = 0; i < CODEX_WRITE_GIT_CONFIG_ENTRIES.length; i++) {
    const [key, value] = CODEX_WRITE_GIT_CONFIG_ENTRIES[i];
    env[`GIT_CONFIG_KEY_${existingCount + i}`] = key;
    env[`GIT_CONFIG_VALUE_${existingCount + i}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(existingCount + CODEX_WRITE_GIT_CONFIG_ENTRIES.length);

  const existingParams = env.GIT_CONFIG_PARAMETERS?.trim();
  env.GIT_CONFIG_PARAMETERS = existingParams
    ? `${existingParams} ${CODEX_WRITE_GIT_CONFIG_PARAMETERS}`
    : CODEX_WRITE_GIT_CONFIG_PARAMETERS;

  return env;
}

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

function resolveCodexCompatEnv(): CodexSandboxCompatSetting {
  const raw = process.env.XSWARM_CODEX_SANDBOX_COMPAT?.trim().toLowerCase();
  if (raw === 'legacy') return 'legacy';
  if (raw === 'v2') return 'v2';
  return 'auto';
}

export function parseCodexFeaturesOutput(stdout: string): Map<string, CodexFeatureEntry> {
  const map = new Map<string, CodexFeatureEntry>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = FEATURE_LINE_RE.exec(line);
    if (!match) continue;
    map.set(match[1], {
      name: match[1],
      stage: match[2].trim().toLowerCase(),
      effective: match[3] === 'true',
    });
  }
  return map;
}

export function isCodexV2RejectionError(stderr: string): boolean {
  return CODEX_V2_REJECTION_RE.test(stderr);
}

export function clearCodexCapabilityCache(): void {
  codexCapCache.clear();
  codexCapInFlight.clear();
}

interface ProbeOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  abortedBySignal?: NodeJS.Signals;
  error?: Error;
}

function runCodexProbe(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ProbeOutcome> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let abortedBySignal: NodeJS.Signals | undefined;
    let settled = false;
    let error: Error | undefined;

    const child = spawn(bin, args, {
      shell: false,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTree = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    };

    const onSigTerm = () => abortForSignal('SIGTERM');
    const onSigInt = () => abortForSignal('SIGINT');

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('SIGTERM', onSigTerm);
      process.off('SIGINT', onSigInt);
      killTree();
      resolve({ code, stdout, stderr, timedOut, abortedBySignal, error });
    };

    const abortForSignal = (sig: NodeJS.Signals) => {
      abortedBySignal = sig;
      killTree();
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(null);
    };

    process.once('SIGTERM', onSigTerm);
    process.once('SIGINT', onSigInt);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (stdout.length < PROBE_MAX_OUTPUT_BYTES) {
        stdout += chunk.slice(0, PROBE_MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      if (stderr.length < PROBE_MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, PROBE_MAX_OUTPUT_BYTES - stderr.length);
      }
    });
    child.once('error', err => {
      error = err;
      finish(null);
    });
    child.once('close', code => {
      finish(code);
    });
  });
}

async function probeCodexBinary(bin: string, timeoutMs: number): Promise<CodexSandboxCapability> {
  let probeDir: string | null = null;
  try {
    probeDir = mkdtempSync(join(tmpdir(), 'xswarm-codex-probe-'));
    const canonicalProbeDir = canonicalPath(probeDir);

    const probeEnv: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: canonicalProbeDir };
    const v2ConfigArgs = [
      '-c', 'default_permissions="xswarm"',
      '-c', 'permissions.xswarm.extends=":workspace"',
      '-c', 'permissions.xswarm.network.enabled=true',
      '-c', 'permissions.xswarm.network.allow_local_binding=true',
      '-c', 'permissions.xswarm.network.mode="limited"',
      '-c', `permissions.xswarm.filesystem={ ${JSON.stringify(canonicalProbeDir)}="write" }`,
      '-c', 'shell_environment_policy.set.XSWARM_PROBE="1"',
    ];

    // Step 1: validate full v2 schema + --enable network_proxy in a single ~100ms call.
    const step1Args = ['features', '--enable', 'network_proxy', ...v2ConfigArgs, 'list'];
    const step1 = await runCodexProbe(bin, step1Args, probeEnv, timeoutMs);
    if (step1.abortedBySignal) {
      throw new DriverError(bin, step1Args, canonicalProbeDir, null, false, step1.stderr, step1.stdout, new Error(step1.abortedBySignal));
    }
    if (!step1.error && !step1.timedOut && step1.code === 0) {
      const np = parseCodexFeaturesOutput(step1.stdout).get('network_proxy');
      if (np?.effective) {
        return {
          compat: 'v2',
          enableNetworkProxyFlag: np.stage !== 'removed',
        };
      }
      // Fail closed: NEVER set permissions.xswarm.network.enabled=true without verified active network_proxy.
      return { ...LEGACY_CAPABILITY };
    }

    // Step 2: if a future Codex graduated and deleted the --enable network_proxy toggle, retry without --enable.
    if (!step1.error && !step1.timedOut && UNKNOWN_NETWORK_PROXY_FLAG_RE.test(step1.stderr)) {
      const step2Args = ['features', ...v2ConfigArgs, 'list'];
      const step2 = await runCodexProbe(bin, step2Args, probeEnv, timeoutMs);
      if (step2.abortedBySignal) {
        throw new DriverError(bin, step2Args, canonicalProbeDir, null, false, step2.stderr, step2.stdout, new Error(step2.abortedBySignal));
      }
      if (!step2.error && !step2.timedOut && step2.code === 0) {
        const np = parseCodexFeaturesOutput(step2.stdout).get('network_proxy');
        if (np?.effective) {
          return { compat: 'v2', enableNetworkProxyFlag: false };
        }
      }
    }

    return { ...LEGACY_CAPABILITY };
  } catch (err) {
    if (err instanceof DriverError) throw err;
    return { ...LEGACY_CAPABILITY };
  } finally {
    if (probeDir) {
      try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export async function detectCodexSandboxCapability(
  opts?: { bin?: string; bypassCache?: boolean; timeoutMs?: number },
): Promise<CodexSandboxCapability> {
  const bin = opts?.bin || 'codex';
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const cacheKey = resolveBinaryCacheKey(bin);

  if (!opts?.bypassCache) {
    const cached = codexCapCache.get(cacheKey);
    if (cached) return cached;
    const existing = codexCapInFlight.get(cacheKey);
    if (existing) return existing;
  }

  const task = probeCodexBinary(bin, timeoutMs).then(result => {
    if (codexCapCache.size > 32) codexCapCache.clear();
    codexCapCache.set(cacheKey, result);
    return result;
  }).finally(() => {
    if (codexCapInFlight.get(cacheKey) === task) {
      codexCapInFlight.delete(cacheKey);
    }
  });

  if (!opts?.bypassCache) {
    codexCapInFlight.set(cacheKey, task);
  }
  return task;
}

export function parseCodex(stdout: string, model?: string | null) {
  let sessionId: unknown;
  let last = '', final: string | undefined;
  const nonFatalToolErrors: NonFatalToolError[] = [];
  let hasUnrecoveredToolError = false;
  let lastToolError = '';
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (ev.type === 'error' || ev.type === 'turn.failed') {
      throw new Error(`Codex ${ev.type}: ${JSON.stringify(ev.error ?? ev.item?.error ?? ev.message ?? ev)}`);
    }
    if ((ev.type === 'item.completed' || ev.type === undefined) &&
        ev.item?.type === 'mcp_tool_call' && ev.item.status === 'failed') {
      const raw = ev.item.error;
      const rawMsg = typeof raw === 'string' ? raw
        : typeof raw?.message === 'string' ? raw.message
        : raw != null ? JSON.stringify(raw) : '';
      const error = (rawMsg.trim() ? rawMsg : 'mcp_tool_call failed').slice(0, 500);
      lastToolError = error;
      hasUnrecoveredToolError = true;
      final = undefined;
      if (nonFatalToolErrors.length >= 20) continue;
      const failure: NonFatalToolError = { error };
      const tool = typeof ev.item.tool === 'string' ? ev.item.tool : ev.item.name;
      if (typeof tool === 'string') failure.tool = tool;
      if (typeof ev.item.server === 'string') failure.server = ev.item.server;
      nonFatalToolErrors.push(failure);
      continue;
    }
    if (ev.type === 'thread.started' && sessionId === undefined) sessionId = ev.thread_id ?? null;
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
      last = typeof ev.item.text === 'string' ? ev.item.text : '';
      if (ev.item.phase === 'final_answer') final = last;
      if (last.trim()) hasUnrecoveredToolError = false;
    }
  }
  const resolvedSessionId = requireId(sessionId);
  const text = final ?? last;
  if (nonFatalToolErrors.length > 0 && (!text.trim() || hasUnrecoveredToolError)) {
    throw new Error(`Codex mcp_tool_call failed without recovery: ${lastToolError || 'mcp_tool_call failed'}`);
  }
  const usage = extractCodexUsage(stdout, model);
  return {
    sessionId: resolvedSessionId,
    text,
    ...(nonFatalToolErrors.length > 0 ? { nonFatalToolErrors } : {}),
    ...(usage ? { usage } : {}),
  };
}

export function buildCodexArgs(
  req: AgentRunRequest & {
    sandboxCompat?: CodexSandboxCompat;
    enableNetworkProxy?: boolean;
    verifyTmpDir?: string;
  },
): { args: string[]; spawnCwd: string } {
  const { prompt, mode, targetDir, model, effort, resumeSessionId, mcp } = req;
  const compat: CodexSandboxCompat = req.sandboxCompat
    ?? (resolveCodexCompatEnv() === 'legacy' ? 'legacy' : 'v2');
  const enableNetworkProxy = req.enableNetworkProxy ?? true;
  const gitWritablePaths = mode === 'write' ? resolveWorktreeGitWritablePaths(targetDir) : [];

  let canonicalVerifyTmpDir: string | undefined;
  if (mode === 'verify' && req.verifyTmpDir) {
    const canonicalTarget = canonicalPath(targetDir);
    const canonicalTmp = canonicalPath(req.verifyTmpDir);
    const withSep = (p: string) => (p.endsWith(sep) ? p : p + sep);
    // Fail closed so a dedicated verify temp dir can never grant write access to the worktree.
    if (
      canonicalTmp === canonicalTarget ||
      canonicalTmp.startsWith(withSep(canonicalTarget)) ||
      canonicalTarget.startsWith(withSep(canonicalTmp))
    ) {
      throw new Error(`Invalid verifyTmpDir (${canonicalTmp}): must not overlap targetDir (${canonicalTarget})`);
    }
    canonicalVerifyTmpDir = canonicalTmp;
  }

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
      if (enableNetworkProxy) {
        args.push('--enable', 'network_proxy');
      }
      args.push(
        '-c', 'default_permissions="xswarm"',
        '-c', `permissions.xswarm.extends="${baseProfile}"`,
        '-c', 'permissions.xswarm.network.enabled=true',
        '-c', 'permissions.xswarm.network.allow_local_binding=true',
        '-c', 'permissions.xswarm.network.mode="limited"',
      );
      if (mode === 'write' && gitWritablePaths.length > 0) {
        const fsTable = gitWritablePaths.map(p => `${JSON.stringify(p)}="write"`).join(', ');
        args.push('-c', `permissions.xswarm.filesystem={ ${fsTable} }`);
        const gitEnvEntries: [string, string][] = [
          ['GIT_CONFIG_COUNT', String(CODEX_WRITE_GIT_CONFIG_ENTRIES.length)],
          ...CODEX_WRITE_GIT_CONFIG_ENTRIES.flatMap(([key, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, key] as [string, string],
            [`GIT_CONFIG_VALUE_${i}`, value] as [string, string],
          ]),
          ['GIT_CONFIG_PARAMETERS', CODEX_WRITE_GIT_CONFIG_PARAMETERS],
        ];
        for (const [k, v] of gitEnvEntries) {
          args.push('-c', `shell_environment_policy.set.${k}=${JSON.stringify(v)}`);
        }
      } else if (mode === 'verify' && canonicalVerifyTmpDir) {
        args.push(
          '-c', `permissions.xswarm.filesystem={ ${JSON.stringify(canonicalVerifyTmpDir)}="write" }`,
          '-c', `shell_environment_policy.set.TMPDIR=${JSON.stringify(canonicalVerifyTmpDir)}`,
          '-c', `shell_environment_policy.set.TEMP=${JSON.stringify(canonicalVerifyTmpDir)}`,
          '-c', `shell_environment_policy.set.TMP=${JSON.stringify(canonicalVerifyTmpDir)}`,
        );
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
    let finalResult: AgentRunResult | undefined;
    let verifyTmpDir: string | undefined;
    if (req.mode === 'verify') {
      verifyTmpDir = canonicalPath(mkdtempSync(join(tmpdir(), 'xswarm-verify-')));
    }

    try {
      const envMode = resolveCodexCompatEnv();
      let cap: CodexSandboxCapability;
      let allowFallback = false;

      if (envMode === 'legacy') {
        cap = { ...LEGACY_CAPABILITY };
      } else if (envMode === 'v2') {
        cap = { compat: 'v2', enableNetworkProxyFlag: true };
      } else {
        const probeTimeoutMs = req.timeoutMs !== undefined
          ? Math.min(DEFAULT_PROBE_TIMEOUT_MS, Math.max(500, Math.floor(req.timeoutMs / 3)))
          : DEFAULT_PROBE_TIMEOUT_MS;
        cap = await detectCodexSandboxCapability({ timeoutMs: probeTimeoutMs });
        allowFallback = cap.compat === 'v2';
      }

      const spawnEnv: NodeJS.ProcessEnv = req.mode === 'verify' && verifyTmpDir
        ? { ...process.env, TMPDIR: verifyTmpDir, TEMP: verifyTmpDir, TMP: verifyTmpDir }
        : req.mode === 'write'
          ? buildCodexWriteGitEnv(process.env)
          : process.env;

      const runWithCap = (selected: CodexSandboxCapability) => {
        const runner: AgentDriver = {
          ...codexDriver,
          buildArgs: (r) => buildCodexArgs({
            ...r,
            sandboxCompat: selected.compat,
            enableNetworkProxy: selected.enableNetworkProxyFlag,
            verifyTmpDir,
          }),
        };
        return runAgent(runner, req, stdout => parseCodex(stdout, req.model), spawnEnv);
      };

      try {
        finalResult = await runWithCap(cap);
      } catch (err) {
        if (
          !allowFallback ||
          !(err instanceof DriverError) ||
          err.timedOut ||
          (err.exitCode !== 1 && err.exitCode !== 2) ||
          (err.timing?.stdout_bytes ?? 0) !== 0 ||
          err.stdoutSnippet.trim() ||
          !isCodexV2RejectionError(err.stderr)
        ) throw err;
        const cacheKey = resolveBinaryCacheKey('codex');
        if (codexCapCache.size > 32) codexCapCache.clear();
        codexCapCache.set(cacheKey, { ...LEGACY_CAPABILITY });
        finalResult = await runWithCap(LEGACY_CAPABILITY);
      }
    } finally {
      if (verifyTmpDir) {
        try {
          rmSync(verifyTmpDir, { recursive: true, force: true });
          if (finalResult) finalResult.verifyTmpDirCleaned = !existsSync(verifyTmpDir);
        } catch {
          if (finalResult) finalResult.verifyTmpDirCleaned = false;
        }
      }
    }
    return finalResult!;
  },
};
