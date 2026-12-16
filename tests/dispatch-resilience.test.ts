import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertClean, createMcpClient, git, initRepo, trackChildren } from './helpers.ts';
import { getMember, openBoardDb } from '../src/db/board.ts';
import { writeLastRunRecord } from '../src/drivers/activity.ts';
import { MCP_SAFE_WAIT_MS } from '../src/drivers/spawn.ts';
import { cleanupSwarmWorktrees } from '../src/orchestrator/runner.ts';

function tmpRepo(t: TestContext, prefix = '/tmp/x-swarm-resilience-') {
  const root = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-res-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

function getDeadPid() {
  for (let pid = 999_999; pid > 900_000; pid--) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return pid;
    }
  }
  return 999_999;
}

async function withControlMcp(
  t: TestContext,
  root: string,
  extraEnv: Record<string, string>,
  run: (
    call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; body: any }>,
    listTools: () => Promise<any[]>,
  ) => Promise<void>,
) {
  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'resilience-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: extraEnv,
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
  };
  try {
    await client.connect(transport);
    await run(call, async () => (await client.listTools()).tools);
  } finally {
    await client.close();
    children.check();
  }
}

test('Problem 1a: async dispatch, segmented wait_ms, swarm_wait completion/cache, MEMBER_BUSY guard, and swarm_status activity/elapsed_ms', { timeout: 30000 }, async t => {
  assert.equal(MCP_SAFE_WAIT_MS, 120_000);
  const root = tmpRepo(t);
  await initRepo(root);

  // Fake agy emits init + live tool activity, waits ~2200ms, then finishes cleanly.
  const fakeAgy = `#!${process.execPath}
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-long-1', init: { cwd: process.cwd() } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/repo/src/CopyBadge.tsx' } } } }));
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-long-1', status: 'SUCCESS', response: 'IMPLEMENTED_OK' } }));
}, 2200);
`;
  const binDir = makeFakeBin(t, 'agy', fakeAgy);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call, listTools) => {
    const tools = await listTools();
    const waitTool = tools.find(item => item.name === 'swarm_wait');
    assert.ok(waitTool, 'swarm_wait must be exposed');
    assert.equal(waitTool.inputSchema.properties.timeout_ms.minimum, 1000);
    assert.equal(waitTool.inputSchema.properties.timeout_ms.maximum, 120000);
    const dispatchTool = tools.find(item => item.name === 'swarm_dispatch');
    assert.equal(dispatchTool.inputSchema.properties.wait_ms.maximum, 120000);
    assert.match(dispatchTool.description, /swarm_wait/);
    assert.match(dispatchTool.description, /PRE_AUDIT -> FINAL_AUDIT/);
    assert.match(dispatchTool.description, /record_on_board/);

    const init = await call('swarm_init', {
      goal: 'segmented-wait',
      dynamic: true,
      members: [{ member_id: 'ui_worker', role: 'verifier', driver: 'agy', mode: 'readonly' }],
    });
    assert.equal(init.isError, false);
    const swarmId = init.body.swarm_id as string;

    // 1. Segmented sync wait: wait_ms=1000 returns status='working' without killing the 2.2s child.
    const t0 = performance.now();
    const first = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      prompt: 'long task',
      readonly: true,
      timeout_ms: 20_000,
      wait_ms: 1_000,
      stage: 'DESIGN_BLIND',
      round: 1,
    });
    const firstElapsed = performance.now() - t0;
    assert.equal(first.isError, false, JSON.stringify(first.body));
    assert.equal(first.body.status, 'working');
    assert.equal(first.body.in_progress, true);
    assert.ok(typeof first.body.run_id === 'string' && first.body.run_id.length > 0);
    assert.ok(first.body.elapsed_ms >= 900);
    assert.equal(first.body.activity?.text, 'Editing …/src/CopyBadge.tsx');
    assert.match(first.body.hint, /swarm_wait/);
    assert.ok(firstElapsed < 2000, `expected early return near 1s, took ${firstElapsed}ms`);

    const runId = first.body.run_id as string;

    // 2. Concurrent async dispatch while busy must fail immediately with MEMBER_BUSY.
    const busy = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      prompt: 'dup',
      readonly: true,
      async: true,
    });
    assert.equal(busy.isError, true);
    assert.equal(busy.body.code, 'MEMBER_BUSY');

    // 3. swarm_status exposes live activity, elapsed_ms, and run_id directly on the working member.
    const statusWhileWorking = await call('swarm_status', { swarm_id: swarmId });
    assert.equal(statusWhileWorking.isError, false);
    const workerEntry = statusWhileWorking.body.members.find((m: any) => m.member_id === 'ui_worker');
    assert.equal(workerEntry.status, 'working');
    assert.equal(workerEntry.activity?.text, 'Editing …/src/CopyBadge.tsx');
    assert.ok(typeof workerEntry.elapsed_ms === 'number' && workerEntry.elapsed_ms >= 900);
    assert.equal(workerEntry.run_id, runId);

    // 4. swarm_wait collects the final completed result + auto-recorded event_id.
    const waited = await call('swarm_wait', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      run_id: runId,
      timeout_ms: 10_000,
    });
    assert.equal(waited.isError, false, JSON.stringify(waited.body));
    assert.equal(waited.body.status, 'completed');
    assert.equal(waited.body.run_id, runId);
    assert.equal(waited.body.text, 'IMPLEMENTED_OK');
    assert.equal(waited.body.board_recorded, 'auto');
    assert.ok(Number.isInteger(waited.body.event_id) && waited.body.event_id > 0);

    // 5. Re-calling swarm_wait with the finished run_id returns cached result; unknown run_id returns UNKNOWN_RUN.
    const cached = await call('swarm_wait', { swarm_id: swarmId, member_id: 'ui_worker', run_id: runId });
    assert.equal(cached.isError, false);
    assert.equal(cached.body.text, 'IMPLEMENTED_OK');
    assert.equal(cached.body.event_id, waited.body.event_id);

    const unknownRun = await call('swarm_wait', { swarm_id: swarmId, member_id: 'ui_worker', run_id: 'nonexistent' });
    assert.equal(unknownRun.isError, true);
    assert.equal(unknownRun.body.code, 'UNKNOWN_RUN');

    // 6. async:true returns immediately without blocking, then swarm_wait finishes it.
    const tAsync = performance.now();
    const asyncStart = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      prompt: 'second long task',
      readonly: true,
      async: true,
      timeout_ms: 20_000,
    });
    assert.ok(performance.now() - tAsync < 1000, 'async:true must return immediately');
    assert.equal(asyncStart.isError, false);
    assert.equal(asyncStart.body.status, 'working');
    const asyncDone = await call('swarm_wait', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      run_id: asyncStart.body.run_id,
      timeout_ms: 10_000,
    });
    assert.equal(asyncDone.isError, false);
    assert.equal(asyncDone.body.status, 'completed');
    assert.equal(asyncDone.body.text, 'IMPLEMENTED_OK');
  });
});

test('Problem 1b: timeout preserves init session_id and returns dirty worktree_summary so resume:true can commit', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const resumeArgsLog = join(root, '.x-swarm/resume-args.json');
  // First turn (no --conversation): emits init session_id, creates 2 dirty files in target worktree (--add-dir), then hangs to hit timeout.
  // Second turn (--conversation agy-timeout-1): commits those files and succeeds.
  const fakeAgy = `#!${process.execPath}
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const addDirIdx = argv.indexOf('--add-dir');
const wtDir = argv[addDirIdx + 1];
const convIdx = argv.indexOf('--conversation');
if (convIdx >= 0) {
  const sid = argv[convIdx + 1];
  writeFileSync(${JSON.stringify(resumeArgsLog)}, JSON.stringify({ resumed: sid, argv }));
  execFileSync('git', ['-C', wtDir, 'add', '.']);
  execFileSync('git', ['-C', wtDir, 'commit', '-qm', 'feat: finish after timeout']);
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'COMMITTED_OK' } }));
  process.exit(0);
}
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-timeout-1', init: { cwd: wtDir } }));
writeFileSync(join(wtDir, 'CopyBadge.tsx'), 'export const CopyBadge = () => null;\\n');
writeFileSync(join(wtDir, 'CopyBadge.test.ts'), 'export {};\\n');
setInterval(() => {}, 1000);
`;
  const binDir = makeFakeBin(t, 'agy', fakeAgy);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'timeout-worktree-summary',
      dynamic: true,
      members: [{ member_id: 'ui_worker', role: 'worker', driver: 'agy', mode: 'write' }],
    });
    const swarmId = init.body.swarm_id as string;
    await call('cast_verdict', {
      swarm_id: swarmId, stage: 'PRE_AUDIT', round: 1,
      target_member_id: 'ui_worker', verdict: 'APPROVE', reason: 'ready', finding_ref: 'pre:1',
    });

    const timedOut = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      prompt: 'build files',
      timeout_ms: 5_000,
    });
    assert.equal(timedOut.isError, true);
    assert.equal(timedOut.body.code, 'DRIVER_TIMEOUT');
    assert.equal(timedOut.body.details.timed_out, true);
    assert.equal(timedOut.body.details.can_resume, true);
    assert.equal(timedOut.body.details.worktree_summary?.clean, false);
    assert.equal(timedOut.body.details.worktree_summary?.untracked, 2);
    assert.equal(timedOut.body.details.worktree_summary?.total_dirty_files, 2);
    assert.equal(timedOut.body.details.worktree_summary?.commits_ahead, 0);
    assert.match(timedOut.body.details.hint, /resume=true/);

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    try {
      assert.equal(getMember(db, swarmId, 'ui_worker').session_id, 'agy-timeout-1');
    } finally {
      db.close();
    }

    // Resume directly with resume:true -> succeeds and commits dirty files!
    const resumed = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'ui_worker',
      prompt: 'finish tests and commit',
      resume: true,
      timeout_ms: 15_000,
    });
    assert.equal(resumed.isError, false, JSON.stringify(resumed.body));
    assert.equal(resumed.body.text, 'COMMITTED_OK');
    assert.equal(JSON.parse(readFileSync(resumeArgsLog, 'utf8')).resumed, 'agy-timeout-1');

    const cleanDb = openBoardDb(join(root, '.x-swarm/board.db'));
    try {
      await cleanupSwarmWorktrees(cleanDb, swarmId);
      await assertClean(root);
    } finally {
      cleanDb.close();
    }
  });
});

test('Problem 1c: cross-process swarm_wait fallback reads last-run.json and detects dead external PIDs immediately', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  await withControlMcp(t, root, {}, async (call) => {
    const init = await call('swarm_init', {
      goal: 'cross-process-wait',
      dynamic: true,
      members: [{ member_id: 'w1', role: 'verifier', driver: 'codex', mode: 'readonly' }],
    });
    const swarmId = init.body.swarm_id as string;
    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => { if (db.isOpen) db.close(); });

    // (a) Simulate external live dispatcher finishing after 350ms and writing last-run.json.
    const rtDir = join(root, '.x-swarm/runtime/w1');
    mkdirSync(rtDir, { recursive: true });
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w1'").run(swarmId);
    writeFileSync(join(rtDir, 'run.pid'), JSON.stringify({
      pid: process.pid, swarm_id: swarmId, run_id: 'ext-run-1', started_at: Date.now(), timeout_ms: 60_000,
    }));
    const finishExternal = (async () => {
      await delay(350);
      writeLastRunRecord(rtDir, {
        swarm_id: swarmId,
        member_id: 'w1',
        run_id: 'ext-run-1',
        started_at: Date.now() - 350,
        finished_at: Date.now(),
        timeout_ms: 60_000,
        ok: true,
        result: { status: 'completed', run_id: 'ext-run-1', member_id: 'w1', driver: 'codex', text: 'EXTERNAL_DONE', durationMs: 350 },
      });
      db.prepare("UPDATE members SET status = 'waiting' WHERE swarm_id = ? AND member_id = 'w1'").run(swarmId);
    })();

    const waited = await call('swarm_wait', { swarm_id: swarmId, member_id: 'w1', run_id: 'ext-run-1', timeout_ms: 5_000 });
    await finishExternal;
    assert.equal(waited.isError, false, JSON.stringify(waited.body));
    assert.equal(waited.body.text, 'EXTERNAL_DONE');

    // (b) Simulate dead external PID -> swarm_wait fails fast with PROCESS_EXITED instead of blocking 5s.
    const deadPid = getDeadPid();
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w1'").run(swarmId);
    writeFileSync(join(rtDir, 'run.pid'), JSON.stringify({
      pid: deadPid, swarm_id: swarmId, run_id: 'ext-dead', started_at: Date.now() - 2000, timeout_ms: 60_000,
    }));
    const t0 = performance.now();
    const crashed = await call('swarm_wait', { swarm_id: swarmId, member_id: 'w1', timeout_ms: 5_000 });
    assert.ok(performance.now() - t0 < 1500, 'dead external PID should be detected immediately');
    assert.equal(crashed.isError, true);
    assert.equal(crashed.body.code, 'PROCESS_EXITED');
    assert.equal(crashed.body.details.stale_pid, deadPid);
  });
});

test('Problem 1d: swarm_blind_round segmented wait avoids 180s block and never leaks blind text to board or last-run.json', { timeout: 25000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const fakeClaude = `#!${process.execPath}
setTimeout(() => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'bl-sess', result: 'SECRET_BLIND_STDOUT_XYZ' }));
}, 1800);
`;
  const binDir = makeFakeBin(t, 'claude', fakeClaude);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'blind-segmented',
      dynamic: true,
      members: [
        { member_id: 'w1', role: 'worker', driver: 'claude', mode: 'write' },
        { member_id: 'w2', role: 'worker', driver: 'claude', mode: 'write' },
      ],
    });
    const swarmId = init.body.swarm_id as string;

    const partial = await call('swarm_blind_round', {
      swarm_id: swarmId,
      blind_group: 'design-r1',
      prompts: { w1: 'draft 1', w2: 'draft 2' },
      timeout_ms: 20_000,
      wait_ms: 1_000,
    });
    assert.equal(partial.isError, false, JSON.stringify(partial.body));
    assert.equal(partial.body.status, 'working');
    assert.equal(partial.body.in_progress, true);
    assert.equal(partial.body.blind_group, 'design-r1');

    for (const id of ['w1', 'w2']) {
      const done = await call('swarm_wait', { swarm_id: swarmId, member_id: id, timeout_ms: 10_000 });
      assert.equal(done.isError, false, JSON.stringify(done.body));
      assert.equal(done.body.status, 'completed');
      const persistedRaw = readFileSync(join(root, '.x-swarm/runtime', id, 'last-run.json'), 'utf8');
      assert.doesNotMatch(persistedRaw, /SECRET_BLIND_STDOUT_XYZ/, 'blind text must not be persisted to last-run.json');
    }

    const board = await call('board_read', { swarm_id: swarmId });
    assert.equal(board.body.events.length, 0, 'blind round must never auto-post replies to public board');
  });
});

test('Problem 3: swarm_dispatch auto-records replies to board, deduplicates member board_post, survives verify-guard, spills >64 KiB to file, and honors record_on_board=false', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const fakeClaude = `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const prompt = process.argv.at(-1) ?? '';
if (prompt.includes('POST_SELF')) {
  const mcpIdx = process.argv.indexOf('--mcp-config');
  const cfg = JSON.parse(readFileSync(process.argv[mcpIdx + 1], 'utf8'));
  const srv = cfg.mcpServers.x_swarm;
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_post', arguments: { content: 'SELF_POSTED_REPORT', stage: 'PRE_AUDIT', round: 1 } } }),
  ].join('\\n') + '\\n';
  const out = spawnSync(srv.command, srv.args, { input: reqs, encoding: 'utf8', env: { ...process.env, ...srv.env } });
  if (out.status !== 0) process.exit(2);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-self', result: 'Posted via board_post' }));
} else if (prompt.includes('VERIFY_DIRTY')) {
  writeFileSync('verify-leak.tmp', 'dirty');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-ver', result: 'VERIFY_REPORT_FIN_1' }));
} else if (prompt.includes('OVERSIZED')) {
  const big = '审查条目🚀'.repeat(6500); // > 65536 bytes UTF-8
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-big', result: big }));
} else {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-auto', result: 'PRE_AUDIT_FINDING_1: edge case found' }));
}
`;
  const binDir = makeFakeBin(t, 'claude', fakeClaude);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'board-auto-record',
      dynamic: true,
      members: [
        { member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' },
        { member_id: 'auditor', role: 'verifier', driver: 'claude', mode: 'readonly' },
        { member_id: 'tester', role: 'verifier', driver: 'claude', mode: 'verify' },
      ],
    });
    const swarmId = init.body.swarm_id as string;

    // 1. Default record_on_board=true auto-posts reply with stage/round and returns event_id for cast_verdict.
    const r1 = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'auditor',
      prompt: 'AUTO_REPORT',
      readonly: true,
      stage: 'PRE_AUDIT',
      round: 2,
    });
    assert.equal(r1.isError, false, JSON.stringify(r1.body));
    assert.equal(r1.body.board_recorded, 'auto');
    assert.ok(Number.isInteger(r1.body.event_id));
    const board1 = await call('board_read', { swarm_id: swarmId });
    assert.equal(board1.body.events.length, 1);
    assert.equal(board1.body.events[0].id, r1.body.event_id);
    assert.equal(board1.body.events[0].sender_id, 'auditor');
    assert.equal(board1.body.events[0].target_id, 'coordinator');
    assert.equal(board1.body.events[0].stage, 'PRE_AUDIT');
    assert.equal(board1.body.events[0].round, 2);
    assert.equal(JSON.parse(board1.body.events[0].payload_json).content, 'PRE_AUDIT_FINDING_1: edge case found');

    // Coordinator directly uses returned event_id in cast_verdict.finding_ref.
    const verdict = await call('cast_verdict', {
      swarm_id: swarmId,
      stage: 'PRE_AUDIT',
      round: 2,
      target_member_id: 'worker_a',
      verdict: 'APPROVE',
      reason: 'checked findings',
      finding_ref: `event#${r1.body.event_id}:1`,
    });
    assert.equal(verdict.isError, false);

    // 2. If member already called board_post during the run, do NOT duplicate; return member's own event_id.
    const r2 = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'auditor',
      prompt: 'POST_SELF',
      readonly: true,
      stage: 'PRE_AUDIT',
      round: 2,
    });
    assert.equal(r2.isError, false);
    assert.equal(r2.body.board_recorded, 'member');
    const board2 = await call('board_read', { swarm_id: swarmId, after_id: r1.body.event_id, event_type: 'message' });
    assert.equal(board2.body.events.length, 1);
    assert.equal(board2.body.events[0].id, r2.body.event_id);
    assert.equal(JSON.parse(board2.body.events[0].payload_json).content, 'SELF_POSTED_REPORT');

    // 3. verify-guard warning does NOT suppress auto-recording the verifier's own report.
    const r3 = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'tester',
      prompt: 'VERIFY_DIRTY',
      stage: 'FINAL_AUDIT',
      round: 1,
    });
    assert.equal(r3.isError, false, JSON.stringify(r3.body));
    assert.equal(r3.body.workspace_modified, true);
    assert.equal(r3.body.board_recorded, 'auto');
    const board3 = await call('board_read', { swarm_id: swarmId, after_id: r2.body.event_id, event_type: 'message' });
    const contents3 = board3.body.events.map((e: any) => JSON.parse(e.payload_json).content);
    assert.ok(contents3.some((c: string) => c.includes('[verify-guard]')));
    assert.ok(contents3.some((c: string) => c === 'VERIFY_REPORT_FIN_1'));
    rmSync(join(root, 'verify-leak.tmp'), { force: true });

    // 4. Oversized (> 64 KiB UTF-8) reply truncates safely on UTF-8 boundary and writes full report to disk.
    const r4 = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'auditor',
      prompt: 'OVERSIZED',
      readonly: true,
      stage: 'FINAL_AUDIT',
      round: 1,
    });
    assert.equal(r4.isError, false, JSON.stringify(r4.body));
    assert.equal(r4.body.board_recorded, 'auto');
    assert.equal(r4.body.board_truncated, true);
    assert.ok(typeof r4.body.report_path === 'string' && r4.body.report_path.startsWith('.x-swarm/runtime/auditor/reports/'));
    const fullDiskReport = readFileSync(join(root, r4.body.report_path), 'utf8');
    assert.equal(fullDiskReport, '审查条目🚀'.repeat(6500));
    const board4 = await call('board_read', { swarm_id: swarmId, after_id: r3.body.event_id, max_bytes: 131072, event_type: 'message' });
    const storedContent = JSON.parse(board4.body.events[0].payload_json).content as string;
    assert.ok(Buffer.byteLength(storedContent, 'utf8') <= 65_536);
    assert.ok(storedContent.isWellFormed());
    assert.match(storedContent, /超过 64 KiB 已截断/);

    // 5. record_on_board: false skips board insertion completely.
    const r5 = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'auditor',
      prompt: 'SILENT_REPLY',
      readonly: true,
      record_on_board: false,
    });
    assert.equal(r5.isError, false);
    assert.equal(r5.body.event_id, undefined);
    assert.equal(r5.body.board_recorded, undefined);
    const board5 = await call('board_read', { swarm_id: swarmId, after_id: r4.body.event_id, event_type: 'message' });
    assert.equal(board5.body.events.length, 0);
  });
});

test('Problem 2 & docs: SKILL.md and gatekeeper document cross-stage fresh session guidance and event_id linkage', () => {
  const skill = readFileSync(resolve('skills/xswarm/SKILL.md'), 'utf8');
  const gatekeeper = readFileSync(resolve('rules/gatekeeper.md'), 'utf8');
  assert.match(skill, /swarm_wait/);
  assert.match(skill, /PRE_AUDIT.*FINAL_AUDIT.*全新会话|跨阶段/);
  assert.match(skill, /record_on_board/);
  assert.match(skill, /event_id/);
  assert.match(gatekeeper, /swarm_dispatch.*event_id|event_id/);
});
