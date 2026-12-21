import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  appendEvent, BoardError, createSwarm, extractMentions, getMember, getSwarm, immediate, listMemberIds, now, recordRunUsage, requireActive,
  type Member, type SwarmConfig,
} from '../db/board.ts';
import {
  BLIND_ACTIVITY_TEXT, DRIVER_CLI_EFFORTS, DriverError, hasAgyEmbeddedEffortConflict, isEffortSupportedByDriver,
  type AgentRunResult, type DriverMode, type DriverName, type DriverTiming, type EffortLevel, type LiveActivity,
} from '../drivers/types.ts';
import { clearMemberActivity, writeLastRunRecord, writeMemberActivity, type EffortSource } from '../drivers/activity.ts';
import { discoverLocalCatalogSync, resolveEffectiveEffort } from '../drivers/catalog.ts';
import { diagnoseDriverError, formatDiagnosisHint, type ErrorDiagnosis } from '../drivers/diagnostics.ts';
import { getDriver } from '../drivers/index.ts';
import { resolveDefaultTimeoutMs, spawnCli } from '../drivers/spawn.ts';
import { createTranscriptWriter } from '../drivers/transcript.ts';
import { readRoleDefaults, recordRecentWorkspace, resolveCoordinatorAgent, resolveMemberAgent } from './defaults.ts';
import { loadPreset, memberIdPattern } from './preset.ts';
import { cleanupWorktree, createWorktree, resolveMemberTargetDir, snapshotWorktreeState } from './worktree.ts';

export { SwarmHaltedError } from '../db/board.ts';

export type DynamicMemberSpec = {
  member_id: string; role: 'worker' | 'verifier'; profile_id?: string | null; driver?: DriverName;
  model?: string | null; effort?: EffortLevel | null; mode?: DriverMode;
};
export type DynamicInitOptions = {
  dynamic?: boolean;
  coordinator_profile_id?: string | null;
  members?: DynamicMemberSpec[];
  defaultsPath?: string;
  allowMultipleActive?: boolean;
  config?: SwarmConfig | null;
};

export async function initSwarm(db: DatabaseSync, repoRoot: string, goal: string,
                                presetOrOptions?: string | URL | DynamicInitOptions,
                                swarmConfig?: SwarmConfig | null) {
  let presetName: string;
  let allowMultipleActive = false;
  let resolvedConfig: SwarmConfig | null = swarmConfig ?? null;
  let initialMembers: Array<{
    member_id: string; role: 'coordinator' | 'worker' | 'verifier';
    driver: DriverName; model: string | null; effort: EffortLevel | null; mode: DriverMode;
  }>;
  if (presetOrOptions && typeof presetOrOptions === 'object' && !(presetOrOptions instanceof URL)) {
    allowMultipleActive = Boolean(presetOrOptions.allowMultipleActive);
    if (swarmConfig === undefined && presetOrOptions.config !== undefined) {
      resolvedConfig = presetOrOptions.config ?? null;
    }
    const { defaults } = readRoleDefaults(presetOrOptions.defaultsPath);
    presetName = 'dynamic';
    const coord = resolveCoordinatorAgent(defaults, { profile_id: presetOrOptions.coordinator_profile_id });
    initialMembers = [{ member_id: 'coordinator', role: 'coordinator', ...coord, mode: 'readonly' }];
    const seen = new Set(['coordinator']);
    let workerIndex = 0;
    let verifierIndex = 0;
    for (const m of presetOrOptions.members ?? []) {
      if (!memberIdPattern.test(m.member_id) || seen.has(m.member_id)) {
        throw new BoardError('INVALID_ARGUMENT', `Invalid or duplicate member_id: ${m.member_id}`);
      }
      seen.add(m.member_id);
      const idx = m.role === 'worker' ? workerIndex++ : verifierIndex++;
      const agent = resolveMemberAgent(defaults, m, idx);
      const mode: DriverMode = m.role === 'verifier'
        ? (m.mode === 'verify' ? 'verify' : 'readonly')
        : (m.mode ?? 'write');
      initialMembers.push({ member_id: m.member_id, role: m.role, ...agent, mode });
    }
  } else {
    const preset = loadPreset(presetOrOptions);
    presetName = preset.name;
    initialMembers = preset.members.map(m => ({
      member_id: m.member_id, role: m.role, driver: m.driver,
      model: m.model?.trim() || null, effort: m.effort ?? null, mode: m.mode,
    }));
  }
  const root = realpathSync(repoRoot);
  const { rawStdout } = await spawnCli('git', ['-C', root, 'rev-parse', 'HEAD'], root);
  const swarmId = randomUUID();
  immediate(db, () => {
    if (!allowMultipleActive) {
      const existing = db.prepare(`SELECT id FROM swarms WHERE status = 'ACTIVE' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
      if (existing) throw new BoardError('SWARM_ALREADY_ACTIVE', '请先续办或完结现有 Swarm', { swarm_id: existing.id });
    }
    createSwarm(db, {
      id: swarmId,
      goal,
      preset_name: presetName,
      repo_root: root,
      base_commit: rawStdout.trim(),
      config: resolvedConfig,
    });
    const add = db.prepare(`INSERT INTO members (swarm_id, member_id, role, driver, model, effort, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const m of initialMembers) {
      add.run(swarmId, m.member_id, m.role, m.driver, m.model, m.effort, m.mode);
    }
  });
  recordRecentWorkspace(root);
  return swarmId;
}

export type DispatchTelemetry = {
  driver: DriverName;
  model: string | null;
  effort: EffortLevel | null;
  effective_effort: EffortLevel | null;
  effort_source: EffortSource;
  setup_ms: number | null;
  stdout_bytes: number;
  last_output_at: number | null;
  last_activity: LiveActivity | null;
  driver_timing: DriverTiming | null;
};

export function validateDispatchEffort(driver: DriverName, model: string | null, effort: EffortLevel | null) {
  if (!isEffortSupportedByDriver(driver, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `${driver} does not support effort "${effort}" (supported: ${DRIVER_CLI_EFFORTS[driver].join(', ')})`,
    );
  }
  if (hasAgyEmbeddedEffortConflict(driver, model, effort)) {
    throw new BoardError(
      'INVALID_ARGUMENT',
      `agy model "${model}" already embeds a reasoning effort tier; omit effort or set effort to null`,
    );
  }
}

export function buildVerifierContractPreamble(mode: DriverMode, round = 1): string | null {
  if (mode === 'readonly') {
    const normalizedRound = Number.isFinite(round) && round >= 1 ? Math.trunc(round) : 1;
    const lines = [
      '[x-swarm verifier contract · V1 readonly]',
      '- Scope: falsify production code/plan defects, contract/API violations, and security/concurrency/data-loss bugs with exact file, line, and reproduction evidence.',
      '- Scope discipline: start from the scoped plan or get_worktree_diff (use stat_only/changed_files/paths on large diffs) and inspect only changed files and their direct callers/tests; avoid reading vendored/minified/generated or unrelated directories (e.g., vendor/, node_modules/, dist/) unless directly affected.',
      '- Severity redline: tag every finding as `Critical/Blocking` or `Suggestion/Minor`. A `Critical/Blocking` finding MUST be a reproducible production failure, contract/API violation, data corruption, or real external/untrusted-surface privilege escalation. NEVER tag browser/OS/language standard spec behavior (e.g., HTML5 `<textarea>` CRLF→LF normalization), non-native bypasses outside normal user paths, or stacked local trusted-ops misconfigurations as `Critical/Blocking` (tag `Suggestion/Minor`).',
      '- R2+ convergence rule: in re-audit round R2+, ONLY unclosed prior ACCEPT_FIX items or newly introduced regressions may be tagged `Critical/Blocking`; tag newly discovered edge hardening `Suggestion/Minor`.',
      '- Constraints: read-only inspection only — do NOT run shell commands, modify files, or call `cast_verdict` (coordinator casts verdicts).',
    ];
    if (normalizedRound >= 2) {
      lines.push(
        `- [R${normalizedRound} convergence guard]: This is re-audit round R${normalizedRound}. ONLY unclosed prior ACCEPT_FIX items or regressions newly introduced by this fix may be tagged \`Critical/Blocking\`; do NOT peel the onion by inventing lower-probability theoretical variants of already-closed issues (tag any new edge hardening \`Suggestion/Minor\`).`,
      );
    }
    return lines.join('\n');
  }
  if (mode === 'verify') {
    return [
      '[x-swarm verifier contract · V2 verify]',
      '- Scope: run real test/build/typecheck commands in the target worktree and confirm zero workspace pollution (`git status` stays clean).',
      '- Severity: tag failing tests or reproducible production defects `Critical/Blocking`; if production code has 0 confirmed defects and tests pass, tag pure test-hardening/fixture-polish suggestions `Suggestion/Minor` and do NOT block approval.',
      '- Constraints: do NOT modify workspace files or call `cast_verdict` (coordinator casts verdicts).',
    ].join('\n');
  }
  return null;
}

type Options = {
  timeoutMs?: number;
  // A multi-turn caller owns the worktrees until cleanupSwarmWorktrees in its finally block.
  keepWorktree?: boolean;
};

export type MultiDispatchOptions = Options;

export type DispatchOptions = Options & {
  explicitTimeoutMs?: number;
  readonly?: boolean;
  blind?: boolean;
  resume?: boolean;
  targetMemberId?: string;
  wakeMentions?: boolean;
  maxMentionHops?: number;
  _mentionHop?: number;
  runId?: string;
  startedAt?: number;
  onReserved?: () => void;
  onTelemetry?: (telemetry: DispatchTelemetry) => void;
  recordOnBoard?: boolean;
  stage?: string;
  round?: number;
};

const MAX_BOARD_CONTENT_BYTES = 65_536;

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString('utf8', 0, end);
}

function recordDispatchReplyOnBoard(
  db: DatabaseSync,
  repoRoot: string,
  swarmId: string,
  memberId: string,
  lastEventId: number,
  result: AgentRunResult,
  opts: {
    runId: string;
    stage: string;
    round: number;
    targetMemberId?: string;
    model?: string | null;
    effectiveEffort?: EffortLevel | null;
    effortSource?: EffortSource;
  },
) {
  try {
    const existing = db.prepare(`SELECT id FROM board_events
      WHERE swarm_id = ? AND id > ? AND sender_id = ? AND event_type = 'message'
        AND COALESCE(json_extract(payload_json, '$.metadata.action'), '') NOT IN ('verify_workspace_modified', 'driver_error')
      ORDER BY id DESC LIMIT 1`).get(swarmId, lastEventId, memberId);
    if (existing) {
      result.boardEventId = Number(existing.id);
      result.boardRecorded = 'member';
      return;
    }
    const text = result.text ?? '';
    if (!text.trim()) return;

    const fullBytes = Buffer.byteLength(text, 'utf8');
    let content = text;
    let truncated = false;
    let relReportPath: string | undefined;
    if (fullBytes > MAX_BOARD_CONTENT_BYTES) {
      truncated = true;
      const safeRunId = opts.runId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const reportsDir = join(repoRoot, '.x-swarm', 'runtime', memberId, 'reports');
      const fullPath = join(reportsDir, `${safeRunId}.md`);
      try {
        mkdirSync(reportsDir, { recursive: true });
        writeFileSync(fullPath, text, { mode: 0o600 });
        relReportPath = `.x-swarm/runtime/${memberId}/reports/${safeRunId}.md`;
      } catch {
        relReportPath = undefined;
      }
      const suffix = relReportPath
        ? `\n\n…[回复共 ${fullBytes} 字节，超过 64 KiB 已截断；完整原文已落盘：${relReportPath}]`
        : `\n\n…[回复共 ${fullBytes} 字节，超过 64 KiB 已截断]`;
      const budget = Math.max(256, MAX_BOARD_CONTENT_BYTES - Buffer.byteLength(suffix, 'utf8'));
      content = truncateUtf8Bytes(text, budget) + suffix;
    }

    const metadata: Record<string, unknown> = {
      action: 'dispatch_reply',
      auto_recorded: true,
      run_id: opts.runId,
      driver: result.driver,
    };
    if (opts.model !== undefined) metadata.model = opts.model;
    if (opts.effectiveEffort !== undefined) metadata.effective_effort = opts.effectiveEffort;
    if (opts.effortSource !== undefined) metadata.effort_source = opts.effortSource;
    if (typeof result.workspaceModified === 'boolean') metadata.workspace_modified = result.workspaceModified;
    if (typeof result.verifyTmpDirCleaned === 'boolean') metadata.verify_tmpdir_cleaned = result.verifyTmpDirCleaned;
    if (opts.targetMemberId) metadata.target_member_id = opts.targetMemberId;
    if (truncated) {
      metadata.truncated = true;
      metadata.full_bytes = fullBytes;
      if (relReportPath) metadata.report_path = relReportPath;
    }

    const ev = immediate(db, () => {
      if (getSwarm(db, swarmId).status !== 'ACTIVE') return null;
      return appendEvent({ db, swarmId, callerId: memberId }, 'message', { content, metadata }, {
        stage: opts.stage,
        round: opts.round,
        target_id: 'coordinator',
      });
    });
    if (ev) {
      result.boardEventId = Number(ev.event_id);
      result.boardRecorded = 'auto';
      if (truncated) result.boardTruncated = true;
      if (relReportPath) result.reportPath = relReportPath;
    }
  } catch { /* Non-fatal board auto-record failure must not discard agent output. */ }
}

function requireSession(session: string | null, id: string) {
  if (!session?.trim()) throw new BoardError('NO_SESSION', `No session to resume for ${id}`);
  return session;
}

function hasValidPreAuditApproval(db: DatabaseSync, swarmId: string) {
  const row = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
    FROM audit_verdicts WHERE swarm_id = ? AND stage = 'PRE_AUDIT'
      AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
    ORDER BY id DESC LIMIT 1`).get(swarmId);
  return Number(row?.approval_id ?? 0) > 0;
}

function createActivityWriter(runtimeDir: string, swarmId: string, blind = false) {
  let lastWrite = 0;
  let lastText = '';
  clearMemberActivity(runtimeDir);
  if (blind) {
    lastWrite = Date.now();
    lastText = BLIND_ACTIVITY_TEXT;
    writeMemberActivity(runtimeDir, swarmId, {
      text: lastText,
      kind: 'thinking',
      updated_at: new Date().toISOString(),
    });
  }
  return (activity: LiveActivity) => {
    const safe: LiveActivity = blind
      ? { text: BLIND_ACTIVITY_TEXT, kind: 'thinking', updated_at: activity.updated_at }
      : activity;
    const t = Date.now();
    if (safe.text === lastText && t - lastWrite < 1500) return;
    if (safe.kind === 'thinking' && t - lastWrite < 250) return;
    lastWrite = t;
    lastText = safe.text;
    writeMemberActivity(runtimeDir, swarmId, safe);
  };
}

function recordFailureEventOnBoard(params: {
  db: DatabaseSync;
  swarmId: string;
  memberId: string;
  driver: DriverName;
  model?: string | null;
  runId: string;
  stage: string;
  round: number;
  code: string;
  error: unknown;
  diagnosis: ErrorDiagnosis;
}) {
  const { db, swarmId, memberId, driver, model, runId, stage, round, code, error, diagnosis } = params;
  try {
    if (!db.isOpen) return;
    immediate(db, () => {
      if (getSwarm(db, swarmId).status !== 'ACTIVE') return;
      const existing = db.prepare(`SELECT id FROM board_events
        WHERE swarm_id = ? AND event_type = 'message'
          AND json_extract(payload_json, '$.metadata.action') = 'driver_error'
          AND json_extract(payload_json, '$.metadata.run_id') = ?
        LIMIT 1`).get(swarmId, runId);
      if (existing) return;
      const modelTag = model ? ` / ${model}` : '';
      const content = `[${code}] @${memberId}（${driver}${modelTag}）：${formatDiagnosisHint(diagnosis)}`;
      const metadata = {
        action: 'driver_error',
        code,
        run_id: runId,
        member_id: memberId,
        driver,
        model: model ?? null,
        exitCode: error instanceof DriverError ? error.exitCode : null,
        timed_out: error instanceof DriverError ? error.timedOut : false,
        diagnosis,
      };
      appendEvent({ db, swarmId, callerId: 'system' }, 'message', { content, metadata }, {
        stage,
        round,
        target_id: memberId,
      });
    });
  } catch { /* Non-fatal board error logging must never mask original failure. */ }
}

function persistFailureDiagnostics(params: {
  runtimeDir: string;
  db?: DatabaseSync;
  swarmId: string;
  memberId: string;
  driver: DriverName;
  model?: string | null;
  runId: string;
  startedAt: number;
  timeoutMs: number;
  stage?: string;
  round?: number;
  error: unknown;
  redactStdout?: boolean;
  recordErrorOnBoard?: boolean;
}) {
  const {
    runtimeDir, db, swarmId, memberId, driver, model, runId, startedAt, timeoutMs,
    stage = 'default', round = 1, error, redactStdout = false, recordErrorOnBoard = true,
  } = params;
  const code = error instanceof DriverError
    ? (error.timedOut ? 'DRIVER_TIMEOUT' : 'DRIVER_ERROR')
    : error instanceof BoardError ? error.code : 'TOOL_ERROR';
  const diagnosis = diagnoseDriverError(error, {
    driver,
    memberId,
    timeoutMs: timeoutMs > 0 ? timeoutMs : null,
    code,
    redactStdout,
  });
  try {
    writeLastRunRecord(runtimeDir, {
      swarm_id: swarmId,
      member_id: memberId,
      run_id: runId,
      started_at: startedAt,
      finished_at: Date.now(),
      timeout_ms: timeoutMs,
      ok: false,
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
        details: {
          driver,
          exitCode: error instanceof DriverError ? error.exitCode : null,
          timed_out: error instanceof DriverError ? error.timedOut : false,
          diagnosis,
          hint: formatDiagnosisHint(diagnosis),
        },
      },
    });
  } catch { /* Never mask original failure when persisting diagnostics. */ }
  if (db && recordErrorOnBoard) {
    recordFailureEventOnBoard({
      db,
      swarmId,
      memberId,
      driver,
      model,
      runId,
      stage,
      round,
      code,
      error,
      diagnosis,
    });
  }
}

function runPidPath(repoRoot: string, memberId: string) {
  return join(repoRoot, '.x-swarm', 'runtime', memberId, 'run.pid');
}

function writeRunPid(
  repoRoot: string,
  swarmId: string,
  memberId: string,
  meta?: {
    runId?: string;
    startedAt?: number;
    timeoutMs?: number;
    driver?: DriverName;
    model?: string | null;
    effort?: EffortLevel | null;
    effectiveEffort?: EffortLevel | null;
    effortSource?: EffortSource;
  },
) {
  try {
    const dir = join(repoRoot, '.x-swarm', 'runtime', memberId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(runPidPath(repoRoot, memberId), JSON.stringify({
      pid: process.pid,
      swarm_id: swarmId,
      run_id: meta?.runId ?? null,
      started_at: meta?.startedAt ?? Date.now(),
      timeout_ms: meta?.timeoutMs ?? null,
      ...(meta?.driver !== undefined ? { driver: meta.driver } : {}),
      ...(meta?.model !== undefined ? { model: meta.model } : {}),
      ...(meta?.effort !== undefined ? { effort: meta.effort } : {}),
      ...(meta?.effectiveEffort !== undefined ? { effective_effort: meta.effectiveEffort } : {}),
      ...(meta?.effortSource !== undefined ? { effort_source: meta.effortSource } : {}),
    }), { mode: 0o600 });
  } catch { /* Best-effort liveness marker. */ }
}

function clearRunPid(repoRoot: string, swarmId: string, memberId: string) {
  const file = runPidPath(repoRoot, memberId);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1) return;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.pid === process.pid && parsed?.swarm_id === swarmId) rmSync(file, { force: true });
  } catch { /* Ignore cleanup failure. */ }
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function assertMemberIdle(db: DatabaseSync, repoRoot: string, memberId: string) {
  // Only ACTIVE swarms can hold a live working slot; ignore stale rows from HALTED/COMPLETED/FAILED swarms.
  const rows = db.prepare(`SELECT m.swarm_id FROM members m
    JOIN swarms s ON s.id = m.swarm_id
    WHERE m.member_id = ? AND m.status = 'working' AND s.status = 'ACTIVE'`).all(memberId);
  if (!rows.length) return;
  const file = runPidPath(repoRoot, memberId);
  let deadSwarmId: string | null = null;
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.nlink === 1) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
          && parsed.pid !== process.pid && typeof parsed?.swarm_id === 'string' && !isProcessAlive(parsed.pid)) {
        deadSwarmId = parsed.swarm_id;
      }
    }
  } catch { /* Treat unreadable pid file conservatively as busy. */ }
  let stillBusy = false;
  for (const row of rows) {
    const sid = String(row.swarm_id);
    if (deadSwarmId && sid === deadSwarmId) {
      db.prepare(`UPDATE members SET status = 'error', updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ? AND status = 'working'`).run(sid, memberId);
      try { rmSync(file, { force: true }); } catch { /* ignore */ }
    } else {
      stillBusy = true;
    }
  }
  if (stillBusy) throw new BoardError('MEMBER_BUSY', `${memberId} is working`);
}

function writeCoordinatorRunToken(runtimeDir: string, swarmId: string, token: string) {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'coordinator-run.json'),
    JSON.stringify({ swarm_id: swarmId, token, pid: process.pid }), { mode: 0o600 });
}

function clearCoordinatorRunToken(runtimeDir: string, token: string) {
  const file = join(runtimeDir, 'coordinator-run.json');
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1) return;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.token === token) rmSync(file, { force: true });
  } catch { /* Ignore cleanup failure. */ }
}

export async function dispatchMember(db: DatabaseSync, swarmId: string, memberId: string, prompt: string,
                                     opts: DispatchOptions = {}): Promise<AgentRunResult> {
  const ids = [swarmId, memberId] as const;
  const { swarm, member, resumeSessionId, targetWorktreePath, lastEventId } = immediate(db, () => {
    const swarm = requireActive(db, swarmId);
    const member = getMember(db, ...ids);
    validateDispatchEffort(member.driver, member.model, member.effort);
    // runtime/<member_id> is shared by swarms in one repo. Never overwrite a live MCP binding.
    assertMemberIdle(db, swarm.repo_root, memberId);
    const resumeSessionId = opts.resume ? requireSession(member.session_id, memberId) : undefined;
    let targetWorktreePath: string | null = null;
    if (opts.targetMemberId) {
      const target = getMember(db, swarmId, opts.targetMemberId);
      if (!target.worktree_path) throw new BoardError('NO_WORKTREE', `Target member ${opts.targetMemberId} has no bound worktree`);
      targetWorktreePath = target.worktree_path;
    }
    const lastEventId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM board_events WHERE swarm_id = ?').get(swarmId)?.n ?? 0);
    db.prepare(`UPDATE members SET status = 'working', updated_at = ${now} WHERE swarm_id = ? AND member_id = ?`)
      .run(...ids);
    return { swarm, member, resumeSessionId, targetWorktreePath, lastEventId };
  });
  const repoRoot = swarm.repo_root;
  const runId = opts.runId ?? randomUUID();
  const startedAt = opts.startedAt ?? Date.now();
  const mode: DriverMode = opts.readonly ? 'readonly' : member.mode;
  const effortInfo = resolveEffectiveEffort(
    { driver: member.driver, model: member.model, effort: member.effort },
    discoverLocalCatalogSync().drivers[member.driver],
  );
  const effectiveTimeoutMs = opts.timeoutMs ?? resolveDefaultTimeoutMs({
    mode, isBlind: Boolean(opts.blind), effectiveEffort: effortInfo.effective_effort,
  });
  const telemetry: DispatchTelemetry = {
    driver: member.driver,
    model: member.model,
    effort: member.effort,
    effective_effort: effortInfo.effective_effort,
    effort_source: effortInfo.effort_source,
    setup_ms: null,
    stdout_bytes: 0,
    last_output_at: null,
    last_activity: opts.blind
      ? { text: BLIND_ACTIVITY_TEXT, kind: 'thinking', updated_at: new Date().toISOString() }
      : null,
    driver_timing: null,
  };
  const emitTelemetry = () => {
    try { opts.onTelemetry?.({ ...telemetry }); } catch { /* Non-fatal telemetry callback. */ }
  };
  let keepWorktree = Boolean(opts.keepWorktree);
  let worktreeBound = Boolean(member.worktree_path);
  let verifyBefore: string | null = null;
  let verifyDir: string | null = null;
  let observedSessionId: string | null = null;
  const runtimeDir = join(repoRoot, '.x-swarm', 'runtime', memberId);
  let result: AgentRunResult | undefined;
  let runError: unknown;
  let cleanupError: unknown;
  try {
    writeRunPid(repoRoot, swarmId, memberId, {
      runId,
      startedAt,
      timeoutMs: effectiveTimeoutMs,
      driver: member.driver,
      model: member.model,
      effort: member.effort,
      effectiveEffort: effortInfo.effective_effort,
      effortSource: effortInfo.effort_source,
    });
    emitTelemetry();
    opts.onReserved?.();
    if (mode === 'write' && !member.worktree_path) {
      keepWorktree = false;
      const wt = await createWorktree(repoRoot, swarmId, memberId, swarm.base_commit);
      member.worktree_path = wt.worktreePath;
      member.branch_name = wt.branchName;
      db.prepare(`UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?`)
        .run(wt.worktreePath, wt.branchName, ...ids);
      worktreeBound = true;
      keepWorktree = Boolean(opts.keepWorktree);
    }
    const targetDir = resolveMemberTargetDir({ ...member, mode }, repoRoot, targetWorktreePath);
    if (mode === 'verify') {
      verifyDir = targetDir;
      verifyBefore = await snapshotWorktreeState(targetDir);
    }
    const driver = getDriver(member.driver);
    const writeActivity = createActivityWriter(runtimeDir, swarmId, Boolean(opts.blind));
    const transcript = createTranscriptWriter(runtimeDir, swarmId, runId, { blind: Boolean(opts.blind) });
    const onActivity = (activity: LiveActivity) => {
      telemetry.last_activity = opts.blind
        ? { text: BLIND_ACTIVITY_TEXT, kind: 'thinking', updated_at: activity.updated_at }
        : activity;
      emitTelemetry();
      writeActivity(activity);
    };
    const verifierPreamble = member.role === 'verifier' && !opts.blind && !opts.resume
      ? buildVerifierContractPreamble(mode, opts.round ?? 1)
      : null;
    const effectivePrompt = verifierPreamble ? `${verifierPreamble}\n\n${prompt}` : prompt;
    telemetry.setup_ms = Math.max(0, Date.now() - startedAt);
    emitTelemetry();
    // A verdict may have halted the swarm while Git was running. Serialize launch with that verdict.
    const { pending } = immediate(db, () => {
      requireActive(db, swarmId);
      const pending = driver.run({
        prompt: effectivePrompt,
        mode,
        targetDir,
        model: member.model,
        effort: member.effort,
        resumeSessionId,
        timeoutMs: effectiveTimeoutMs,
        onActivity,
        onStdoutLine: line => transcript.writeLine(member.driver, line),
        onProgress: ({ stdoutBytes, lastOutputAt }) => {
          telemetry.stdout_bytes = stdoutBytes;
          telemetry.last_output_at = lastOutputAt;
          emitTelemetry();
        },
        onSessionId: sid => { observedSessionId ??= sid; },
        mcp: {
          serverScriptPath: fileURLToPath(new URL('../mcp/server.ts', import.meta.url)),
          dbPath: join(repoRoot, '.x-swarm', 'board.db'), swarmId, memberId, repoRoot,
          runtimeDir,
        },
      });
      return { pending };
    });
    result = await pending;
    if (result.usage) {
      recordRunUsage(db, {
        swarm_id: swarmId,
        member_id: memberId,
        run_id: runId,
        driver: result.driver,
        model: member.model,
        usage: result.usage,
      });
    }
    transcript.writeFinal('assistant', result.text, 'Final reply');
    telemetry.driver_timing = result.timing ?? null;
    emitTelemetry();
  } catch (error) {
    try {
      const errTranscript = createTranscriptWriter(runtimeDir, swarmId, runId, { blind: Boolean(opts.blind) });
      errTranscript.writeFinal('error', error instanceof Error ? error.message : String(error), 'Run error');
    } catch { /* ignore */ }
    if (error instanceof DriverError && error.timing) {
      telemetry.driver_timing = error.timing;
      emitTelemetry();
    }
    runError = error;
    throw error;
  } finally {
    let verifyError: unknown;
    if (verifyBefore !== null && verifyDir) {
      try {
        const modified = await snapshotWorktreeState(verifyDir) !== verifyBefore;
        if (result) result.workspaceModified = modified;
        if (modified) {
          try {
            immediate(db, () => {
              appendEvent({ db, swarmId, callerId: memberId }, 'message', {
                content: `[verify-guard] 警告：验证器 ${memberId} 在 ${verifyDir} 运行测试期间产生了工作区变更，请检查并保持工作区干净。`,
                metadata: { action: 'verify_workspace_modified', targetDir: verifyDir, targetMemberId: opts.targetMemberId ?? null },
              }, { stage: 'FINAL_AUDIT' });
            });
          } catch { /* Non-fatal warning log. */ }
        }
      } catch (error) {
        if (runError == null) verifyError = error;
      }
    }
    clearRunPid(repoRoot, swarmId, memberId);
    clearMemberActivity(join(repoRoot, '.x-swarm', 'runtime', memberId));
    try {
      if (mode === 'write' && !keepWorktree && member.worktree_path && member.branch_name) {
        await cleanupWorktree(repoRoot, member.worktree_path, member.branch_name);
        if (worktreeBound) {
          db.prepare('UPDATE members SET worktree_path = NULL, branch_name = NULL WHERE swarm_id = ? AND member_id = ?')
            .run(...ids);
        }
      }
    } catch (error) {
      cleanupError = error;
    }
    const status = result && !cleanupError && !verifyError ? 'waiting' : 'error';
    if (status === 'error') {
      const primaryError = runError ?? verifyError ?? cleanupError;
      if (primaryError != null) {
        persistFailureDiagnostics({
          runtimeDir,
          db,
          swarmId,
          memberId,
          driver: member.driver,
          model: member.model,
          runId,
          startedAt,
          timeoutMs: effectiveTimeoutMs,
          stage: opts.stage ?? (opts.blind ? 'DESIGN_BLIND' : 'default'),
          round: opts.round ?? 1,
          error: primaryError,
          redactStdout: Boolean(opts.blind),
          recordErrorOnBoard: true,
        });
      }
    }
    const sessionToSave = result?.sessionId
      ?? (!opts.resume && runError instanceof DriverError && runError.timedOut ? observedSessionId : null);
    let statusError: unknown;
    try {
      db.prepare(`UPDATE members SET status = ?, session_id = COALESCE(?, session_id), updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ?`).run(status, sessionToSave, ...ids);
    } catch (error) {
      statusError = error;
    }
    const errors = [runError, verifyError, cleanupError, statusError].filter(error => error != null);
    if (errors.length > 1) throw new AggregateError(errors, `Dispatch finalization failed: ${memberId}`);
    if (runError == null && errors.length) throw errors[0];
  }

  const hop = opts._mentionHop ?? 0;
  const maxHops = Math.min(4, Math.max(0, opts.maxMentionHops ?? 2));
  if (opts.wakeMentions && hop < maxHops && getSwarm(db, swarmId).status === 'ACTIVE') {
    const posted = db.prepare(`SELECT id FROM board_events
      WHERE swarm_id = ? AND id > ? AND sender_id = ? AND event_type = 'message' ORDER BY id ASC`)
      .all(swarmId, lastEventId, memberId);
    for (const row of posted) {
      if (getSwarm(db, swarmId).status !== 'ACTIVE') break;
      await wakeMentionedMembers(db, swarmId, Number(row.id), {
        timeoutMs: 'explicitTimeoutMs' in opts ? opts.explicitTimeoutMs : opts.timeoutMs,
        keepWorktree: opts.keepWorktree ?? true,
        wakeMentions: true,
        maxMentionHops: maxHops,
        _mentionHop: hop + 1,
      });
    }
  }
  if (opts.recordOnBoard && !opts.blind && result) {
    recordDispatchReplyOnBoard(db, repoRoot, swarmId, memberId, lastEventId, result, {
      runId,
      stage: opts.stage ?? 'default',
      round: opts.round ?? 1,
      targetMemberId: opts.targetMemberId,
      model: member.model,
      effectiveEffort: effortInfo.effective_effort,
      effortSource: effortInfo.effort_source,
    });
  }
  return result!;
}

export async function wakeMentionedMembers(
  db: DatabaseSync,
  swarmId: string,
  eventId: number,
  opts: Options & {
    includeCoordinator?: boolean;
    wakeMentions?: boolean;
    maxMentionHops?: number;
    _mentionHop?: number;
  } = {},
): Promise<Array<{ member_id: string; resumed: boolean; result: AgentRunResult }>> {
  const swarm = requireActive(db, swarmId);
  const ev = db.prepare(`SELECT id, sender_id, target_id, stage, round, payload_json
    FROM board_events WHERE swarm_id = ? AND id = ? AND event_type = 'message'`).get(swarmId, eventId);
  if (!ev) return [];
  let payload: { content?: string; mentions?: unknown } = {};
  try { payload = JSON.parse(String(ev.payload_json)); } catch { return []; }
  const content = typeof payload.content === 'string' ? payload.content : '';
  const memberIds = listMemberIds(db, swarmId);
  const explicit = Array.isArray(payload.mentions)
    ? payload.mentions.filter((x): x is string => typeof x === 'string')
    : [];
  const targets = Array.from(new Set([
    ...explicit,
    ...extractMentions(content, memberIds, String(ev.sender_id), ev.target_id ? String(ev.target_id) : null),
  ])).filter(id => id !== String(ev.sender_id) && memberIds.includes(id));

  if (!targets.length) return [];
  const preApproved = hasValidPreAuditApproval(db, swarmId);
  const wakeable = targets.filter(id => {
    const m = getMember(db, swarmId, id);
    if (m.status === 'working') return false;
    if (m.role === 'coordinator' && !opts.includeCoordinator) return false;
    return true;
  });
  if (!wakeable.length) return [];

  const prompt = `【消息板 @mention 唤醒 · event #${eventId} · ${ev.stage} R${ev.round}】\n`
    + `发送者：${ev.sender_id}\n内容：\n${content}\n\n`
    + `请先调用 x_swarm board_read 读取最新上下文，并按自身角色职责在消息板回应。`;

  const woken = await finishAll(wakeable.map(async id => {
    try {
      const m = getMember(db, swarmId, id);
      const hasSession = Boolean(m.session_id?.trim());
      const forceReadonly = m.mode === 'write' && !preApproved;
      const timeoutMs = opts.timeoutMs ?? resolveDefaultTimeoutMs({
        mode: m.role === 'coordinator' ? 'verify' : forceReadonly ? 'readonly' : m.mode,
        isBlind: false,
        effectiveEffort: resolveEffectiveEffort(m, discoverLocalCatalogSync().drivers[m.driver]).effective_effort,
      });
      if (m.role === 'coordinator') {
        const result = await dispatchCoordinator(db, swarmId, prompt, {
          resume: hasSession,
          timeoutMs,
        });
        return { member_id: id, resumed: hasSession, result };
      }
      const result = await dispatchMember(db, swarmId, id, prompt, {
        timeoutMs,
        explicitTimeoutMs: opts.timeoutMs,
        keepWorktree: opts.keepWorktree ?? true,
        readonly: forceReadonly,
        resume: hasSession,
        wakeMentions: opts.wakeMentions,
        maxMentionHops: opts.maxMentionHops,
        _mentionHop: opts._mentionHop,
      });
      return { member_id: id, resumed: hasSession, result };
    } catch (error) {
      if (error instanceof BoardError && error.code === 'MEMBER_BUSY') return null;
      throw error;
    }
  }));
  return woken.filter((w): w is NonNullable<typeof w> => w !== null);
}

export async function dispatchCoordinator(
  db: DatabaseSync,
  swarmId: string,
  prompt: string,
  opts: { timeoutMs?: number; resume?: boolean; mode?: DriverMode; preReserved?: boolean; recordErrorOnBoard?: boolean } = {},
): Promise<AgentRunResult> {
  const ids = [swarmId, 'coordinator'] as const;
  const { swarm, member, resumeSessionId } = immediate(db, () => {
    const swarm = requireActive(db, swarmId);
    const member = getMember(db, ...ids);
    if (member.role !== 'coordinator') throw new BoardError('FORBIDDEN_ROLE', 'Mismatched coordinator role');
    if (opts.preReserved) {
      if (member.status !== 'working') throw new BoardError('MEMBER_BUSY', 'coordinator reservation lost');
    } else {
      assertMemberIdle(db, swarm.repo_root, 'coordinator');
    }
    const resumeSessionId = opts.resume ? requireSession(member.session_id, 'coordinator') : undefined;
    if (!opts.preReserved) {
      db.prepare(`UPDATE members SET status = 'working', updated_at = ${now} WHERE swarm_id = ? AND member_id = ?`)
        .run(...ids);
    }
    return { swarm, member, resumeSessionId };
  });
  const repoRoot = swarm.repo_root;
  // Default coordinator execution mode is 'verify': read repo + run git merge/test commands + full coordinator MCP, no direct business file edits.
  const mode: DriverMode = opts.mode ?? 'verify';
  const runtimeDir = join(repoRoot, '.x-swarm', 'runtime', 'coordinator');
  const coordinatorRunToken = randomUUID();
  const runId = randomUUID();
  const startedAt = Date.now();
  const effectiveTimeoutMs = opts.timeoutMs ?? 0;
  let result: AgentRunResult | undefined;
  let runError: unknown;
  try {
    writeRunPid(repoRoot, swarmId, 'coordinator', {
      runId,
      startedAt,
      timeoutMs: effectiveTimeoutMs,
      driver: member.driver,
      model: member.model,
      effort: member.effort,
    });
    writeCoordinatorRunToken(runtimeDir, swarmId, coordinatorRunToken);
    const driver = getDriver(member.driver);
    const onActivity = createActivityWriter(runtimeDir, swarmId);
    const transcript = createTranscriptWriter(runtimeDir, swarmId, runId);
    const { pending } = immediate(db, () => {
      requireActive(db, swarmId);
      const pending = driver.run({
        prompt,
        mode,
        targetDir: repoRoot,
        model: member.model,
        effort: member.effort,
        resumeSessionId,
        timeoutMs: opts.timeoutMs,
        onActivity,
        onStdoutLine: line => transcript.writeLine(member.driver, line),
        mcp: {
          serverScriptPath: fileURLToPath(new URL('../mcp/server.ts', import.meta.url)),
          dbPath: join(repoRoot, '.x-swarm', 'board.db'),
          swarmId,
          memberId: 'coordinator',
          repoRoot,
          runtimeDir,
          coordinator: true,
          coordinatorRunToken,
        },
      });
      return { pending };
    });
    result = await pending;
    if (result.usage) {
      recordRunUsage(db, {
        swarm_id: swarmId,
        member_id: 'coordinator',
        run_id: runId,
        driver: result.driver,
        model: member.model,
        usage: result.usage,
      });
    }
    transcript.writeFinal('assistant', result.text, 'Coordinator reply');
    return result;
  } catch (error) {
    runError = error;
    throw error;
  } finally {
    clearCoordinatorRunToken(runtimeDir, coordinatorRunToken);
    clearRunPid(repoRoot, swarmId, 'coordinator');
    clearMemberActivity(runtimeDir);
    const status = result ? 'waiting' : 'error';
    if (result && runError == null) {
      try {
        writeLastRunRecord(runtimeDir, {
          swarm_id: swarmId,
          member_id: 'coordinator',
          run_id: runId,
          started_at: startedAt,
          finished_at: Date.now(),
          timeout_ms: effectiveTimeoutMs,
          ok: true,
          result: {
            status: 'completed',
            run_id: runId,
            member_id: 'coordinator',
            driver: result.driver,
            durationMs: result.durationMs,
          },
        });
      } catch { /* Non-fatal telemetry cache write. */ }
    } else if (runError != null) {
      persistFailureDiagnostics({
        runtimeDir,
        db,
        swarmId,
        memberId: 'coordinator',
        driver: member.driver,
        model: member.model,
        runId,
        startedAt,
        timeoutMs: effectiveTimeoutMs,
        stage: 'default',
        round: 1,
        error: runError,
        recordErrorOnBoard: opts.recordErrorOnBoard !== false,
      });
    }
    try {
      db.prepare(`UPDATE members SET status = ?, session_id = COALESCE(?, session_id), updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ?`).run(status, result?.sessionId ?? null, ...ids);
    } catch (statusError) {
      if (runError) throw new AggregateError([runError, statusError], 'Coordinator finalization failed');
      throw statusError;
    }
  }
}

// Wait for surviving siblings before callers inspect the board or remove a worktree.
async function finishAll<T>(jobs: Promise<T>[]) {
  const settled = await Promise.allSettled(jobs);
  const failures = settled.filter(r => r.status === 'rejected').map(r => r.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Multiple swarm operations failed');
  return settled.filter(r => r.status === 'fulfilled').map(r => r.value);
}

export async function dispatchBlindRound(db: DatabaseSync, swarmId: string, group: string,
                                         prompts: Record<string, string>, opts: MultiDispatchOptions = {}) {
  requireActive(db, swarmId);
  const memberIds = Object.keys(prompts);
  for (const id of memberIds) {
    const member = getMember(db, swarmId, id);
    validateDispatchEffort(member.driver, member.model, member.effort);
  }
  return finishAll(Object.entries(prompts).map(([id, prompt]) => dispatchMember(
    db, swarmId, id,
    `${prompt}\nUse x_swarm blind_submit with blind_group=${JSON.stringify(group)}, then call board_read.`,
    { ...opts, readonly: true, blind: true },
  )));
}

export async function resumeWithUserFeedback(db: DatabaseSync, swarmId: string, memberIds: string[],
                                             summary: string, userVerbatim: string, opts: MultiDispatchOptions = {}) {
  immediate(db, () => {
    requireActive(db, swarmId);
    for (const id of memberIds) {
      const member = getMember(db, swarmId, id);
      requireSession(member.session_id, id);
      validateDispatchEffort(member.driver, member.model, member.effort);
    }
    appendEvent({ db, swarmId, callerId: 'user' }, 'user_feedback',
      { summary, user_verbatim: userVerbatim, target_members: memberIds });
  });
  const prompt = `【上轮汇总结论】\n${summary}\n\n【用户原话（请逐字核对响应）】\n${userVerbatim}`;
  return finishAll(memberIds.map(id => dispatchMember(db, swarmId, id, prompt, {
    ...opts,
    resume: true,
  })));
}

export async function cleanupSwarmWorktrees(db: DatabaseSync, swarmId: string) {
  const { repo_root } = getSwarm(db, swarmId);
  const members = db.prepare(`SELECT member_id FROM members
    WHERE swarm_id = ? AND (worktree_path IS NOT NULL OR branch_name IS NOT NULL)`)
    .all(swarmId);
  await finishAll(members.map(async row => {
    const memberId = String(row.member_id);
    const m = immediate(db, () => {
      const existing = db.prepare('SELECT * FROM members WHERE swarm_id = ? AND member_id = ?').get(swarmId, memberId);
      if (!existing) return null;
      const member = existing as Member;
      if (member.worktree_path === null && member.branch_name === null) return null;
      if (member.status === 'working') throw new BoardError('MEMBER_BUSY', `${member.member_id} is working`);
      db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = ?")
        .run(swarmId, member.member_id);
      return member;
    });
    if (!m) return;
    try {
      const branchName = m.branch_name ?? `x-swarm/${swarmId}/${m.member_id}`;
      const worktreePath = m.worktree_path ?? join(repo_root, '.x-swarm', 'wt', swarmId, m.member_id);
      await cleanupWorktree(repo_root, worktreePath, branchName);
      db.prepare(`UPDATE members SET worktree_path = NULL, branch_name = NULL, status = ?, updated_at = ${now}
        WHERE swarm_id = ? AND member_id = ?`).run(m.status, swarmId, m.member_id);
    } catch (error) {
      db.prepare("UPDATE members SET status = 'error' WHERE swarm_id = ? AND member_id = ?").run(swarmId, m.member_id);
      throw error;
    }
  }));
}
