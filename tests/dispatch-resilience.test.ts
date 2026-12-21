import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertClean, createMcpClient, git, initRepo, trackChildren } from './helpers.ts';
import { getMember, openBoardDb } from '../src/db/board.ts';
import { writeLastRunRecord } from '../src/drivers/activity.ts';
import { MCP_SAFE_WAIT_MS } from '../src/drivers/spawn.ts';
import { callTool } from '../src/mcp/tools.ts';
import { cleanupSwarmWorktrees } from '../src/orchestrator/runner.ts';
import { createWorktree } from '../src/orchestrator/worktree.ts';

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
    assert.deepEqual(partial.body.submitted_members, []);
    assert.deepEqual(partial.body.missing_members, ['w1', 'w2']);
    assert.equal(partial.body.members[0].timeout_ms, 20_000);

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

test('blind rounds distinguish actual submissions from driver outcomes and keep cached failures member-specific', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const binDir = makeFakeBin(t, 'codex', `#!${process.execPath}
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'draft' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', status: 'failed', tool: 'board_read', error: 'invalid size' } }));
if (!process.argv.at(-1).startsWith('FAIL')) {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
}
`);
  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH}`, XSWARM_CODEX_SANDBOX_COMPAT: 'v2' }, async call => {
    const init = await call('swarm_init', {
      goal: 'blind submissions', dynamic: true,
      members: ['w1', 'w2', 'extra1', 'extra2'].map(member_id => ({ member_id, role: 'worker', driver: 'codex' })),
    });
    const swarmId = init.body.swarm_id;
    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => db.close());
    const submit = (callerId: string, blind_group: string) => callTool({ db, swarmId, callerId }, 'blind_submit', {
      blind_group, content: 'private draft',
    });
    for (const id of ['extra2', 'w2', 'extra1', 'w1']) await submit(id, 'done');
    const success = await call('swarm_blind_round', { blind_group: 'done', prompts: { w1: 'a', w2: 'b' } });
    assert.equal(success.isError, false, JSON.stringify(success.body));
    assert.equal(success.body.status, 'completed');
    assert.equal(success.body.blind_group, 'done');
    assert.deepEqual(success.body.submitted_members, ['w1', 'w2', 'extra2', 'extra1']);
    assert.deepEqual(success.body.missing_members, []);
    assert.equal(success.body.results.length, 2);
    assert.deepEqual(success.body.results[0].non_fatal_tool_errors, [{ tool: 'board_read', error: 'invalid size' }]);
    assert.equal((await call('board_read')).body.events.length, 0);

    await submit('w2', 'partial');
    const partial = await call('swarm_blind_round', { blind_group: 'partial', prompts: { w1: 'ok', w2: 'FAIL' } });
    assert.equal(partial.body.code, 'DRIVER_ERROR');
    assert.equal(partial.body.details.member_id, 'w2');
    assert.equal(partial.body.details.blind_group, 'partial');
    assert.deepEqual(partial.body.details.submitted_members, ['w2']);
    assert.deepEqual(partial.body.details.missing_members, ['w1']);
    const cached = await call('swarm_wait', { member_id: 'w2', run_id: partial.body.details.run_id });
    assert.equal(cached.body.code, 'DRIVER_ERROR');
    for (const key of ['blind_group', 'submitted_members', 'missing_members']) assert.ok(!(key in cached.body.details));

    const failed = await call('swarm_blind_round', { blind_group: 'none', prompts: { w2: 'FAIL', w1: 'FAIL' } });
    assert.equal(failed.body.details.failures.length, 2);
    assert.equal(failed.body.details.blind_group, 'none');
    assert.deepEqual(failed.body.details.submitted_members, []);
    assert.deepEqual(failed.body.details.missing_members, ['w2', 'w1']);
  });
});

test('Codex verify flags survive dispatch, wait, last-run and auto-recording only for verify runs', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const binDir = makeFakeBin(t, 'codex', `#!${process.execPath}
import { writeFileSync } from 'node:fs';
if (process.argv.at(-1).endsWith('DIRTY')) writeFileSync('leak.txt', 'leak');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'verify' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'report' } }));
`);
  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH}`, XSWARM_CODEX_SANDBOX_COMPAT: 'v2' }, async call => {
    await call('swarm_init', {
      goal: 'verify flags', dynamic: true,
      members: [
        { member_id: 'writer', role: 'worker', driver: 'codex', mode: 'write' },
        { member_id: 'tester', role: 'verifier', driver: 'codex', mode: 'verify', effort: 'xhigh' },
      ],
    });
    await call('cast_verdict', {
      stage: 'PRE_AUDIT', round: 1, target_member_id: 'writer', verdict: 'APPROVE', reason: 'ready', finding_ref: 'pre',
    });
    for (const [member_id, prompt, modified] of [
      ['writer', 'WRITE', undefined], ['tester', 'READ', undefined], ['tester', 'CLEAN', false], ['tester', 'DIRTY', true],
    ] as const) {
      const dispatched = await call('swarm_dispatch', {
        member_id, prompt, readonly: prompt === 'READ', target_member_id: member_id === 'tester' ? 'writer' : undefined,
      });
      assert.equal(dispatched.isError, false, JSON.stringify(dispatched.body));
      assert.equal(dispatched.body.board_recorded, 'auto');
      assert.equal('non_fatal_tool_errors' in dispatched.body, false);
      const waited = await call('swarm_wait', { member_id, run_id: dispatched.body.run_id });
      const persisted = JSON.parse(readFileSync(join(root, '.x-swarm/runtime', member_id, 'last-run.json'), 'utf8'));
      const board = await call('board_read', { after_id: dispatched.body.event_id - 1 });
      const { metadata } = JSON.parse(board.body.events[0].payload_json);
      assert.equal(metadata.run_id, dispatched.body.run_id);
      for (const result of [dispatched.body, waited.body, persisted.result, metadata]) {
        assert.equal(result.workspace_modified, modified);
        assert.equal(result.verify_tmpdir_cleaned, modified === undefined ? undefined : true);
      }
      if (modified !== undefined) assert.equal(dispatched.body.timing.timeout_ms, 300_000);
    }
    const events = (await call('board_read', { event_type: 'message' })).body.events;
    assert.equal(events.filter((e: { payload_json: string }) => e.payload_json.includes('[verify-guard]')).length, 1);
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

test('Problem 2 & docs: SKILL.md and gatekeeper document cross-stage fresh session guidance, event_id linkage, and strict effort locking', () => {
  const skill = readFileSync(resolve('skills/xswarm/SKILL.md'), 'utf8');
  const gatekeeper = readFileSync(resolve('rules/gatekeeper.md'), 'utf8');
  assert.match(skill, /swarm_wait/);
  assert.match(skill, /PRE_AUDIT.*FINAL_AUDIT.*全新会话|跨阶段/);
  assert.match(skill, /record_on_board/);
  assert.match(skill, /event_id/);
  assert.match(skill, /严格锁定/);
  assert.match(skill, /严禁/);
  assert.doesNotMatch(skill, /优先用\s*`medium`/);
  assert.match(gatekeeper, /swarm_dispatch.*event_id|event_id/);
  assert.match(gatekeeper, /严格锁定/);
  assert.match(gatekeeper, /严禁/);
});

test('P1-1: multi-member swarm_wait supports mode=any early wakeup, mode=all, timeout snapshots, mixed failure+success, and cross-process fallback', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const fakeAgy = `#!${process.execPath}
const pIdx = process.argv.indexOf('-p');
const prompt = pIdx >= 0 ? (process.argv[pIdx + 1] ?? '') : '';
const cid = prompt.includes('SLOW') ? 'c-slow' : prompt.includes('FAIL') ? 'c-fail' : 'c-fast';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { cwd: process.cwd() } }));
if (prompt.includes('SLOW')) {
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/repo/src/slow.ts' } } } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'SLOW_OK' } }));
  }, 2200);
} else if (prompt.includes('FAIL')) {
  setTimeout(() => {
    console.error('synthetic driver failure');
    process.exit(2);
  }, 250);
} else {
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'FAST_OK' } }));
  }, 550);
}
`;
  const binDir = makeFakeBin(t, 'agy', fakeAgy);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'multi-member-wait',
      dynamic: true,
      members: [
        { member_id: 'w_fast', role: 'verifier', driver: 'agy', mode: 'readonly' },
        { member_id: 'w_slow', role: 'verifier', driver: 'agy', mode: 'readonly' },
        { member_id: 'w_ext', role: 'verifier', driver: 'agy', mode: 'readonly' },
      ],
    });
    assert.equal(init.isError, false);
    const swarmId = init.body.swarm_id as string;

    // 1. mode='any' (default) wakes as soon as w_fast finishes while returning live snapshot for w_slow.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_fast', prompt: 'FAST', readonly: true, async: true });
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_slow', prompt: 'SLOW', readonly: true, async: true, timeout_ms: 20_000 });

    const tAny = performance.now();
    const anyRes = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_fast', 'w_slow'],
      timeout_ms: 10_000,
    });
    const anyElapsed = performance.now() - tAny;
    assert.equal(anyRes.isError, false, JSON.stringify(anyRes.body));
    assert.ok(anyElapsed < 1600, `mode=any should wake early when w_fast finishes, took ${anyElapsed}ms`);
    assert.equal(anyRes.body.mode, 'any');
    assert.equal(anyRes.body.status, 'partial');
    assert.equal(anyRes.body.in_progress, true);
    assert.equal(anyRes.body.timed_out, false);
    assert.equal(anyRes.body.settled.length, 1);
    assert.equal(anyRes.body.settled[0].member_id, 'w_fast');
    assert.equal(anyRes.body.settled[0].status, 'completed');
    assert.equal(anyRes.body.settled[0].text, 'FAST_OK');
    assert.equal(anyRes.body.still_working.length, 1);
    assert.equal(anyRes.body.still_working[0].member_id, 'w_slow');
    assert.equal(anyRes.body.still_working[0].status, 'working');
    assert.equal(anyRes.body.still_working[0].driver, 'agy');
    assert.equal(anyRes.body.still_working[0].activity?.text, 'Reading …/src/slow.ts');
    assert.ok(typeof anyRes.body.still_working[0].elapsed_ms === 'number');
    assert.ok(typeof anyRes.body.still_working[0].remaining_timeout_ms === 'number');
    assert.ok(typeof anyRes.body.still_working[0].stdout_bytes === 'number' && anyRes.body.still_working[0].stdout_bytes > 0);
    assert.ok(typeof anyRes.body.still_working[0].last_output_ms_ago === 'number' && anyRes.body.still_working[0].last_output_ms_ago >= 0);
    const liveWaitStatus = await call('swarm_status', { swarm_id: swarmId });
    const liveSlow = liveWaitStatus.body.members.find((m: any) => m.member_id === 'w_slow');
    assert.ok(typeof liveSlow.stdout_bytes === 'number' && liveSlow.stdout_bytes > 0);
    assert.ok(typeof liveSlow.last_output_ms_ago === 'number' && liveSlow.last_output_ms_ago >= 0);
    assert.match(anyRes.body.hint, /swarm_wait\(member_id="w_slow"/);

    // Wait for w_slow to settle via mode='all'.
    const finishSlow = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_fast', 'w_slow'],
      mode: 'all',
      timeout_ms: 10_000,
    });
    assert.equal(finishSlow.isError, false);
    assert.equal(finishSlow.body.status, 'completed');
    assert.equal(finishSlow.body.in_progress, false);
    assert.equal(finishSlow.body.timed_out, false);
    assert.deepEqual(finishSlow.body.still_working, []);
    assert.deepEqual(
      finishSlow.body.settled.map((s: any) => [s.member_id, s.text]),
      [['w_fast', 'FAST_OK'], ['w_slow', 'SLOW_OK']],
    );

    // 2. Timeout with 2 running members returns status='working', timed_out=true, and multi-member wait hint.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_fast', prompt: 'SLOW 1', readonly: true, async: true });
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_slow', prompt: 'SLOW 2', readonly: true, async: true });
    const timed = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_fast', 'w_slow'],
      mode: 'any',
      timeout_ms: 1_000,
    });
    assert.equal(timed.isError, false);
    assert.equal(timed.body.status, 'working');
    assert.equal(timed.body.in_progress, true);
    assert.equal(timed.body.timed_out, true);
    assert.equal(timed.body.settled.length, 0);
    assert.equal(timed.body.still_working.length, 2);
    assert.match(timed.body.hint, /swarm_wait\(member_ids=\["w_fast","w_slow"\], mode="any"\)/);
    // Drain both before next check.
    const drained = await call('swarm_wait', { swarm_id: swarmId, member_ids: ['w_fast', 'w_slow'], mode: 'all', timeout_ms: 10_000 });
    assert.equal(drained.body.status, 'completed');

    // 3. Mixed failure + success in mode='all' reports BOTH in settled without throwing away sibling output.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_fast', prompt: 'FAIL', readonly: true, async: true });
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_slow', prompt: 'FAST_GOOD', readonly: true, async: true });
    const mixed = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_fast', 'w_slow'],
      mode: 'all',
      timeout_ms: 10_000,
    });
    assert.equal(mixed.isError, false, JSON.stringify(mixed.body));
    assert.equal(mixed.body.status, 'completed');
    assert.equal(mixed.body.in_progress, false);
    const failedEntry = mixed.body.settled.find((s: any) => s.member_id === 'w_fast');
    const okEntry = mixed.body.settled.find((s: any) => s.member_id === 'w_slow');
    assert.equal(failedEntry.status, 'error');
    assert.equal(failedEntry.code, 'DRIVER_ERROR');
    assert.equal(okEntry.status, 'completed');
    assert.equal(okEntry.text, 'FAST_OK');

    // 4. Mixed cross-process external member + local running member in multi-member swarm_wait.
    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => { if (db.isOpen) db.close(); });
    const extRt = join(root, '.x-swarm/runtime/w_ext');
    mkdirSync(extRt, { recursive: true });
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
    writeFileSync(join(extRt, 'run.pid'), JSON.stringify({
      pid: process.pid, swarm_id: swarmId, run_id: 'ext-multi-1', started_at: Date.now(), timeout_ms: 30_000,
      driver: 'agy', effective_effort: 'high', effort_source: 'explicit',
    }));
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w_slow', prompt: 'SLOW', readonly: true, async: true });
    const finishExt = (async () => {
      await delay(350);
      writeLastRunRecord(extRt, {
        swarm_id: swarmId,
        member_id: 'w_ext',
        run_id: 'ext-multi-1',
        started_at: Date.now() - 350,
        finished_at: Date.now(),
        timeout_ms: 30_000,
        ok: true,
        result: { status: 'completed', run_id: 'ext-multi-1', member_id: 'w_ext', driver: 'agy', text: 'EXT_MULTI_DONE', durationMs: 350 },
      });
      db.prepare("UPDATE members SET status = 'waiting' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
    })();
    const extWait = await call('swarm_wait', { swarm_id: swarmId, member_ids: ['w_ext', 'w_slow'], mode: 'any', timeout_ms: 5_000 });
    await finishExt;
    assert.equal(extWait.isError, false, JSON.stringify(extWait.body));
    assert.equal(extWait.body.status, 'partial');
    assert.equal(extWait.body.settled[0].member_id, 'w_ext');
    assert.equal(extWait.body.settled[0].text, 'EXT_MULTI_DONE');
    assert.equal(extWait.body.still_working[0].member_id, 'w_slow');

    // Dead external PID reports PROCESS_EXITED in settled without losing live sibling snapshot.
    const deadPid = getDeadPid();
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
    writeFileSync(join(extRt, 'run.pid'), JSON.stringify({
      pid: deadPid, swarm_id: swarmId, run_id: 'ext-dead-m', started_at: Date.now() - 1000, timeout_ms: 30_000,
    }));
    const deadWait = await call('swarm_wait', { swarm_id: swarmId, member_ids: ['w_ext', 'w_slow'], mode: 'any', timeout_ms: 5_000 });
    assert.equal(deadWait.isError, false);
    assert.equal(deadWait.body.settled[0].member_id, 'w_ext');
    assert.equal(deadWait.body.settled[0].status, 'error');
    assert.equal(deadWait.body.settled[0].code, 'PROCESS_EXITED');
    // Finish remaining local w_slow before exit.
    await call('swarm_wait', { swarm_id: swarmId, member_id: 'w_slow', timeout_ms: 10_000 });
  });
});

test('swarm_wait attaches bounded live worktree summaries on single and multi-member returns only', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const release = join(root, '.x-swarm/release');
  const binDir = makeFakeBin(t, 'claude', `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
for (let i = 0; i < 12; i++) writeFileSync('file-' + i, 'work');
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(release)})) return;
  clearInterval(timer);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'live', result: 'done' }));
}, 50);
`);
  const gitLog = join(root, '.x-swarm/status.log');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(binDir, 'git'), `#!/bin/sh
if [ "$3" = status ]; then echo "$2" >> ${JSON.stringify(gitLog)}; fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH}` }, async call => {
    const init = await call('swarm_init', {
      goal: 'live worktrees', dynamic: true,
      members: [
        ...['writer', 'clean', 'broken', 'blind'].map(member_id => ({ member_id, role: 'worker', driver: 'claude', mode: 'write' })),
        { member_id: 'reader', role: 'verifier', driver: 'claude', mode: 'readonly' },
      ],
    });
    const swarmId = init.body.swarm_id;
    await call('cast_verdict', {
      stage: 'PRE_AUDIT', round: 1, target_member_id: 'writer', verdict: 'APPROVE', reason: 'ready', finding_ref: 'pre',
    });
    const run = await call('swarm_dispatch', { member_id: 'writer', prompt: 'work', async: true, timeout_ms: 15_000 });
    const single = await call('swarm_wait', { member_id: 'writer', run_id: run.body.run_id, timeout_ms: 1000 });
    assert.equal(single.body.status, 'working');
    assert.equal(single.body.worktree_summary.total_dirty_files, 12);
    assert.equal(single.body.worktree_summary.dirty_files.length, 10);
    assert.equal(single.body.worktree_summary.commits_ahead, 0);

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => db.close());
    const clean = await createWorktree(root, swarmId, 'clean', 'HEAD');
    const broken = tmpRepo(t);
    for (const id of ['clean', 'reader', 'broken', 'blind']) {
      const runtime = join(root, '.x-swarm/runtime', id);
      mkdirSync(runtime, { recursive: true });
      writeFileSync(join(runtime, 'run.pid'), JSON.stringify({ pid: process.pid, swarm_id: swarmId, run_id: id }));
      db.prepare("UPDATE members SET status = 'working', worktree_path = ? WHERE swarm_id = ? AND member_id = ?")
        .run(id === 'broken' ? broken : clean.worktreePath, swarmId, id);
    }
    writeFileSync(join(root, '.x-swarm/runtime/blind/activity.json'), JSON.stringify({
      swarm_id: swarmId, text: 'Working on blind draft…', kind: 'thinking',
    }));
    writeFileSync(gitLog, '');
    const multi = await call('swarm_wait', {
      member_ids: ['writer', 'clean', 'reader', 'broken', 'blind'], mode: 'all', timeout_ms: 1000,
    });
    assert.equal(multi.body.timed_out, true);
    const [writer, external, reader, failedGit, blind] = multi.body.still_working;
    assert.deepEqual(writer.worktree_summary, single.body.worktree_summary);
    assert.equal(external.worktree_summary.clean, true);
    assert.deepEqual(external.worktree_summary.dirty_files, []);
    for (const entry of [reader, failedGit, blind]) assert.ok(!('worktree_summary' in entry));
    assert.deepEqual(readFileSync(gitLog, 'utf8').trim().split('\n').sort(),
      [writer.worktree_summary.worktree_path, clean.worktreePath, broken].sort());

    const crossProcess = await call('swarm_wait', { member_id: 'clean', timeout_ms: 1000 });
    assert.deepEqual(crossProcess.body.worktree_summary, external.worktree_summary);
    writeFileSync(release, 'done');
    assert.equal((await call('swarm_wait', { member_id: 'writer' })).body.status, 'completed');
  });
});

test('Verifier Minor #3: swarm_wait mode=all caches settled entries across 300ms external polls without redundant git spawns', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitLog = join(root, '.x-swarm/git-calls.log');
  const gitBinDir = realpathSync(mkdtempSync('/tmp/x-swarm-git-spy-'));
  t.after(() => rmSync(gitBinDir, { recursive: true, force: true }));
  const spyPath = join(gitBinDir, 'git');
  writeFileSync(spyPath, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  chmodSync(spyPath, 0o755);

  await withControlMcp(t, root, { PATH: `${gitBinDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'settled-cache-test',
      dynamic: true,
      members: [
        { member_id: 'w_dead', role: 'worker', driver: 'agy', mode: 'write' },
        { member_id: 'w_ext', role: 'verifier', driver: 'agy', mode: 'readonly' },
      ],
    });
    assert.equal(init.isError, false, JSON.stringify(init.body));
    const swarmId = init.body.swarm_id as string;

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => { if (db.isOpen) db.close(); });
    const deadRt = join(root, '.x-swarm/runtime/w_dead');
    const extRt = join(root, '.x-swarm/runtime/w_ext');
    mkdirSync(deadRt, { recursive: true });
    mkdirSync(extRt, { recursive: true });

    // w_dead has a real worktree and a dead external PID -> immediately settles via summarizeWorktreeDirtyState (spawns git).
    const baseCommit = (db.prepare('SELECT base_commit FROM swarms WHERE id = ?').get(swarmId) as { base_commit: string }).base_commit;
    const wt = await createWorktree(root, swarmId, 'w_dead', baseCommit);
    const deadPid = getDeadPid();
    db.prepare("UPDATE members SET status = 'working', worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = 'w_dead'")
      .run(wt.worktreePath, wt.branchName, swarmId);
    writeFileSync(join(deadRt, 'run.pid'), JSON.stringify({
      pid: deadPid, swarm_id: swarmId, run_id: 'dead-cache-1', started_at: Date.now() - 1000, timeout_ms: 30_000,
    }));

    // w_ext is externally working for ~1050ms -> forces >=3 poll iterations at 300ms each in mode='all'.
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
    writeFileSync(join(extRt, 'run.pid'), JSON.stringify({
      pid: process.pid, swarm_id: swarmId, run_id: 'ext-cache-1', started_at: Date.now(), timeout_ms: 30_000,
    }));

    // Clear git calls accumulated during swarm_init before starting swarm_wait.
    writeFileSync(gitLog, '');

    const finishExt = (async () => {
      await delay(1050);
      writeLastRunRecord(extRt, {
        swarm_id: swarmId,
        member_id: 'w_ext',
        run_id: 'ext-cache-1',
        started_at: Date.now() - 1050,
        finished_at: Date.now(),
        timeout_ms: 30_000,
        ok: true,
        result: { status: 'completed', run_id: 'ext-cache-1', member_id: 'w_ext', driver: 'agy', text: 'EXT_DONE', durationMs: 1050 },
      });
      db.prepare("UPDATE members SET status = 'waiting' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
    })();

    const waited = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_dead', 'w_ext'],
      mode: 'all',
      timeout_ms: 5_000,
    });
    await finishExt;
    assert.equal(waited.isError, false, JSON.stringify(waited.body));
    assert.equal(waited.body.status, 'completed');
    assert.equal(waited.body.settled.find((s: any) => s.member_id === 'w_dead')?.code, 'PROCESS_EXITED');
    assert.equal(waited.body.settled.find((s: any) => s.member_id === 'w_ext')?.text, 'EXT_DONE');

    const gitCalls = readFileSync(gitLog, 'utf8').trim().split('\n').filter(Boolean);
    const statusCalls = gitCalls.filter(line => line.includes('status --porcelain'));
    assert.equal(statusCalls.length, 1, `expected w_dead git status once (cached across 300ms polls), got ${statusCalls.length}: ${JSON.stringify(gitCalls)}`);
  });
});

test('Verifier Minor #3 regression: settledCache does not poison stale last-run.json when external flush exceeds 150ms grace in mode=all', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  await withControlMcp(t, root, {}, async (call) => {
    const init = await call('swarm_init', {
      goal: 'mid-flush-settled-cache-regression',
      dynamic: true,
      members: [
        { member_id: 'w_ext', role: 'verifier', driver: 'agy', mode: 'readonly' },
        { member_id: 'w_slow', role: 'verifier', driver: 'agy', mode: 'readonly' },
      ],
    });
    assert.equal(init.isError, false, JSON.stringify(init.body));
    const swarmId = init.body.swarm_id as string;

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => { if (db.isOpen) db.close(); });
    const extRt = join(root, '.x-swarm/runtime/w_ext');
    const slowRt = join(root, '.x-swarm/runtime/w_slow');
    mkdirSync(extRt, { recursive: true });
    mkdirSync(slowRt, { recursive: true });

    // Pre-populate stale prior run in w_ext last-run.json.
    writeLastRunRecord(extRt, {
      swarm_id: swarmId,
      member_id: 'w_ext',
      run_id: 'ext-run-1',
      started_at: Date.now() - 5000,
      finished_at: Date.now() - 4000,
      timeout_ms: 30_000,
      ok: true,
      result: { status: 'completed', run_id: 'ext-run-1', member_id: 'w_ext', driver: 'agy', text: 'STALE_RUN_1', durationMs: 1000 },
    });

    // Mark both w_ext (new run ext-run-2) and w_slow (slow-run-1) externally working.
    db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id IN ('w_ext', 'w_slow')").run(swarmId);
    writeFileSync(join(extRt, 'run.pid'), JSON.stringify({
      pid: process.pid, swarm_id: swarmId, run_id: 'ext-run-2', started_at: Date.now(), timeout_ms: 30_000,
    }));
    writeFileSync(join(slowRt, 'run.pid'), JSON.stringify({
      pid: process.pid, swarm_id: swarmId, run_id: 'slow-run-1', started_at: Date.now(), timeout_ms: 30_000,
    }));

    // Flip w_ext DB status early (t=150ms), flush ext-run-2 late (t=550ms, past 150ms grace), finish w_slow at t=1100ms.
    const timeline = (async () => {
      await delay(150);
      db.prepare("UPDATE members SET status = 'waiting' WHERE swarm_id = ? AND member_id = 'w_ext'").run(swarmId);
      await delay(400);
      writeLastRunRecord(extRt, {
        swarm_id: swarmId,
        member_id: 'w_ext',
        run_id: 'ext-run-2',
        started_at: Date.now() - 550,
        finished_at: Date.now(),
        timeout_ms: 30_000,
        ok: true,
        result: { status: 'completed', run_id: 'ext-run-2', member_id: 'w_ext', driver: 'agy', text: 'FRESH_RUN_2', durationMs: 550 },
      });
      await delay(550);
      writeLastRunRecord(slowRt, {
        swarm_id: swarmId,
        member_id: 'w_slow',
        run_id: 'slow-run-1',
        started_at: Date.now() - 1100,
        finished_at: Date.now(),
        timeout_ms: 30_000,
        ok: true,
        result: { status: 'completed', run_id: 'slow-run-1', member_id: 'w_slow', driver: 'agy', text: 'SLOW_DONE', durationMs: 1100 },
      });
      db.prepare("UPDATE members SET status = 'waiting' WHERE swarm_id = ? AND member_id = 'w_slow'").run(swarmId);
    })();

    const waited = await call('swarm_wait', {
      swarm_id: swarmId,
      member_ids: ['w_ext', 'w_slow'],
      mode: 'all',
      timeout_ms: 5_000,
    });
    await timeline;
    assert.equal(waited.isError, false, JSON.stringify(waited.body));
    assert.equal(waited.body.status, 'completed');
    const extEntry = waited.body.settled.find((s: any) => s.member_id === 'w_ext');
    const slowEntry = waited.body.settled.find((s: any) => s.member_id === 'w_slow');
    assert.equal(extEntry?.run_id, 'ext-run-2');
    assert.equal(extEntry?.text, 'FRESH_RUN_2');
    assert.equal(slowEntry?.run_id, 'slow-run-1');
    assert.equal(slowEntry?.text, 'SLOW_DONE');
  });
});

test('P1-2: strict effort locking across codex, claude, and agy rejects overrides and preserves configured effort + timeout diagnostics', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const argsLog = join(root, '.x-swarm/p12-args.jsonl');
  const fakeCodex = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ bin: 'codex', argv }) + '\\n');
const prompt = argv.at(-1) ?? '';
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }));
if (prompt.includes('HOLD_SLOW')) {
  console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'CODEX_SLOW_OK' } }));
  }, 1800);
} else if (prompt.includes('HANG_TIMEOUT')) {
  console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'CODEX_OK' } }));
}
`;
  const fakeClaude = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ bin: 'claude', argv }) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-1', result: 'CLAUDE_OK' }));
`;
  const fakeAgy = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ bin: 'agy', argv }) + '\\n');
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'ag-1', status: 'SUCCESS', response: 'AGY_OK' } }));
`;
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-p12-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  for (const [name, script] of [['codex', fakeCodex], ['claude', fakeClaude], ['agy', fakeAgy]] as const) {
    const p = join(binDir, name);
    writeFileSync(p, script, { mode: 0o755 });
    chmodSync(p, 0o755);
  }

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call, listTools) => {
    // 1. tools/list must NOT advertise effort/efforts on dispatch tools.
    const tools = await listTools();
    for (const toolName of ['swarm_dispatch', 'swarm_blind_round', 'swarm_resume_feedback']) {
      const tool = tools.find(item => item.name === toolName);
      assert.ok(tool, `${toolName} must exist`);
      const props = tool.inputSchema?.properties ?? {};
      assert.equal('effort' in props, false, `${toolName} must not expose effort property`);
      assert.equal('efforts' in props, false, `${toolName} must not expose efforts property`);
    }

    const init = await call('swarm_init', {
      goal: 'strict-effort-lock-and-diagnostics',
      dynamic: true,
      members: [
        { member_id: 'codex_w', role: 'verifier', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', mode: 'readonly' },
        { member_id: 'claude_w', role: 'verifier', driver: 'claude', model: 'opus', effort: 'high', mode: 'readonly' },
        { member_id: 'agy_w', role: 'verifier', driver: 'agy', model: 'gemini-4-neon-xhigh', effort: null, mode: 'readonly' },
      ],
    });
    assert.equal(init.isError, false, JSON.stringify(init.body));
    const swarmId = init.body.swarm_id as string;

    const readLogs = () => existsSync(argsLog)
      ? readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { bin: string; argv: string[] })
      : [];

    // 2. swarm_dispatch strictly passes each member's configured effort across codex, claude, and agy without effort_override.
    const dCodex = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'codex_w',
      prompt: 'quick check codex',
      readonly: true,
    });
    assert.equal(dCodex.isError, false, JSON.stringify(dCodex.body));
    assert.equal(dCodex.body.effective_effort, 'xhigh');
    assert.equal(dCodex.body.effort_source, 'explicit');
    assert.equal(dCodex.body.effort_override, undefined);
    assert.equal(dCodex.body.model, 'gpt-6.3-astra');
    assert.ok(typeof dCodex.body.elapsed_ms === 'number');
    assert.ok(typeof dCodex.body.timing?.driver_ms === 'number');
    assert.ok(typeof dCodex.body.timing?.setup_ms === 'number');
    assert.ok(typeof dCodex.body.timing?.first_output_ms === 'number');
    assert.ok(dCodex.body.timing.stdout_bytes > 0);
    assert.ok(readLogs().at(-1)!.argv.includes('model_reasoning_effort="xhigh"'));

    const dClaude = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'claude_w',
      prompt: 'quick check claude',
      readonly: true,
    });
    assert.equal(dClaude.isError, false, JSON.stringify(dClaude.body));
    assert.equal(dClaude.body.effective_effort, 'high');
    assert.equal(dClaude.body.effort_source, 'explicit');
    assert.equal(dClaude.body.effort_override, undefined);
    const claudeArgv = readLogs().at(-1)!.argv;
    assert.equal(claudeArgv[claudeArgv.indexOf('--effort') + 1], 'high');

    const dAgy = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'agy_w',
      prompt: 'quick check agy',
      readonly: true,
    });
    assert.equal(dAgy.isError, false, JSON.stringify(dAgy.body));
    assert.equal(dAgy.body.effective_effort, 'xhigh');
    assert.equal(dAgy.body.effort_source, 'embedded');
    assert.equal(dAgy.body.timing.timeout_ms, 300_000);
    assert.equal(dAgy.body.effort_override, undefined);
    const agyArgv = readLogs().at(-1)!.argv;
    assert.equal(agyArgv[agyArgv.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
    assert.equal(agyArgv.includes('--effort'), false);

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    t.after(() => { if (db.isOpen) db.close(); });
    assert.equal(getMember(db, swarmId, 'codex_w').effort, 'xhigh', 'DB configured effort must remain locked');
    assert.equal(getMember(db, swarmId, 'claude_w').effort, 'high');
    assert.equal(getMember(db, swarmId, 'agy_w').effort, null);

    // 3. Reject any effort/efforts override on swarm_dispatch, swarm_blind_round, and swarm_resume_feedback with 0 spawns and 0 board writes.
    const beforeReject = readLogs().length;
    const fbCountBefore = Number(db.prepare("SELECT COUNT(*) n FROM board_events WHERE swarm_id = ? AND event_type = 'user_feedback'").get(swarmId)?.n ?? 0);

    for (const badReq of [
      { tool: 'swarm_dispatch', args: { swarm_id: swarmId, member_id: 'codex_w', prompt: 'x', effort: 'medium', readonly: true } },
      { tool: 'swarm_dispatch', args: { swarm_id: swarmId, member_id: 'codex_w', prompt: 'x', effort: null, readonly: true } },
      { tool: 'swarm_dispatch', args: { swarm_id: swarmId, member_id: 'claude_w', prompt: 'x', effort: 'low', readonly: true } },
      { tool: 'swarm_blind_round', args: { swarm_id: swarmId, blind_group: 'g-bad', prompts: { codex_w: 'a', claude_w: 'b' }, effort: 'medium' } },
      { tool: 'swarm_blind_round', args: { swarm_id: swarmId, blind_group: 'g-bad-map', prompts: { codex_w: 'a', claude_w: 'b' }, efforts: { codex_w: 'low' } } },
      { tool: 'swarm_resume_feedback', args: { swarm_id: swarmId, member_ids: ['codex_w', 'claude_w'], summary: 's', user_verbatim: 'u', effort: 'medium' } },
      { tool: 'swarm_resume_feedback', args: { swarm_id: swarmId, member_ids: ['codex_w', 'claude_w'], summary: 's', user_verbatim: 'u', efforts: { codex_w: 'low', claude_w: 'medium' } } },
    ]) {
      const rejected = await call(badReq.tool, badReq.args);
      assert.equal(rejected.isError, true, `${badReq.tool} must reject effort overrides`);
      assert.equal(rejected.body.code, 'INVALID_ARGUMENT');
    }
    assert.equal(readLogs().length, beforeReject, 'rejected overrides must spawn 0 drivers');
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) n FROM board_events WHERE swarm_id = ? AND event_type = 'user_feedback'").get(swarmId)?.n ?? 0),
      fbCountBefore,
      'rejected swarm_resume_feedback must write 0 user_feedback events',
    );

    // 4. While codex_w is working, swarm_status surfaces locked effort and effective_effort without effort_override/active_effort.
    const started = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'codex_w',
      prompt: 'HOLD_SLOW',
      readonly: true,
      wait_ms: 1_000,
    });
    assert.equal(started.body.status, 'working');
    assert.equal(started.body.effective_effort, 'xhigh');
    assert.equal(started.body.effort_override, undefined);
    assert.ok(typeof started.body.remaining_timeout_ms === 'number');

    const liveStatus = await call('swarm_status', { swarm_id: swarmId });
    const liveCodex = liveStatus.body.members.find((m: any) => m.member_id === 'codex_w');
    assert.equal(liveCodex.effort, 'xhigh');
    assert.equal(liveCodex.effective_effort, 'xhigh');
    assert.equal(liveCodex.active_effort, undefined);
    assert.equal(liveCodex.effort_override, undefined);

    await call('swarm_wait', { swarm_id: swarmId, member_id: 'codex_w', timeout_ms: 10_000 });

    // 5. swarm_blind_round and swarm_resume_feedback strictly preserve every member's configured effort across all drivers.
    const logsBeforeBlind = readLogs().length;
    const okBlind = await call('swarm_blind_round', {
      swarm_id: swarmId,
      blind_group: 'g-ok',
      prompts: { codex_w: 'a', claude_w: 'b', agy_w: 'c' },
    });
    assert.equal(okBlind.isError, false, JSON.stringify(okBlind.body));
    assert.deepEqual(okBlind.body.results.map((r: { timing: { timeout_ms: number } }) => r.timing.timeout_ms), [300_000, 150_000, 300_000]);
    assert.deepEqual(okBlind.body.missing_members, ['codex_w', 'claude_w', 'agy_w']);
    const blindLogs = readLogs().slice(logsBeforeBlind);
    const blindCodex = blindLogs.find(e => e.bin === 'codex')!;
    const blindClaude = blindLogs.find(e => e.bin === 'claude')!;
    const blindAgy = blindLogs.find(e => e.bin === 'agy')!;
    assert.ok(blindCodex.argv.includes('model_reasoning_effort="xhigh"'));
    assert.equal(blindClaude.argv[blindClaude.argv.indexOf('--effort') + 1], 'high');
    assert.equal(blindAgy.argv[blindAgy.argv.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
    assert.equal(blindAgy.argv.includes('--effort'), false);

    const logsBeforeFb = readLogs().length;
    const okFb = await call('swarm_resume_feedback', {
      swarm_id: swarmId,
      member_ids: ['codex_w', 'claude_w', 'agy_w'],
      summary: 'summary',
      user_verbatim: 'verbatim',
    });
    assert.equal(okFb.isError, false, JSON.stringify(okFb.body));
    assert.deepEqual(okFb.body.map((r: { timing: { timeout_ms: number } }) => r.timing.timeout_ms), [300_000, 150_000, 300_000]);
    const fbLogs = readLogs().slice(logsBeforeFb);
    const fbCodex = fbLogs.find(e => e.bin === 'codex')!;
    const fbClaude = fbLogs.find(e => e.bin === 'claude')!;
    const fbAgy = fbLogs.find(e => e.bin === 'agy')!;
    assert.ok(fbCodex.argv.includes('resume'));
    assert.ok(fbCodex.argv.includes('model_reasoning_effort="xhigh"'));
    assert.ok(fbClaude.argv.includes('--resume'));
    assert.equal(fbClaude.argv[fbClaude.argv.indexOf('--effort') + 1], 'high');
    assert.ok(fbAgy.argv.includes('--conversation'));
    assert.equal(fbAgy.argv[fbAgy.argv.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
    assert.equal(fbAgy.argv.includes('--effort'), false);

    // 6. DRIVER_TIMEOUT diagnostics preserve last_activity, effective_effort, timing breakdown, and non-downgrade timeout hint.
    const timedOut = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'codex_w',
      prompt: 'HANG_TIMEOUT',
      readonly: true,
      timeout_ms: 5_000,
    });
    assert.equal(timedOut.isError, true);
    assert.equal(timedOut.body.code, 'DRIVER_TIMEOUT');
    const det = timedOut.body.details;
    assert.equal(det.effective_effort, 'xhigh');
    assert.equal(det.effort_source, 'explicit');
    assert.equal(det.effort_override, undefined);
    assert.equal(det.timeout_ms, 5_000);
    assert.equal(det.last_activity?.text, 'Running npm test');
    assert.equal(det.last_activity?.kind, 'tool');
    assert.ok(typeof det.timing?.total_ms === 'number' && det.timing.total_ms >= 5_000);
    assert.ok(typeof det.timing?.setup_ms === 'number');
    assert.ok(typeof det.timing?.driver_ms === 'number');
    assert.ok(typeof det.timing?.first_output_ms === 'number');
    assert.equal(det.timing.timeout_ms, 5_000);
    assert.match(det.hint, /effective_effort="xhigh".*timeout_ms.*do not downgrade/i);
    assert.doesNotMatch(det.hint, /"medium"|lower per-dispatch effort/i);
  });
});

test('P2-1: runner injects V1/V2 verifier contract preamble only for fresh non-blind verifier dispatches', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const promptLog = join(root, '.x-swarm/verifier-prompts.jsonl');
  const fakeClaude = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const prompt = argv.at(-1) ?? '';
appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ prompt, resumed: argv.includes('--resume') }) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'v-sess', result: 'OK' }));
`;
  const binDir = makeFakeBin(t, 'claude', fakeClaude);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call) => {
    const init = await call('swarm_init', {
      goal: 'verifier-preamble-check',
      dynamic: true,
      members: [
        { member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' },
        { member_id: 'v2', role: 'verifier', driver: 'claude', mode: 'verify' },
        { member_id: 'w1', role: 'worker', driver: 'claude', mode: 'write' },
      ],
    });
    const swarmId = init.body.swarm_id as string;

    // 1. Fresh V1 readonly -> V1 contract preamble injected.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'v1', prompt: 'AUDIT_V1', readonly: true });
    // 2. Fresh V2 verify -> V2 contract preamble injected.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'v2', prompt: 'VERIFY_V2' });
    // 3. Resumed V1 -> NO preamble injected.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'v1', prompt: 'FOLLOWUP_V1', readonly: true, resume: true });
    // 4. Blind round on verifiers -> NO preamble injected.
    await call('swarm_blind_round', { swarm_id: swarmId, blind_group: 'bg', prompts: { v1: 'BLIND_V1', v2: 'BLIND_V2' } });
    // 5. Worker (readonly) -> NO preamble injected.
    await call('swarm_dispatch', { swarm_id: swarmId, member_id: 'w1', prompt: 'WORKER_PLAN', readonly: true });

    const records = readFileSync(promptLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { prompt: string; resumed: boolean });
    assert.equal(records.length, 6);

    const v1Fresh = records.find(r => r.prompt.includes('AUDIT_V1'))!;
    assert.match(v1Fresh.prompt, /^\[x-swarm verifier contract · V1 readonly\]/);
    assert.match(v1Fresh.prompt, /Critical\/Blocking/);
    assert.match(v1Fresh.prompt, /cast_verdict/);

    const v2Fresh = records.find(r => r.prompt.includes('VERIFY_V2'))!;
    assert.match(v2Fresh.prompt, /^\[x-swarm verifier contract · V2 verify\]/);
    assert.match(v2Fresh.prompt, /Suggestion\/Minor/);
    assert.match(v2Fresh.prompt, /do NOT block approval/);

    const v1Resume = records.find(r => r.prompt.includes('FOLLOWUP_V1'))!;
    assert.equal(v1Resume.resumed, true);
    assert.doesNotMatch(v1Resume.prompt, /\[x-swarm verifier contract/);

    const blindRecs = records.filter(r => r.prompt.includes('BLIND_V'));
    assert.equal(blindRecs.length, 2);
    for (const r of blindRecs) assert.doesNotMatch(r.prompt, /\[x-swarm verifier contract/);

    const workerRec = records.find(r => r.prompt.includes('WORKER_PLAN'))!;
    assert.doesNotMatch(workerRec.prompt, /\[x-swarm verifier contract/);
  });
});

test('swarm_wake_mentions uses the approved mode; recursive dispatch propagates only explicit timeout_ms', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const budgetLog = join(root, '.x-swarm/writer-budget');
  const binDir = makeFakeBin(t, 'claude', `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
import { openBoardDb } from '${new URL('../src/db/board.ts', import.meta.url).href}';
import { callTool } from '${new URL('../src/mcp/tools.ts', import.meta.url).href}';
const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
const env = config.mcpServers.x_swarm.env;
const callerId = env.X_SWARM_MEMBER_ID;
if (callerId === 'sender') {
  const db = openBoardDb(env.X_SWARM_DB_PATH);
  await callTool({ db, swarmId: env.X_SWARM_SWARM_ID, callerId }, 'board_post', { content: '@writer review' });
  db.close();
}
if (callerId === 'writer') {
  const meta = JSON.parse(readFileSync(env.X_SWARM_REPO_ROOT + '/.x-swarm/runtime/writer/run.pid', 'utf8'));
  writeFileSync(${JSON.stringify(budgetLog)}, JSON.stringify(meta));
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: callerId, result: 'ok' }));
`);
  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH}` }, async call => {
    await call('swarm_init', {
      goal: 'mention budgets', dynamic: true,
      members: [
        { member_id: 'sender', role: 'verifier', driver: 'claude', mode: 'readonly', effort: 'high' },
        { member_id: 'writer', role: 'worker', driver: 'claude', mode: 'write', effort: 'xhigh' },
      ],
    });
    const post = await call('board_post', { content: '@writer review' });
    const event_id = post.body.event_id;
    const pre = await call('swarm_wake_mentions', { event_id });
    assert.equal(pre.isError, false, JSON.stringify(pre.body));
    assert.equal(pre.body.woken[0].timing.timeout_ms, 300_000);
    await call('cast_verdict', {
      stage: 'PRE_AUDIT', round: 1, target_member_id: 'writer', verdict: 'APPROVE', reason: 'ready', finding_ref: 'pre',
    });
    for (const timeout_ms of [undefined, 23_456]) {
      const woken = await call('swarm_wake_mentions', { event_id, timeout_ms });
      assert.equal(woken.body.woken[0].timing.timeout_ms, timeout_ms ?? 600_000);
      rmSync(budgetLog);
      const sent = await call('swarm_dispatch', { member_id: 'sender', prompt: 'post', wake_mentions: true, timeout_ms });
      assert.equal(sent.body.timing.timeout_ms, timeout_ms ?? 150_000);
      const writer = JSON.parse(readFileSync(budgetLog, 'utf8'));
      assert.equal(writer.timeout_ms, timeout_ms ?? 600_000);
      assert.equal(writer.effective_effort, 'xhigh');
    }
  });
});

test('Item #4b: timeout_ms supports 5000-900000, defaults by effort and mode, and DRIVER_TIMEOUT returns recommended_resume', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  const fakeCodex = `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const cdIdx = argv.indexOf('-C');
const targetDir = cdIdx >= 0 ? argv[cdIdx + 1] : process.cwd();
const prompt = argv.at(-1) ?? '';
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-4b-1' }));
if (prompt.includes('HANG_WRITE')) {
  writeFileSync(join(targetDir, 'partial.ts'), 'export const partial = 1;\\n');
  console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }));
  setInterval(() => {}, 1000);
} else if (prompt.includes('HANG_RO')) {
  console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'OK_4B' } }));
}
`;
  const binDir = makeFakeBin(t, 'codex', fakeCodex);

  await withControlMcp(t, root, { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }, async (call, listTools) => {
    // 1. Schemas & descriptions expose 5000–900000 and both timeout tiers.
    const tools = await listTools();
    for (const toolName of ['swarm_dispatch', 'swarm_blind_round', 'swarm_resume_feedback', 'swarm_wake_mentions']) {
      const tool = tools.find(item => item.name === toolName);
      assert.ok(tool, `${toolName} must exist`);
      assert.equal(tool.inputSchema.properties.timeout_ms.minimum, 5_000);
      assert.equal(tool.inputSchema.properties.timeout_ms.maximum, 900_000);
      assert.match(tool.description, /5000.*900000/);
      assert.match(tool.description, /300000/);
      assert.match(tool.description, /150000/);
      assert.match(tool.description, /xhigh.*600000.*300000/);
    }

    const init = await call('swarm_init', {
      goal: 'item-4b-timeouts-and-resume',
      dynamic: true,
      members: [
        { member_id: 'w_write', role: 'worker', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', mode: 'write' },
        { member_id: 'w_high', role: 'worker', driver: 'codex', effort: 'high', mode: 'write' },
        { member_id: 'v_ro', role: 'verifier', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', mode: 'readonly' },
      ],
    });
    assert.equal(init.isError, false, JSON.stringify(init.body));
    const swarmId = init.body.swarm_id as string;

    await call('cast_verdict', {
      swarm_id: swarmId, stage: 'PRE_AUDIT', round: 1,
      target_member_id: 'coordinator', verdict: 'APPROVE', reason: 'ready', finding_ref: 'pre:1',
    });

    // 2. timeout_ms=900_001 is rejected; timeout_ms=900_000 is accepted.
    const overMax = await call('swarm_dispatch', {
      swarm_id: swarmId, member_id: 'v_ro', prompt: 'too high', readonly: true, timeout_ms: 900_001,
    });
    assert.equal(overMax.isError, true);
    assert.equal(overMax.body.code, 'INVALID_ARGUMENT');

    const atMax = await call('swarm_dispatch', {
      swarm_id: swarmId, member_id: 'v_ro', prompt: 'max timeout ok', readonly: true, timeout_ms: 900_000,
    });
    assert.equal(atMax.isError, false, JSON.stringify(atMax.body));
    assert.equal(atMax.body.timing.timeout_ms, 900_000);

    // 3. xhigh doubles the default for both write and readonly, including readonly overrides.
    const writeDefault = await call('swarm_dispatch', {
      swarm_id: swarmId, member_id: 'w_write', prompt: 'default write timeout',
    });
    assert.equal(writeDefault.isError, false, JSON.stringify(writeDefault.body));
    assert.equal(writeDefault.body.timing.timeout_ms, 600_000);

    const writeAsReadonly = await call('swarm_dispatch', {
      swarm_id: swarmId, member_id: 'w_write', prompt: 'readonly on write worker', readonly: true,
    });
    assert.equal(writeAsReadonly.isError, false, JSON.stringify(writeAsReadonly.body));
    assert.equal(writeAsReadonly.body.timing.timeout_ms, 300_000);

    const roDefault = await call('swarm_dispatch', {
      swarm_id: swarmId, member_id: 'v_ro', prompt: 'default ro timeout', readonly: true,
    });
    assert.equal(roDefault.isError, false, JSON.stringify(roDefault.body));
    assert.equal(roDefault.body.timing.timeout_ms, 300_000);
    for (const readonly of [true, false]) {
      const high = await call('swarm_dispatch', { member_id: 'w_high', prompt: 'default high', readonly });
      assert.equal(high.body.timing.timeout_ms, readonly ? 150_000 : 300_000);
    }
    for (const timeout_ms of [undefined, 12_345]) {
      const feedback = await call('swarm_resume_feedback', {
        member_ids: ['w_write', 'w_high'], summary: 'review', user_verbatim: 'continue', timeout_ms,
      });
      assert.equal(feedback.body[0].timing.timeout_ms, timeout_ms ?? 600_000);
      assert.equal(feedback.body[1].timing.timeout_ms, timeout_ms ?? 300_000);
    }

    // 4. Write-mode DRIVER_TIMEOUT includes worktree_summary, non-downgrade xhigh hint, and recommended_resume.
    const timedOutWrite = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'w_write',
      prompt: 'HANG_WRITE',
      timeout_ms: 5_000,
      keepWorktree: true,
    });
    assert.equal(timedOutWrite.isError, true);
    assert.equal(timedOutWrite.body.code, 'DRIVER_TIMEOUT');
    const wDet = timedOutWrite.body.details;
    assert.equal(wDet.can_resume, true);
    assert.equal(wDet.worktree_summary?.clean, false);
    assert.equal(wDet.worktree_summary?.untracked, 1);
    assert.deepEqual(wDet.recommended_resume, {
      tool: 'swarm_dispatch',
      arguments: {
        swarm_id: swarmId,
        member_id: 'w_write',
        resume: true,
        keepWorktree: true,
        timeout_ms: 125_000,
      },
      effort_locked: true,
    });
    assert.match(wDet.hint, /effective_effort="xhigh".*timeout_ms.*do not downgrade/i);
    assert.doesNotMatch(wDet.hint, /"medium"|lower per-dispatch effort/i);

    // 5. Readonly DRIVER_TIMEOUT preserves readonly, stage, round, target_member_id, record_on_board and omits keepWorktree in recommended_resume.
    const timedOutRo = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'v_ro',
      prompt: 'HANG_RO',
      readonly: true,
      target_member_id: 'w_write',
      stage: 'FINAL_AUDIT',
      round: 2,
      record_on_board: false,
      timeout_ms: 5_000,
    });
    assert.equal(timedOutRo.isError, true);
    assert.equal(timedOutRo.body.code, 'DRIVER_TIMEOUT');
    assert.deepEqual(timedOutRo.body.details.recommended_resume, {
      tool: 'swarm_dispatch',
      arguments: {
        swarm_id: swarmId,
        member_id: 'v_ro',
        resume: true,
        readonly: true,
        target_member_id: 'w_write',
        stage: 'FINAL_AUDIT',
        round: 2,
        record_on_board: false,
        timeout_ms: 125_000,
      },
      effort_locked: true,
    });

    // 6. Write member dispatched with readonly: true also preserves readonly and omits keepWorktree even though a worktree exists.
    const timedOutWriteRo = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'w_write',
      prompt: 'HANG_RO',
      readonly: true,
      timeout_ms: 5_000,
    });
    assert.equal(timedOutWriteRo.isError, true);
    assert.equal(timedOutWriteRo.body.code, 'DRIVER_TIMEOUT');
    assert.deepEqual(timedOutWriteRo.body.details.recommended_resume, {
      tool: 'swarm_dispatch',
      arguments: {
        swarm_id: swarmId,
        member_id: 'w_write',
        resume: true,
        readonly: true,
        timeout_ms: 125_000,
      },
      effort_locked: true,
    });

    const cleanDb = openBoardDb(join(root, '.x-swarm/board.db'));
    try {
      await cleanupSwarmWorktrees(cleanDb, swarmId);
      await assertClean(root);
    } finally {
      cleanDb.close();
    }
  });
});
