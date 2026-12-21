import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

const allow = { decision: 'allow' };
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function inspectWorkingMember(xSwarmDir, swarmId, row) {
  const memberId = String(row.member_id);
  const rtDir = join(xSwarmDir, 'runtime', memberId);
  let alive = true;
  let startedAt = Date.parse(String(row.updated_at ?? ''));
  try {
    const pidFile = join(rtDir, 'run.pid');
    const info = stat(pidFile);
    if (info?.isFile() && info.nlink === 1 && info.size <= 4096) {
      const parsed = JSON.parse(readFileSync(pidFile, 'utf8'));
      if (parsed?.swarm_id === swarmId) {
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          alive = isProcessAlive(parsed.pid);
        }
        if (typeof parsed.started_at === 'number' && Number.isFinite(parsed.started_at)) {
          startedAt = parsed.started_at;
        }
      }
    }
  } catch { /* Treat unreadable pid file conservatively as alive. */ }

  let activityText = '';
  try {
    const actFile = join(rtDir, 'activity.json');
    const info = stat(actFile);
    if (info?.isFile() && info.nlink === 1 && info.size <= 4096 && Date.now() - info.mtimeMs <= 15 * 60 * 1000) {
      const parsed = JSON.parse(readFileSync(actFile, 'utf8'));
      if (parsed?.swarm_id === swarmId && typeof parsed.text === 'string' && parsed.text.trim()) {
        activityText = parsed.text.replace(/\s+/g, ' ').trim().slice(0, 80);
      }
    }
  } catch { /* Non-fatal telemetry read. */ }

  const elapsedSec = Number.isFinite(startedAt) ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : null;
  return { member_id: memberId, alive, elapsedSec, activityText };
}

function boardPath(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return;
  const start = resolve(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    const local = join(dir, '.x-swarm'), path = join(local, 'board.db');
    if (stat(local)?.isDirectory() && stat(path)?.isFile()) {
      return start === local || start.startsWith(local + sep) ? null : path;
    }
    // A managed worktree has its own .git boundary. Null forbids fallback to the parent workspace.
    if (existsSync(join(dir, '.git'))) return null;
    if (dirname(dir) === dir) return start.split(sep).includes('.x-swarm') ? null : undefined;
  }
}

function inspect(path) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  // Even readOnly creates -wal/-shm on a closed WAL database. Never ignore a live WAL,
  // and wait for the writer if -wal exists without -shm so readOnly won't create a WAL index.
  const wal = existsSync(`${path}-wal`);
  if (wal && !existsSync(`${path}-shm`)) return null;
  const dbPath = wal ? path : `file:${path.split('/').map(encodeURIComponent).join('/')}?immutable=1`;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000; BEGIN'); // One read snapshot for status, verdicts and worktrees; never acquire the writer lock.
    const swarm = db.prepare(`SELECT id, goal, status, halted_reason, updated_at FROM swarms
      ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
    if (swarm?.status !== 'ACTIVE') return { swarm };
    const approval = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
      FROM audit_verdicts WHERE swarm_id = ? AND stage = ?
        AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
      ORDER BY id DESC LIMIT 1`);
    const preId = Number(approval.get(swarm.id, 'PRE_AUDIT')?.approval_id ?? 0);
    const writeWorkers = db.prepare(`SELECT member_id FROM members
      WHERE swarm_id = ? AND role = 'worker' AND (worktree_path IS NOT NULL OR branch_name IS NOT NULL)
      ORDER BY rowid`).all(swarm.id).map(r => String(r.member_id));
    let finalApproved = false;
    const missingFinalWorkers = [];
    if (writeWorkers.length > 0) {
      const workerApproval = db.prepare(`SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
        FROM audit_verdicts
        WHERE swarm_id = ? AND stage = 'FINAL_AUDIT' AND target_member_id = ?
          AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
        ORDER BY id DESC LIMIT 1`);
      for (const memberId of writeWorkers) {
        const workerFinalId = Number(workerApproval.get(swarm.id, memberId)?.approval_id ?? 0);
        if (workerFinalId <= preId) missingFinalWorkers.push(memberId);
      }
      finalApproved = preId > 0 && missingFinalWorkers.length === 0;
    } else {
      const finalId = Number(approval.get(swarm.id, 'FINAL_AUDIT')?.approval_id ?? 0);
      finalApproved = preId > 0 && finalId > preId;
    }
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM audit_verdicts WHERE swarm_id = ? AND stage = 'FINAL_AUDIT') AS final_total,
      (SELECT COUNT(*) FROM members WHERE swarm_id = ? AND worktree_path IS NOT NULL) AS open_worktrees,
      (SELECT GROUP_CONCAT(member_id, ' / ') FROM members WHERE swarm_id = ? AND role = 'verifier') AS verifiers`)
      .get(swarm.id, swarm.id, swarm.id);
    const working_members = db.prepare(`SELECT member_id, updated_at FROM members
      WHERE swarm_id = ? AND status = 'working' AND role != 'coordinator' ORDER BY rowid`).all(swarm.id);
    return {
      swarm,
      counts: {
        ...counts,
        working_members,
        pre_approved: preId > 0,
        final_approved: finalApproved,
        missing_final_workers: missingFinalWorkers,
      },
    };
  } finally { db.close(); }
}

function isHealthyWakeConsumer(xSwarmDir, swarmId, conversationId) {
  if (typeof conversationId !== 'string' || !conversationId) return false;
  try {
    const leadFile = join(xSwarmDir, 'wake', 'lead.json');
    const leadInfo = stat(leadFile);
    if (!leadInfo?.isFile() || leadInfo.nlink !== 1 || leadInfo.size > 4096) return false;
    const lead = JSON.parse(readFileSync(leadFile, 'utf8'));
    if (lead?.swarm_id !== swarmId || lead?.conversation_id !== conversationId) return false;
    const wakeDir = process.env.X_SWARM_WAKE_DIR || join(homedir(), '.gemini', 'config', 'x-swarm', 'wake');
    const stateFile = join(wakeDir, 'consumer-state.json');
    const stateInfo = stat(stateFile);
    if (!stateInfo?.isFile() || stateInfo.nlink !== 1 || stateInfo.size > 256 * 1024) return false;
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (state?.stopped_at !== null || state?.agentapi_available !== true) return false;
    const hb = Date.parse(String(state?.heartbeat_at ?? ''));
    if (!Number.isFinite(hb) || Date.now() - hb > 10_000) return false;
    if (typeof state?.pid !== 'number' || !Number.isInteger(state.pid) || state.pid <= 0) return false;
    return isProcessAlive(state.pid);
  } catch {
    return false;
  }
}

function stop({ cwd, workspacePaths, terminationReason, conversationId, continuationActive }) {
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') return allow;
  const primary = boardPath(cwd);
  let path, result;
  if (primary === undefined) {
    for (const ws of Array.isArray(workspacePaths) ? workspacePaths : []) {
      const candidate = boardPath(ws);
      if (!candidate) continue;
      const inspected = inspect(candidate);
      if (!inspected) continue;
      if (!result || inspected.counts) { path = candidate; result = inspected; }
      if (inspected.counts) break;
    }
  } else if (primary) {
    path = primary;
    result = inspect(primary);
  }
  if (!path || !result) return allow;
  const { swarm, counts } = result;
  const statePath = join(dirname(path), 'stop-hook-state.json');
  const hasState = stat(statePath)?.isFile();
  if (!counts) {
    if (swarm?.status === 'HALTED') console.error(`[x-swarm HALTED] ${swarm.id}: ${swarm.halted_reason}。停止派单，等待人工介入。`);
    if (hasState) unlinkSync(statePath);
    return allow;
  }

  const missing = {};
  const workingRows = Array.isArray(counts.working_members) ? counts.working_members : [];
  if (workingRows.length) {
    const inspected = workingRows.map(row => inspectWorkingMember(dirname(path), swarm.id, row));
    const live = inspected.filter(m => m.alive);
    if (live.length === inspected.length && isHealthyWakeConsumer(dirname(path), swarm.id, conversationId)) {
      return allow;
    }
    const labels = inspected.map(m => {
      if (!m.alive) return `${m.member_id}（进程已退出，疑似异常中断）`;
      const meta = [];
      if (m.elapsedSec !== null) meta.push(`已运行 ${m.elapsedSec}s`);
      if (m.activityText) meta.push(`当前：${m.activityText}`);
      return meta.length ? `${m.member_id}（${meta.join('，')}）` : m.member_id;
    });
    if (live.length > 1) {
      const ids = JSON.stringify(live.map(m => m.member_id));
      missing.WORKING_MEMBERS = `成员 ${labels.join('、')} 仍在后台执行中；请调用 swarm_wait(member_ids=${ids}, mode="any") 并发等待其完成或用 swarm_status 查看实时进度，勿直接结束任务（此拦截与审查阶段独立计数，不消耗审查熔断额度）`;
    } else if (live.length === 1) {
      missing.WORKING_MEMBERS = `成员 ${labels.join('、')} 仍在后台执行中；请调用 swarm_wait(member_id="${live[0].member_id}") 等待其完成或用 swarm_status 查看实时进度，勿直接结束任务（此拦截与审查阶段独立计数，不消耗审查熔断额度）`;
    } else {
      missing.WORKING_MEMBERS = `成员 ${labels.join('、')} 仍标记为 working 但后台进程已退出；请调用 swarm_status / swarm_wait 检查状态并续跑或收尾（此拦截与审查阶段独立计数，不消耗审查熔断额度）`;
    }
  } else {
    const verifierLabel = counts.verifiers || '只读 Verifier';
    if (!counts.pre_approved) missing.MISSING_PRE_AUDIT_APPROVE = `缺主控 PRE_AUDIT APPROVE：派 ${verifierLabel} 只读预审，主控逐条 cast_verdict，验证修复后批准`;
    if (!counts.final_approved) {
      const missingWorkersNote = Array.isArray(counts.missing_final_workers) && counts.missing_final_workers.length > 0
        ? `（缺少写 Worker：${counts.missing_final_workers.join('、')}）`
        : '';
      missing.MISSING_FINAL_AUDIT_APPROVE = `缺有效预审之后的主控 FINAL_AUDIT APPROVE${missingWorkersNote}（已有 ${counts.final_total} 条裁决）：让 ${verifierLabel} 复核真实 Diff 与测试回归，主控逐条 cast_verdict，闭环后批准`;
    }
    if (counts.open_worktrees) missing.OPEN_WORKTREES = `残留 ${counts.open_worktrees} 个 Worktree：确认已提交且合入目标分支，回归通过再 swarm_finish，禁止强删`;
    if (!Object.keys(missing).length) missing.SWARM_NOT_COMPLETED = '审查已通过但仍 ACTIVE：确认合入与回归结果，调用 swarm_finish 标记 COMPLETED';
  }
  const key = `${swarm.id}:${Object.keys(missing).join(',')}`;
  let previous;
  if (hasState) {
    try { previous = JSON.parse(readFileSync(statePath, 'utf8')); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const newTurn = continuationActive === false
    || (typeof conversationId === 'string' && conversationId !== ''
      && typeof previous?.conversation_id === 'string' && previous.conversation_id !== ''
      && previous.conversation_id !== conversationId);
  const prev = !newTurn && previous?.stage_key === key && Number.isInteger(previous.consecutive_blocks) && previous.consecutive_blocks > 0
    ? previous.consecutive_blocks : 0;
  const updated_at = new Date().toISOString();
  const state = {
    swarm_id: swarm.id,
    stage_key: key,
    conversation_id: typeof conversationId === 'string' && conversationId ? conversationId : null,
    consecutive_blocks: Math.min(3, prev + 1),
    updated_at,
  };
  if (prev >= 3) state.tripped_at = previous.tripped_at ?? updated_at;
  const temp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx' });
  try { renameSync(temp, statePath); }
  catch (error) { unlinkSync(temp); throw error; }

  const detail = `${swarm.id}：${Object.values(missing).join('；')}`;
  if (prev >= 3) {
    console.error(`*** x-swarm Stop Gate 熔断放行，请人工介入！${detail}；数据库 ${path} ***`);
    return allow;
  }
  const warning = prev === 2 ? '。若再次未补齐将触发熔断放行并要求人工介入' : '';
  return { decision: 'continue', reason: `[x-swarm Stop Gate 拦截 (第 ${prev + 1}/3 次)] ${detail}${warning}` };
}

let decision = allow;
try { decision = stop(JSON.parse(readFileSync(0, 'utf8'))); }
catch (error) { console.error(`[x-swarm Stop Gate] 无法检查，放行：${error.code ?? error.name}`); }
console.log(JSON.stringify(decision));
