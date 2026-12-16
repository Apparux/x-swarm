import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getMember, immediate, openBoardDb, requireActive, switchMember } from '../db/board.ts';
import { isEffortLevel, type DriverMode, type DriverName, type EffortLevel } from '../drivers/types.ts';
import { dispatchCoordinator, initSwarm } from './runner.ts';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));

export function buildCoordinatorPrompt(repoRoot: string, swarmId: string, goal: string, instruction?: string) {
  const skill = readFileSync(join(pluginRoot, 'skills/xswarm/SKILL.md'), 'utf8');
  const gatekeeper = readFileSync(join(pluginRoot, 'rules/gatekeeper.md'), 'utf8');
  return [
    '你是当前 X-Swarm 会话的 Coordinator（主控领队），已挂载全套 x_swarm 主控 MCP 工具。',
    `目标仓库绝对路径 repo_root: ${repoRoot}`,
    `当前 swarm_id: ${swarmId}`,
    `任务目标: ${goal}`,
    instruction ? `\n【本轮指令】\n${instruction}` : '\n请先调用 swarm_status 与 board_read 检查当前进度，并严格按主控工作流推进本轮任务。',
    '\n--- Gatekeeper 门禁规范 ---\n' + gatekeeper.trim(),
    '\n--- X-Swarm 主控工作流 ---\n' + skill.trim(),
  ].join('\n');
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
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
