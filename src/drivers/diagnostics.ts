import { BoardError } from '../db/board.ts';
import { DriverError, summarizeHeadTail, type DriverName } from './types.ts';

export type ErrorCategory =
  | 'upstream_generation'
  | 'timeout'
  | 'auth'
  | 'rate_limit'
  | 'model_unavailable'
  | 'cli_missing'
  | 'network'
  | 'sandbox'
  | 'protocol_parse'
  | 'session_mismatch'
  | 'board_constraint'
  | 'process_exit'
  | 'unknown';

export type ErrorSource =
  | 'upstream_model'
  | 'driver_cli'
  | 'sandbox'
  | 'local_env'
  | 'timeout'
  | 'x_swarm';

export type ErrorDiagnosis = {
  category: ErrorCategory;
  source: ErrorSource;
  source_label: string;
  summary: string;
  suggestion: string;
  retryable: boolean;
  driver: string | null;
  raw_excerpt: string;
};

export type DiagnoseOptions = {
  driver?: string | null;
  memberId?: string | null;
  timeoutMs?: number | null;
  code?: string | null;
  redactStdout?: boolean;
};

const KNOWN_BOARD_CODES = new Set([
  'INVALID_ARGUMENT',
  'UNKNOWN_SWARM',
  'SWARM_HALTED',
  'SWARM_NOT_ACTIVE',
  'UNKNOWN_MEMBER',
  'MEMBER_BUSY',
  'FORBIDDEN_ROLE',
  'BLIND_PENDING',
  'NO_SESSION',
  'NO_WORKTREE',
  'HAS_WORKTREE',
  'EFFORT_UNSUPPORTED',
  'EFFORT_LOCKED',
  'PROFILE_CONFLICT',
  'UNKNOWN_PROFILE',
  'PROFILE_DISABLED',
  'MEMBER_ID_REUSED',
  'DATABASE_BUSY',
  'FORBIDDEN_REPO',
  'VERDICT_CONFLICT',
  'AUDIT_NOT_APPROVED',
]);

const DRIVER_LABELS: Record<string, string> = {
  agy: 'AGY (Antigravity)',
  claude: 'Claude Code',
  codex: 'Codex',
};

const LOGIN_HINTS: Record<string, string> = {
  agy: '检查 Antigravity 登录态 / 账号配额（或运行 `agy` 登录校验）',
  claude: '运行 `claude` 重新登录或检查 Anthropic API Key / 环境变量配置',
  codex: '运行 `codex login` 重新登录或检查 OpenAI API Key / 环境变量配置',
};

const UPSTREAM_GENERATION_RE =
  /response attempt was discarded|output retries exhausted|generation error|agent executor error|overloaded_error|server_error|internal server error|bad gateway|service unavailable|(?:http|status|error|gateway)[^\n]{0,20}\b(?:500|502|503|504)\b|upstream[^\n]{0,30}(?:error|failure|reset)|empty response from model/i;
const CLI_MISSING_RE = /\bENOENT\b|spawn\s+\S+\s+ENOENT|command not found/i;
const RATE_LIMIT_RE =
  /rate[ _-]?limit|too many requests|quota exceeded|insufficient_quota|usage limit|resource_exhausted|(?:http|status|error|code)[^\n]{0,20}\b429\b|\b429\s+too many/i;
const AUTH_RE =
  /unauthorized|unauthenticated|not logged in|please log ?in|login required|invalid[_ ]api[_ ]key|authentication failed|auth(?:entication)? (?:error|expired|required)|token expired|permission_denied|(?:http|status|code)[^\n]{0,16}\b401\b/i;
const MODEL_UNAVAILABLE_RE =
  /(?:unknown|invalid|unrecognized|unsupported|unavailable)[ _-]?(?:model|effort)(?:\b|_)|invalid\s+(?:--model|--effort)\b|model(?:_id)?\b[^\n]{0,80}\b(?:not found|not recognized|not supported|not available|invalid|unsupported|unavailable|does not exist)|(?:not recognized as a known model|issue with the selected model|no access to model|model_not_found)|invalid value[^\n]{0,40}(?:--model|--effort)|(?:model_)?reasoning[._ ]effort[^\n]{0,60}(?:invalid|unsupported|unknown variant)/i;
const NETWORK_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|fetch failed|network error|socket hang up|unable to connect|connection refused|connection reset/i;
const SANDBOX_RE =
  /sandbox-exec|seatbelt|landlock|operation not permitted|\bEPERM\b|\bEACCES\b|permission denied|read-only file system/i;
const SESSION_MISMATCH_RE = /Resume session mismatch/i;
const PROTOCOL_PARSE_RE =
  /Missing (?:agy|Claude) stream-json result event|Empty Claude output|Missing session ID|Unexpected (?:token|end of JSON)|JSON\.parse|Codex mcp_tool_call failed without recovery/i;

function clipSingleLine(text: string, max = 360): string {
  const single = text.replace(/[\r\n\s]+/g, ' ').trim();
  if (!single) return '';
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/**
 * Strip the noisy `[x-swarm:<driver>] exit=... cwd=... args=[...] stderr=` prefix
 * when falling back to serialized DriverError messages (e.g. legacy last-run.json).
 */
export function stripDriverErrorPrefix(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith('[x-swarm:')) return text;
  const argsIdx = text.indexOf(' args=[');
  if (argsIdx < 0) return text;
  let i = argsIdx + ' args='.length;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }
  }
  const rest = text.slice(i);
  const stderrPrefix = ' stderr=';
  if (rest.startsWith(stderrPrefix)) {
    const afterStderr = rest.slice(stderrPrefix.length).trim();
    if (afterStderr) return afterStderr;
    const exitMatch = /^\[x-swarm:([^\]]+)\]\s+exit=(\S+)/.exec(text);
    return exitMatch ? `${exitMatch[1]} exit=${exitMatch[2]}` : '';
  }
  return text;
}

function driverDisplayName(driver: string | null): string {
  if (!driver) return 'Agent';
  return DRIVER_LABELS[driver] ?? driver;
}

function formatTimeoutDuration(timeoutMs?: number | null): string {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return '';
  const sec = Math.round(timeoutMs / 1000);
  return `（超时阈值 ${sec}s）`;
}

function diagnoseBoardError(code: string, message: string, opts: DiagnoseOptions): ErrorDiagnosis {
  const member = opts.memberId ? `成员 ${opts.memberId}` : '目标成员';
  let summary = `操作受限（${code}）：${clipSingleLine(message, 200)}`;
  let suggestion = '请根据提示调整参数或状态后重试。';
  if (code === 'SWARM_HALTED') {
    summary = 'Swarm 已触发熔断门禁并暂停执行';
    suggestion = '请查看消息板分歧与 Worktree 改动，确认后再新建 Swarm 或人工收尾。';
  } else if (code === 'MEMBER_BUSY') {
    summary = `${member} 正在执行中，暂不接受并发启动`;
    suggestion = '请等待当前执行完成（或用 swarm_wait 等待），不要重复发起。';
  } else if (code === 'BLIND_PENDING') {
    summary = '当前仍有盲思阶段草案未开牌';
    suggestion = '请先等待全部受邀成员提交并执行 blind_reveal 后再继续操作。';
  } else if (code === 'NO_SESSION') {
    summary = `${member} 尚无可用历史会话（session_id 为空）`;
    suggestion = '请改用全新会话（resume=false）重新派发。';
  } else if (code === 'AUDIT_NOT_APPROVED') {
    summary = '审计门禁尚未满足放行条件';
    suggestion = '请先由对应 Verifier 与 Coordinator 审核并完成 APPROVE 裁决后再推进阶段。';
  } else if (code === 'EFFORT_LOCKED' || code === 'EFFORT_UNSUPPORTED' || code === 'PROFILE_CONFLICT') {
    summary = `思考强度 / 候选配置约束拦截（${code}）`;
    suggestion = 'x-swarm 锁定了用户配置的模型与思考强度；请使用候选池 profile_id 或匹配该厂商支持的强度档位。';
  }
  return {
    category: 'board_constraint',
    source: 'x_swarm',
    source_label: 'X-Swarm 门禁 / 状态约束',
    summary,
    suggestion,
    retryable: code === 'MEMBER_BUSY' || code === 'DATABASE_BUSY',
    driver: opts.driver ?? null,
    raw_excerpt: clipSingleLine(`${code}: ${message}`),
  };
}

function resolveErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

export function diagnoseDriverError(error: unknown, opts: DiagnoseOptions = {}): ErrorDiagnosis {
  const errCode = resolveErrorCode(error);
  if (error instanceof BoardError || (errCode && KNOWN_BOARD_CODES.has(errCode))) {
    const msg = error instanceof Error ? error.message : String(error);
    return diagnoseBoardError(errCode ?? 'BOARD_ERROR', msg, opts);
  }

  let driver = opts.driver ?? null;
  let exitCode: number | null = null;
  let timedOut = opts.code === 'DRIVER_TIMEOUT';
  let causeMsg = '';
  let causeCode = '';
  let stderr = '';
  let stdout = '';
  let message = '';

  if (error instanceof DriverError) {
    driver = error.driver || driver;
    exitCode = error.exitCode;
    timedOut = timedOut || error.timedOut;
    if (error.cause instanceof Error) {
      causeMsg = error.cause.message;
      const c = (error.cause as NodeJS.ErrnoException).code;
      if (typeof c === 'string') causeCode = c;
    } else if (typeof error.cause === 'string') {
      causeMsg = error.cause;
    }
    stderr = error.stderr.trim();
    stdout = opts.redactStdout ? '' : error.stdoutSnippet.trim();
    message = error.message;
  } else if (error instanceof Error) {
    if (errCode) causeCode = errCode;
    message = error.message;
  } else {
    message = String(error ?? '');
  }

  const normalizedMessage = stripDriverErrorPrefix(message);
  const haystack = [causeMsg, stderr, stdout, normalizedMessage, message].filter(Boolean).join('\n');

  let rawParts: string[] = [];
  if (error instanceof DriverError) {
    rawParts = [causeMsg, stderr ? summarizeHeadTail(stderr, 360) : ''].filter(Boolean);
    if (rawParts.length === 0 && stdout) rawParts = [summarizeHeadTail(stdout, 360)];
    if (rawParts.length === 0 && normalizedMessage) rawParts = [normalizedMessage];
  } else if (normalizedMessage) {
    rawParts = [normalizedMessage];
  }
  const raw_excerpt = summarizeHeadTail(rawParts.join(' | '), 360);

  if (!driver && message.startsWith('[x-swarm:')) {
    const m = /^\[x-swarm:([^\]]+)\]/.exec(message);
    if (m) driver = m[1] as DriverName;
  }
  const drvLabel = driverDisplayName(driver);
  const memberHint = opts.memberId ? `成员 ${opts.memberId}` : '该成员';

  if (timedOut || /\bexit=TIMEOUT\b|\btimed out\b/i.test(haystack)) {
    const dur = formatTimeoutDuration(opts.timeoutMs);
    return {
      category: 'timeout',
      source: 'timeout',
      source_label: '执行超时（本地守护超时线）',
      summary: `${drvLabel} 执行超时已终止${dur}，可能是复杂任务思考/编码耗时超过当前上限或进程无响应`,
      suggestion: '可结合 worktree_summary 与 activity 提高 timeout_ms 重试或 resume 续跑；切勿为防超时降低思考强度。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (causeCode === 'ENOENT' || CLI_MISSING_RE.test(haystack)) {
    const binName = driver ?? 'agent';
    return {
      category: 'cli_missing',
      source: 'local_env',
      source_label: '本机环境（CLI 未安装或不在 PATH）',
      summary: `找不到可执行文件 \`${binName}\`，无法拉起 ${drvLabel} 子进程`,
      suggestion: `请确认 \`${binName}\` CLI 已正确安装且位于当前 PATH 环境变量中，必要时切换为已安装的厂商成员。`,
      retryable: false,
      driver,
      raw_excerpt,
    };
  }

  if (UPSTREAM_GENERATION_RE.test(haystack)) {
    return {
      category: 'upstream_generation',
      source: 'upstream_model',
      source_label: '上游模型 / 执行器服务（非 x-swarm 插件故障）',
      summary: `${drvLabel} 上游模型生成失败，执行器已重试耗尽（属于模型/服务端波动或输出异常，非 x-swarm 插件问题）`,
      suggestion: '建议先重试一次（必要时开新会话或精简上下文）；若持续出现，可用 switch_member 临时切换到其他厂商（如 codex / claude）或更换模型。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (RATE_LIMIT_RE.test(haystack)) {
    return {
      category: 'rate_limit',
      source: 'upstream_model',
      source_label: '上游配额 / 速率限制',
      summary: `${drvLabel} 触发上游速率限制或配额耗尽（429 / Quota）`,
      suggestion: '请稍后重试，或使用 switch_member 将该成员切换至其他有配额的模型 / 厂商继续。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (AUTH_RE.test(haystack)) {
    const loginTip = (driver && LOGIN_HINTS[driver]) || '检查对应 CLI 的登录态与 API Key 配置';
    return {
      category: 'auth',
      source: 'driver_cli',
      source_label: 'CLI 登录态 / 鉴权配置',
      summary: `${drvLabel} 鉴权或登录状态失效（401 / 未登录）`,
      suggestion: `请${loginTip}，修复后重新派发。`,
      retryable: false,
      driver,
      raw_excerpt,
    };
  }

  if (MODEL_UNAVAILABLE_RE.test(haystack)) {
    return {
      category: 'model_unavailable',
      source: 'driver_cli',
      source_label: '模型 / 思考强度配置',
      summary: `${drvLabel} 拒绝了当前指定的模型名称或思考强度档位`,
      suggestion: '请在侧边栏 Members 面板核对候选模型与该模型支持的思考强度（或留空使用 CLI 默认），更新后再试。',
      retryable: false,
      driver,
      raw_excerpt,
    };
  }

  if (NETWORK_RE.test(haystack)) {
    return {
      category: 'network',
      source: 'local_env',
      source_label: '网络连接 / 代理',
      summary: `${drvLabel} 连接上游服务失败（网络断开、DNS 解析失败或代理异常）`,
      suggestion: '请检查本机网络与 HTTP/HTTPS 代理设置是否可访问对应模型服务，确认连通后再重试。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (SANDBOX_RE.test(haystack)) {
    return {
      category: 'sandbox',
      source: 'sandbox',
      source_label: '本地沙箱 / 文件权限限制',
      summary: `${drvLabel} 运行触及系统沙箱或文件权限边界（EPERM / EACCES / Seatbelt）`,
      suggestion: '请检查目标工作区权限、只读/验证模式是否尝试写文件或绑定受限端口，必要时核对宿主沙箱策略或切换成员厂商。',
      retryable: false,
      driver,
      raw_excerpt,
    };
  }

  if (SESSION_MISMATCH_RE.test(haystack)) {
    return {
      category: 'session_mismatch',
      source: 'driver_cli',
      source_label: '会话续接不一致',
      summary: `${drvLabel} 续聊返回的 session_id 与记录不一致`,
      suggestion: '旧会话可能已被 CLI 清理或覆盖，请使用 resume=false 重新发起新会话。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (PROTOCOL_PARSE_RE.test(haystack)) {
    return {
      category: 'protocol_parse',
      source: 'driver_cli',
      source_label: 'CLI 输出协议解析',
      summary: `${drvLabel} 输出缺少预期的结构化结果事件，或工具调用失败后未能恢复`,
      suggestion: '通常是本轮 CLI 提前中断或输出了非预期文本；建议重试或改开新会话重跑，必要时更换厂商。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  if (error instanceof DriverError && exitCode !== null && exitCode !== 0) {
    return {
      category: 'process_exit',
      source: 'driver_cli',
      source_label: 'CLI 进程异常退出',
      summary: `${memberHint}（${drvLabel}）进程异常退出（exitCode=${exitCode}）`,
      suggestion: '请展开查看原始错误摘要；若是临时错误可重试，若持续报错建议切换成员厂商或先检查该 CLI 单独运行是否正常。',
      retryable: true,
      driver,
      raw_excerpt,
    };
  }

  return {
    category: 'unknown',
    source: 'x_swarm',
    source_label: '执行异常',
    summary: raw_excerpt
      ? `${memberHint}执行失败：${clipSingleLine(raw_excerpt, 180)}`
      : `${memberHint}执行失败（未捕获具体错误文本）`,
    suggestion: '请结合原始错误摘要排查或重试；如持续失败，可用 switch_member 切换其他厂商继续。',
    retryable: false,
    driver,
    raw_excerpt,
  };
}

export function formatDiagnosisHint(d: ErrorDiagnosis): string {
  return `${d.summary}（来源：${d.source_label}）。${d.suggestion}`;
}

export function formatFriendlyError(d: ErrorDiagnosis): string {
  const lines = [
    d.summary,
    `来源：${d.source_label}`,
    `建议：${d.suggestion}`,
  ];
  if (d.raw_excerpt) lines.push(`原始摘要：${d.raw_excerpt}`);
  return lines.join('\n');
}

export function isErrorDiagnosis(value: unknown): value is ErrorDiagnosis {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.category === 'string'
    && typeof v.source === 'string'
    && typeof v.source_label === 'string'
    && typeof v.summary === 'string'
    && typeof v.suggestion === 'string'
    && typeof v.retryable === 'boolean'
    && (v.driver === null || typeof v.driver === 'string')
    && typeof v.raw_excerpt === 'string';
}
