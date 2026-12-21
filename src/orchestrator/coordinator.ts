import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getMember, immediate, openBoardDb, requireActive, switchMember } from '../db/board.ts';
import { diagnoseDriverError, formatFriendlyError } from '../drivers/diagnostics.ts';
import { isEffortLevel, type DriverMode, type DriverName, type EffortLevel } from '../drivers/types.ts';
import { getEnabledAgentPool, readRoleDefaults } from './defaults.ts';
import { dispatchCoordinator, initSwarm } from './runner.ts';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));

function formatCandidatePoolPrompt() {
  const { defaults } = readRoleDefaults();
  const pool = getEnabledAgentPool(defaults);
  if (!pool.length) return '';
  const lines = pool.map(p => {
    const label = p.label ? `${p.label} (` + p.id + ')' : p.id;
    const model = p.model ?? 'CLI默认';
    const effort = p.effort ?? '默认';
    const roles = p.roles.join('/');
    const spec = p.specialty ? ` · 擅长：${p.specialty}` : '';
    return `- profile_id="${p.id}" [${label}] | ${p.driver} / ${model} / ${effort} | 角色: ${roles}${spec}`;
  });
  return [
    '\n--- 可选 Agent 候选池（按需灵活选派，绝非固定人数） ---',
    '以下是用户配置的可用候选 Agent；实际派发几名 Worker（1~N）与几名 Verifier（1~M）完全由你根据任务复杂度决定，按子任务领域特长通过 add_member(..., profile_id="...") 择优选配（同一 profile 可实例化多名成员，用不到的可一名都不派；profile_id 会严格锁定用户配置的模型与思考强度，严禁擅自降档或覆写思考强度）：',
    ...lines,
  ].join('\n');
}

export function buildCoordinatorPrompt(repoRoot: string, swarmId: string, goal: string, instruction?: string) {
  const skill = readFileSync(join(pluginRoot, 'skills/xswarm/SKILL.md'), 'utf8');
  const gatekeeper = readFileSync(join(pluginRoot, 'rules/gatekeeper.md'), 'utf8');
  const poolPrompt = formatCandidatePoolPrompt();
  return [
    '你是当前 X-Swarm 会话的 Coordinator（主控领队），已挂载全套 x_swarm 主控 MCP 工具。',
    `目标仓库绝对路径 repo_root: ${repoRoot}`,
    `当前 swarm_id: ${swarmId}`,
    `任务目标: ${goal}`,
    instruction ? `\n【本轮指令】\n${instruction}` : '\n请先调用 swarm_status 与 board_read 检查当前进度，并严格按主控工作流推进本轮任务。',
    poolPrompt,
    '\n--- Gatekeeper 门禁规范 ---\n' + gatekeeper.trim(),
    '\n--- X-Swarm 主控工作流 ---\n' + skill.trim(),
  ].filter(Boolean).join('\n');
}

export function resolveRosterPath(repoRoot: string, explicitPreset?: string): string | null {
  if (explicitPreset) {
    const repoCandidate = resolve(repoRoot, explicitPreset);
    if (existsSync(repoCandidate)) return repoCandidate;
    const pluginCandidate = resolve(pluginRoot, explicitPreset);
    if (existsSync(pluginCandidate)) return pluginCandidate;
    return repoCandidate;
  }
  for (const rel of ['.x-swarm/roster.yaml', 'roster.yaml']) {
    const candidate = join(repoRoot, rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function runCoordinatorCli(options: {
  repoRoot: string;
  goal?: string;
  swarmId?: string;
  instruction?: string;
  driver?: DriverName;
  model?: string | null;
  effort?: EffortLevel | null;
  preset?: string;
  dynamic?: boolean;
  resume?: boolean;
  mode?: DriverMode;
  timeoutMs?: number;
}) {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`Invalid timeoutMs: ${options.timeoutMs} (expected a positive finite number in ms)`);
  }
  const root = realpathSync(options.repoRoot);
  const db = openBoardDb(join(root, '.x-swarm', 'board.db'));
  try {
    let swarmId = options.swarmId;
    let goal = options.goal;
    if (!swarmId) {
      const existing = db.prepare(`SELECT id, goal FROM swarms WHERE status = 'ACTIVE' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
      if (existing) {
        swarmId = String(existing.id);
        goal = goal ?? String(existing.goal);
      } else {
        if (!goal?.trim()) throw new Error('No ACTIVE swarm found; provide --goal to initialize one');
        const roster = options.dynamic ? null : resolveRosterPath(root, options.preset);
        swarmId = roster
          ? await initSwarm(db, root, goal, roster)
          : await initSwarm(db, root, goal, { dynamic: true });
      }
    } else {
      const row = db.prepare('SELECT goal FROM swarms WHERE id = ?').get(swarmId);
      if (!row) throw new Error(`Unknown swarm_id: ${swarmId}`);
      goal = goal ?? String(row.goal);
    }

    if (options.driver !== undefined || options.model !== undefined || options.effort !== undefined) {
      const sid = swarmId;
      immediate(db, () => {
        requireActive(db, sid);
        const current = getMember(db, sid, 'coordinator');
        const driver = options.driver ?? current.driver;
        const changed = current.driver !== driver
          || (options.model !== undefined && current.model !== options.model)
          || (options.effort !== undefined && current.effort !== options.effort);
        if (changed) {
          switchMember({ db, swarmId: sid, callerId: 'coordinator' }, {
            member_id: 'coordinator',
            driver,
            model: options.model,
            effort: options.effort,
          });
        }
      });
    }

    const coord = getMember(db, swarmId, 'coordinator');
    const shouldResume = Boolean(options.resume && coord.session_id);
    const prompt = shouldResume && options.instruction
      ? options.instruction
      : buildCoordinatorPrompt(root, swarmId, goal!, options.instruction);
    const result = await dispatchCoordinator(db, swarmId, prompt, {
      resume: shouldResume,
      mode: options.mode,
      timeoutMs: options.timeoutMs,
    });
    return { swarmId, driver: result.driver, sessionId: result.sessionId, durationMs: result.durationMs, text: result.text };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      goal: { type: 'string' },
      'swarm-id': { type: 'string' },
      prompt: { type: 'string' },
      driver: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      preset: { type: 'string' },
      dynamic: { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
      'allow-merge': { type: 'boolean', default: false },
      timeout: { type: 'string' },
    },
  });
  const driver = values.driver as DriverName | undefined;
  if (driver && !['agy', 'claude', 'codex'].includes(driver)) {
    console.error(`Invalid --driver: ${driver} (expected agy|claude|codex)`);
    process.exit(1);
  }
  const effort = values.effort && isEffortLevel(values.effort) ? values.effort : undefined;
  if (values.effort && !effort) {
    console.error(`Invalid --effort: ${values.effort}`);
    process.exit(1);
  }
  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    const parsed = Number(values.timeout);
    if (!values.timeout.trim() || !Number.isFinite(parsed) || parsed <= 0) {
      console.error(`Invalid --timeout: ${values.timeout} (expected a positive finite number in ms)`);
      process.exit(1);
    }
    timeoutMs = parsed;
  }
  runCoordinatorCli({
    repoRoot: values.repo || process.cwd(),
    goal: values.goal,
    swarmId: values['swarm-id'],
    instruction: values.prompt,
    driver,
    model: values.model,
    effort,
    preset: values.preset,
    dynamic: values.dynamic,
    resume: values.resume,
    mode: values['allow-merge'] ? 'write' : 'verify',
    timeoutMs,
  }).then(res => {
    console.log(JSON.stringify(res, null, 2));
  }).catch(err => {
    const diagnosis = diagnoseDriverError(err, { driver: driver ?? null, memberId: 'coordinator', timeoutMs: timeoutMs ?? null });
    console.error(formatFriendlyError(diagnosis));
    process.exitCode = 1;
  });
}
