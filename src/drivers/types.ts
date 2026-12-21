export type DriverName = 'agy' | 'claude' | 'codex';
export type DriverMode = 'write' | 'readonly' | 'verify';
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type EffortLevel = typeof EFFORT_LEVELS[number];

export const DRIVER_CLI_EFFORTS: Record<DriverName, readonly EffortLevel[]> = {
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

export function isEffortSupportedByDriver(driver: DriverName, effort: EffortLevel | null | undefined): boolean {
  return effort == null || DRIVER_CLI_EFFORTS[driver].includes(effort);
}

export const AGY_EMBEDDED_EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/;

export function hasAgyEmbeddedEffortConflict(
  driver: DriverName,
  model: string | null | undefined,
  effort: EffortLevel | null | undefined,
): boolean {
  if (driver !== 'agy' || effort == null) return false;
  const trimmed = model?.trim();
  return Boolean(trimmed && AGY_EMBEDDED_EFFORT_SUFFIX_RE.test(trimmed));
}

export interface McpBinding {
  serverScriptPath: string; // 绝对路径，指向 src/mcp/server.ts
  dbPath: string;           // <repoRoot>/.x-swarm/board.db
  swarmId: string;
  memberId: string;
  repoRoot: string;
  runtimeDir: string;       // <repoRoot>/.x-swarm/runtime/<member_id>
  coordinator?: boolean;    // true 时挂载 --coordinator 全套主控工具
  coordinatorRunToken?: string; // dispatchCoordinator 一次性令牌，允许当前主控回合内自收尾
}

export const BLIND_ACTIVITY_TEXT = 'Working on blind draft…';

export interface LiveActivity {
  text: string;
  kind: 'tool' | 'thinking';
  updated_at: string;
}

export interface AgentRunRequest {
  prompt: string;
  mode: DriverMode;
  targetDir: string;        // Write 为 worktreePath，Readonly 为 repoRoot
  model?: string | null;
  effort?: EffortLevel | null;
  resumeSessionId?: string | null;
  timeoutMs?: number;       // 默认 180_000 ms
  mcp: McpBinding;
  onActivity?: (activity: LiveActivity) => void;
  onProgress?: (progress: { stdoutBytes: number; lastOutputAt: number }) => void;
  onSessionId?: (sessionId: string) => void;
}

export interface DriverTiming {
  driver_ms: number;
  first_output_ms: number | null;
  last_output_ms_ago: number | null;
  timeout_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
}

export interface SpawnResult {
  rawStdout: string;
  rawStderr: string;
  exitCode: number;
  durationMs: number;
  timing?: DriverTiming;
}

export interface NonFatalToolError {
  tool?: string;
  server?: string;
  error: string;
}

export interface AgentRunResult {
  driver: DriverName;
  sessionId: string;        // claude: session_id; codex: thread_id; agy: conversation_id
  text: string;             // 最终回复纯文本
  rawStdout: string;
  rawStderr: string;
  exitCode: number;
  durationMs: number;
  timing?: DriverTiming;
  nonFatalToolErrors?: NonFatalToolError[];
  workspaceModified?: boolean;
  verifyTmpDirCleaned?: boolean;
  boardEventId?: number;
  boardRecorded?: 'auto' | 'member';
  boardTruncated?: boolean;
  reportPath?: string;
}

export interface AgentDriver {
  readonly name: DriverName;
  buildArgs(req: AgentRunRequest): { args: string[]; spawnCwd: string };
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}

export const X_SWARM_TOOLS = [
  'board_read', 'board_post', 'blind_submit', 'blind_reveal', 'cast_verdict', 'get_worktree_diff', 'switch_member',
] as const;

export const X_SWARM_COORDINATOR_TOOLS = [
  'swarm_init', 'swarm_status', 'add_member', 'remove_member',
  'swarm_dispatch', 'swarm_wait', 'swarm_blind_round', 'swarm_resume_feedback', 'swarm_wake_mentions', 'swarm_finish',
] as const;

export function mcpEnv(binding: McpBinding) {
  return {
    X_SWARM_DB_PATH: binding.dbPath,
    X_SWARM_SWARM_ID: binding.swarmId,
    X_SWARM_MEMBER_ID: binding.memberId,
    X_SWARM_REPO_ROOT: binding.repoRoot,
  };
}

export class DriverError extends Error {
  driver: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  stderr: string;
  stdoutSnippet: string;
  timing?: DriverTiming;

  constructor(driver: string, args: string[], cwd: string, exitCode: number | null,
              timedOut: boolean, stderr: string, stdout: string, cause?: unknown, timing?: DriverTiming) {
    const boundary = args.indexOf('--');
    const safeArgs = args.map((arg, i) => {
      if (driver === 'agy' ? i === 1 : boundary >= 0 && i > boundary && i === args.length - 1) return '<redacted>';
      if (driver === 'codex' && args[i - 1] === '-c' && arg.startsWith('mcp_servers.')) {
        return `${arg.split('=', 1)[0]}=<redacted>`;
      }
      return arg;
    });
    const detail = cause instanceof Error ? ` ${cause.message}` : '';
    const message = `[x-swarm:${driver}] exit=${timedOut ? 'TIMEOUT' : exitCode} cwd=${cwd} `
      + `args=${JSON.stringify(safeArgs)} stderr=${stderr.slice(-500)}${detail}`;
    super(message.replace(/[\r\n]+/g, ' '), { cause });
    this.name = 'DriverError';
    this.driver = driver;
    this.args = args;
    this.cwd = cwd;
    this.exitCode = exitCode;
    this.timedOut = timedOut;
    this.stderr = stderr;
    this.stdoutSnippet = stdout.slice(0, 1024);
    if (timing !== undefined) this.timing = timing;
  }
}
