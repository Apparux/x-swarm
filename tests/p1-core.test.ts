import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { assertClean, createMcpClient, git, initRepo, trackChildren } from './helpers.ts';
import {
  addMember, appendEvent, BoardError, extractMentions, getMember, getSwarm, openBoardDb, removeMember,
} from '../src/db/board.ts';
import { parseCodex } from '../src/drivers/codex.ts';
import { getDriver } from '../src/drivers/index.ts';
import { capRawOutput, MCP_DISPATCH_TIMEOUT_MS, RAW_STDOUT_LIMIT, resolveDefaultTimeoutMs, spawnCli } from '../src/drivers/spawn.ts';
import { DriverError } from '../src/drivers/types.ts';
import { callTool } from '../src/mcp/tools.ts';
import { runCoordinatorCli } from '../src/orchestrator/coordinator.ts';
import { cleanupSwarmWorktrees, dispatchMember, initSwarm, wakeMentionedMembers } from '../src/orchestrator/runner.ts';
import { cleanupWorktree, createWorktree } from '../src/orchestrator/worktree.ts';
import { readDiffs } from '../src/sidecar/snapshot.ts';

function tmpRepo(t: TestContext, prefix = '/tmp/x-swarm-p1-') {
  const root = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-p1-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

function prependPath(t: TestContext, binDir: string) {
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
  t.after(() => { process.env.PATH = prevPath; });
}

function stopHook(payload: object) {
  const child = spawnSync(process.execPath, ['hooks/stop-audit-check.mjs'], {
    input: JSON.stringify({ terminationReason: 'NO_TOOL_CALL', ...payload }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(child.stdout, JSON.stringify(result) + '\n');
  if (result.decision !== 'continue') assert.deepEqual(result, { decision: 'allow' });
  return { ...result, stderr: child.stderr };
}

test('P1 #1: removeMember blocks unrevealed blind drafts and addMember forbids member_id reuse within a swarm', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  const swarm1 = await initSwarm(db, root, 'blind-identity-guard', {
    dynamic: true,
    members: [
      { member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' },
      { member_id: 'v2', role: 'verifier', driver: 'claude', mode: 'readonly' },
    ],
  });
  const coordCtx = { db, swarmId: swarm1, callerId: 'coordinator' };

  await callTool({ db, swarmId: swarm1, callerId: 'v1' }, 'blind_submit', { content: 'secret draft v1', blind_group: 'g' });

  assert.throws(
    () => removeMember(coordCtx, 'v1'),
    err => err instanceof BoardError && err.code === 'BLIND_PENDING',
  );
  assert.equal(getMember(db, swarm1, 'v1').member_id, 'v1');

  await callTool({ db, swarmId: swarm1, callerId: 'v2' }, 'blind_submit', { content: 'secret draft v2', blind_group: 'g' });
  await callTool(coordCtx, 'blind_reveal', { blind_group: 'g', expected_members: ['v1', 'v2'] });

  assert.deepEqual(removeMember(coordCtx, 'v1'), { removed: true, member_id: 'v1' });
  assert.throws(
    () => addMember(coordCtx, { member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' }),
    err => err instanceof BoardError && err.code === 'MEMBER_ID_REUSED',
  );

  // Silent member (never posted any event) cannot be re-added after removal either.
  addMember(coordCtx, { member_id: 'w9', role: 'worker', driver: 'claude', mode: 'write' });
  assert.deepEqual(removeMember(coordCtx, 'w9'), { removed: true, member_id: 'w9' });
  assert.throws(
    () => addMember(coordCtx, { member_id: 'w9', role: 'worker', driver: 'claude', mode: 'write' }),
    err => err instanceof BoardError && err.code === 'MEMBER_ID_REUSED',
  );

  // Fresh id succeeds in same swarm; v1 can be used in a brand new swarm.
  const fresh = addMember(coordCtx, { member_id: 'v3', role: 'verifier', driver: 'claude', mode: 'readonly' });
  assert.equal(fresh.member_id, 'v3');

  db.prepare("UPDATE swarms SET status = 'COMPLETED' WHERE id = ?").run(swarm1);
  const swarm2 = await initSwarm(db, root, 'second-swarm', { dynamic: true });
  const reusedInNewSwarm = addMember(
    { db, swarmId: swarm2, callerId: 'coordinator' },
    { member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' },
  );
  assert.equal(reusedInNewSwarm.member_id, 'v1');
});

test('P1 #2: extractMentions strips code blocks/inline code and wakeMentionedMembers skips MEMBER_BUSY targets', { timeout: 30000 }, async t => {
  const ids = ['coordinator', 'worker_a', 'worker_b', 'v1', 'v2'];
  assert.deepEqual(
    extractMentions('```\n@worker_b\n```\n`@v2` 请 @worker_a', ids),
    ['worker_a'],
  );
  assert.deepEqual(
    extractMentions('```ts\n@Decorator\n// @worker_a\n```\n执行 `@worker_b` 后联系@v1和`@v2`', ids),
    ['v1'],
  );

  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  const s1 = await initSwarm(db, root, 'mentions-s1', {
    dynamic: true,
    members: [
      { member_id: 'w1', role: 'verifier', driver: 'claude', mode: 'readonly' },
      { member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' },
    ],
  });

  // Message whose only mention is inside a fenced block wakes nobody.
  const codeOnly = appendEvent({ db, swarmId: s1, callerId: 'coordinator' }, 'message', {
    content: '```js\n// @v1 should not be woken\n```',
  });
  assert.deepEqual(await wakeMentionedMembers(db, s1, Number(codeOnly.event_id)), []);

  // Simulate another process holding shared runtime slot for v1 in another ACTIVE swarm S2 (no run.pid).
  const s2 = await initSwarm(db, root, 'mentions-s2', {
    dynamic: true,
    allowMultipleActive: true,
    members: [{ member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' }],
  });
  db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'v1'").run(s2);

  // Fake claude for w1 calls its bound member MCP server to post '@v1 请复核', then exits cleanly.
  const script = `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfg = JSON.parse(readFileSync(process.argv[mcpIdx + 1], 'utf8'));
const srv = cfg.mcpServers.x_swarm;
const reqs = [
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_post', arguments: { content: '@v1 请复核' } } }),
].join('\\n') + '\\n';
const out = spawnSync(srv.command, srv.args, { input: reqs, encoding: 'utf8', env: { ...process.env, ...srv.env } });
if (out.status !== 0) process.exit(2);
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'w1-s1', result: 'POSTED_OK' }));
`;
  const binDir = makeFakeBin(t, 'claude', script);
  prependPath(t, binDir);

  const res = await dispatchMember(db, s1, 'w1', 'go', { readonly: true, wakeMentions: true, timeoutMs: 20000 });
  assert.equal(res.text, 'POSTED_OK');
  assert.equal(getMember(db, s1, 'v1').status, 'waiting');

  const posted = db.prepare("SELECT id FROM board_events WHERE swarm_id = ? AND sender_id = 'w1' AND event_type = 'message' ORDER BY id DESC LIMIT 1").get(s1);
  assert.ok(posted);
  assert.deepEqual(await wakeMentionedMembers(db, s1, Number(posted.id)), []);
});

test('P1 #3: verify-guard records workspace modification even on non-zero exit or timeout without swallowing DriverError', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  const swarmId = await initSwarm(db, root, 'verify-guard-fail', {
    dynamic: true,
    members: [
      { member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' },
      { member_id: 'v2', role: 'verifier', driver: 'claude', mode: 'verify' },
    ],
  });
  const baseCommit = (await git(root, 'rev-parse', 'HEAD')).trim();
  const wt = await createWorktree(root, swarmId, 'worker_a', baseCommit);
  db.prepare('UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?')
    .run(wt.worktreePath, wt.branchName, swarmId, 'worker_a');

  const countGuardEvents = () => Number(
    db.prepare(`SELECT COUNT(*) AS n FROM board_events
      WHERE swarm_id = ? AND sender_id = 'v2' AND event_type = 'message'
        AND json_extract(payload_json, '$.metadata.action') = 'verify_workspace_modified'`).get(swarmId)?.n ?? 0,
  );

  try {
    // (a) Non-zero exit after modifying target worktree.
    const binExit = makeFakeBin(t, 'claude', '#!/bin/sh\necho x > leak.txt\nexit 3\n');
    const prevPath = process.env.PATH;
    process.env.PATH = `${binExit}${delimiter}${prevPath ?? ''}`;
    try {
      await assert.rejects(
        dispatchMember(db, swarmId, 'v2', 'run tests', { targetMemberId: 'worker_a', timeoutMs: 20000 }),
        err => {
          assert.ok(err instanceof DriverError, `expected DriverError, got ${err}`);
          assert.ok(!(err instanceof AggregateError));
          assert.equal(err.exitCode, 3);
          return true;
        },
      );
    } finally {
      process.env.PATH = prevPath;
    }
    assert.equal(countGuardEvents(), 1);
    assert.equal(getMember(db, swarmId, 'v2').status, 'error');

    // (b) Timeout after modifying target worktree.
    const binTimeout = makeFakeBin(t, 'claude', '#!/bin/sh\necho y > leak2.txt\nsleep 30\n');
    process.env.PATH = `${binTimeout}${delimiter}${prevPath ?? ''}`;
    try {
      await assert.rejects(
        dispatchMember(db, swarmId, 'v2', 'run slow tests', { targetMemberId: 'worker_a', timeoutMs: 800 }),
        err => {
          assert.ok(err instanceof DriverError, `expected DriverError, got ${err}`);
          assert.equal(err.timedOut, true);
          return true;
        },
      );
    } finally {
      process.env.PATH = prevPath;
    }
    assert.equal(countGuardEvents(), 2);
    assert.equal(getMember(db, swarmId, 'v2').status, 'error');
  } finally {
    await cleanupSwarmWorktrees(db, swarmId);
    await assertClean(root);
  }
});

test('P1 #4: coordinator CLI updates model/effort without --driver, preserves cold resume, and blocks HALTED/COMPLETED mutations', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  const swarmId = await initSwarm(db, root, 'coord-guard', { dynamic: true });
  db.prepare("UPDATE members SET driver = 'claude', model = NULL, effort = NULL WHERE swarm_id = ? AND member_id = 'coordinator'")
    .run(swarmId);

  const argsLog = join(root, '.x-swarm/coord-args.jsonl');
  const script = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(argv) + '\\n');
const idx = argv.indexOf('--resume');
const sid = idx >= 0 ? argv[idx + 1] : 'coord-s1';
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'OK' }));
`;
  const binDir = makeFakeBin(t, 'claude', script);
  prependPath(t, binDir);

  const first = await runCoordinatorCli({
    repoRoot: root,
    swarmId,
    model: 'm-test',
    effort: 'high',
    resume: true,
    timeoutMs: 20000,
  });
  assert.equal(first.sessionId, 'coord-s1');

  const callsAfter1 = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
  assert.equal(callsAfter1.length, 1);
  assert.equal(callsAfter1[0][callsAfter1[0].indexOf('--model') + 1], 'm-test');
  assert.equal(callsAfter1[0][callsAfter1[0].indexOf('--effort') + 1], 'high');
  assert.ok(!callsAfter1[0].includes('--resume'));

  const coord = getMember(db, swarmId, 'coordinator');
  assert.equal(coord.driver, 'claude');
  assert.equal(coord.model, 'm-test');
  assert.equal(coord.effort, 'high');
  assert.equal(coord.session_id, 'coord-s1');
  const switchCount = () => Number(
    db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE swarm_id = ? AND event_type = 'member_switched'").get(swarmId)?.n ?? 0,
  );
  assert.equal(switchCount(), 1);

  // Second call with resume=true resumes saved session_id.
  const second = await runCoordinatorCli({
    repoRoot: root,
    swarmId,
    resume: true,
    instruction: 'continue',
    timeoutMs: 20000,
  });
  assert.equal(second.sessionId, 'coord-s1');
  const callsAfter2 = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
  assert.equal(callsAfter2.length, 2);
  assert.equal(callsAfter2[1][callsAfter2[1].indexOf('--resume') + 1], 'coord-s1');

  // HALTED swarm cannot be mutated via --model / --effort.
  db.prepare("UPDATE swarms SET status = 'HALTED', halted_reason = 'three rounds' WHERE id = ?").run(swarmId);
  await assert.rejects(
    runCoordinatorCli({ repoRoot: root, swarmId, model: 'other', timeoutMs: 20000 }),
    err => err instanceof BoardError && err.code === 'SWARM_HALTED',
  );
  assert.equal(getMember(db, swarmId, 'coordinator').model, 'm-test');
  assert.equal(switchCount(), 1);

  // COMPLETED swarm rejects mutations with SWARM_INACTIVE.
  db.prepare("UPDATE swarms SET status = 'COMPLETED' WHERE id = ?").run(swarmId);
  await assert.rejects(
    runCoordinatorCli({ repoRoot: root, swarmId, effort: 'low', timeoutMs: 20000 }),
    err => err instanceof BoardError && err.code === 'SWARM_INACTIVE',
  );
  assert.equal(getMember(db, swarmId, 'coordinator').effort, 'high');
  assert.equal(switchCount(), 1);
});

test('P1 #5: spawnCli exit grace reaps stdio-inheriting grandchildren and capRawOutput preserves stream-json head/tail frames', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);

  // (a) Detached spawnCli reaps grandchild holding stdout after parent exits.
  const t0 = performance.now();
  const detachedOut = await spawnCli('sh', ['-c', 'sleep 30 & echo $!; echo done'], root, 20000);
  const elapsedDetached = performance.now() - t0;
  assert.equal(detachedOut.exitCode, 0);
  assert.ok(elapsedDetached < 5000, `expected <5s, took ${elapsedDetached}ms`);
  const sleepPidA = Number(detachedOut.rawStdout.trim().split('\n')[0]);
  assert.ok(sleepPidA > 0);
  assert.throws(() => process.kill(sleepPidA, 0), { code: 'ESRCH' });

  // (b) Non-detached spawnCli still resolves quickly after exit grace destroys pipes.
  const t1 = performance.now();
  let sleepPidB = 0;
  try {
    const attachedOut = await spawnCli('sh', ['-c', 'sleep 30 & echo $!; echo done'], root, 20000, process.env, false);
    const elapsedAttached = performance.now() - t1;
    assert.equal(attachedOut.exitCode, 0);
    assert.ok(elapsedAttached < 5000, `expected <5s, took ${elapsedAttached}ms`);
    sleepPidB = Number(attachedOut.rawStdout.trim().split('\n')[0]);
    assert.ok(sleepPidB > 0);
  } finally {
    if (sleepPidB > 0) {
      try { process.kill(sleepPidB, 'SIGKILL'); } catch { /* already dead */ }
    }
  }

  // (c) dispatchMember succeeds quickly when fake claude leaves a grandchild holding stdout.
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'grandchild-dispatch', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'verifier', driver: 'claude', mode: 'readonly' }],
  });
  const binGc = makeFakeBin(t, 'claude', [
    '#!/bin/sh',
    'sleep 30 &',
    'echo \'{"type":"result","subtype":"success","is_error":false,"session_id":"s-gc","result":"FAST"}\'',
  ].join('\n') + '\n');
  const prevPath = process.env.PATH;
  process.env.PATH = `${binGc}${delimiter}${prevPath ?? ''}`;
  try {
    const t2 = performance.now();
    const res = await dispatchMember(db, swarmId, 'w1', 'ping', { readonly: true, timeoutMs: 20000 });
    assert.ok(performance.now() - t2 < 5000);
    assert.equal(res.text, 'FAST');
    assert.equal(res.sessionId, 's-gc');
  } finally {
    process.env.PATH = prevPath;
  }

  // (d) capRawOutput unit test preserves valid JSONL lines, codex thread.started head and final_answer tail.
  const codexLines = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th-head-1' }),
    ...Array.from({ length: 40 }, (_, i) => JSON.stringify({
      type: 'item.completed',
      item: { id: `m-${i}`, type: 'agent_message', text: `middle-${i}-${'x'.repeat(40)}`, phase: 'commentary' },
    })),
    JSON.stringify({ type: 'item.completed', item: { id: 'final', type: 'agent_message', text: 'FINAL_CODEX', phase: 'final_answer' } }),
  ].join('\n') + '\n';
  const capped = capRawOutput(codexLines, 600, 120);
  assert.ok(capped.length <= 600);
  assert.ok(capped.length < codexLines.length);
  for (const line of capped.split('\n').filter(Boolean)) {
    assert.doesNotThrow(() => JSON.parse(line));
  }
  assert.deepEqual(parseCodex(capped), { sessionId: 'th-head-1', text: 'FINAL_CODEX' });
  const oversizedHead = 'x'.repeat(2000) + '\n' + 'y\n'.repeat(300) + 'tail\n';
  assert.ok(capRawOutput(oversizedHead, 600, 120).length <= 600);

  // (e) Real 22 MiB stream-json stdout stays bounded and keeps init session_id + final result frame.
  const bigScript = `#!${process.execPath}
async function writeChunk(chunk) {
  if (!process.stdout.write(chunk)) {
    await new Promise(resolve => process.stdout.once('drain', resolve));
  }
}
const pad = 'a'.repeat(4000);
const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: pad }] } }) + '\\n';
const block = line.repeat(256); // ~1 MiB per block
await writeChunk(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S1' }) + '\\n');
for (let i = 0; i < 22; i++) await writeChunk(block);
await writeChunk(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'FINAL' }) + '\\n');
`;
  const binBig = makeFakeBin(t, 'claude', bigScript);
  prependPath(t, binBig);
  const run = await getDriver('claude').run({
    prompt: 'p',
    mode: 'readonly',
    targetDir: root,
    mcp: {
      serverScriptPath: resolve('src/mcp/server.ts'),
      dbPath: join(root, '.x-swarm/board.db'),
      swarmId: 's',
      memberId: 'm',
      repoRoot: root,
      runtimeDir: join(root, '.x-swarm/runtime/m'),
    },
    timeoutMs: 30000,
  });
  assert.equal(run.text, 'FINAL');
  assert.equal(run.sessionId, 'S1');
  assert.ok(
    run.rawStdout.length <= RAW_STDOUT_LIMIT * 1.25 + 65536,
    `expected rawStdout <= ${RAW_STDOUT_LIMIT * 1.25 + 65536}, got ${run.rawStdout.length}`,
  );
});

test('dispatch timeout tiers use the effective mode and effort, including blind write workers', () => {
  for (const mode of ['write', 'readonly', 'verify'] as const) {
    for (const isBlind of [false, true]) {
      const write = mode === 'write' && !isBlind;
      for (const effectiveEffort of ['xhigh', 'max', 'ultra', 'persistent'] as const) {
        assert.equal(resolveDefaultTimeoutMs({ mode, isBlind, effectiveEffort }), write ? 600_000 : 300_000);
      }
      for (const effectiveEffort of [null, 'none', 'minimal', 'low', 'medium', 'high'] as const) {
        assert.equal(resolveDefaultTimeoutMs({ mode, isBlind, effectiveEffort }), write ? 300_000 : 150_000);
      }
    }
  }
});

test('direct dispatch defaults and coordinator mention use the target effort and pass explicit timeouts through', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => db.close());
  const swarmId = await initSwarm(db, root, 'mention timeout', {
    members: [{ member_id: 'v1', role: 'verifier', mode: 'readonly', driver: 'claude', effort: 'high' }],
  });
  await callTool({ db, swarmId, callerId: 'coordinator' }, 'switch_member', {
    member_id: 'coordinator', driver: 'claude', effort: 'max',
  });
  prependPath(t, makeFakeBin(t, 'claude', `#!${process.execPath}
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 's1', result: 'ok' }));
`));
  const direct = await dispatchMember(db, swarmId, 'v1', 'review');
  assert.equal(direct.timing?.timeout_ms, 150_000);
  const post = appendEvent({ db, swarmId, callerId: 'v1' }, 'message', { content: '@coordinator ready' });
  for (const timeoutMs of [undefined, 12_345]) {
    const [woken] = await wakeMentionedMembers(db, swarmId, Number(post.event_id), { includeCoordinator: true, timeoutMs });
    assert.equal(woken.member_id, 'coordinator');
    assert.equal(woken.result.timing?.timeout_ms, timeoutMs ?? 300_000);
  }
});

test('direct dispatchMember API propagates explicit timeoutMs to wakeMentions while defaulting when omitted', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => db.close());
  const swarmId = await initSwarm(db, root, 'direct api mention timeout', {
    members: [
      { member_id: 'sender', role: 'verifier', mode: 'readonly', driver: 'claude', effort: 'high' },
      { member_id: 'target', role: 'verifier', mode: 'readonly', driver: 'claude', effort: 'max' },
    ],
  });
  const targetLog = join(root, '.x-swarm/direct-mention-timeouts.jsonl');
  const binDir = makeFakeBin(t, 'claude', `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { openBoardDb } from '${new URL('../src/db/board.ts', import.meta.url).href}';
import { callTool } from '${new URL('../src/mcp/tools.ts', import.meta.url).href}';
const cfg = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
const env = cfg.mcpServers.x_swarm.env;
if (env.X_SWARM_MEMBER_ID === 'sender') {
  const bdb = openBoardDb(env.X_SWARM_DB_PATH);
  await callTool({ db: bdb, swarmId: env.X_SWARM_SWARM_ID, callerId: 'sender' }, 'board_post', { content: '@target ping' });
  bdb.close();
} else if (env.X_SWARM_MEMBER_ID === 'target') {
  const meta = JSON.parse(readFileSync(env.X_SWARM_REPO_ROOT + '/.x-swarm/runtime/target/run.pid', 'utf8'));
  appendFileSync(${JSON.stringify(targetLog)}, JSON.stringify(meta) + '\\n');
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: env.X_SWARM_MEMBER_ID, result: 'ok' }));
`);
  prependPath(t, binDir);

  const r1 = await dispatchMember(db, swarmId, 'sender', 'first', { readonly: true, wakeMentions: true, timeoutMs: 25_000 });
  assert.equal(r1.timing?.timeout_ms, 25_000);
  const r2 = await dispatchMember(db, swarmId, 'sender', 'second', { readonly: true, wakeMentions: true });
  assert.equal(r2.timing?.timeout_ms, 150_000);

  const targetRuns = readFileSync(targetLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { timeout_ms: number });
  assert.deepEqual(targetRuns.map(r => r.timeout_ms), [25_000, 300_000]);
});

test('P1 #6: MCP dispatch tools expose bounded timeout_ms and return structured DRIVER_TIMEOUT', { timeout: 30000 }, async t => {
  assert.equal(MCP_DISPATCH_TIMEOUT_MS, 150_000);

  const root = tmpRepo(t);
  await initRepo(root);
  const binDir = makeFakeBin(t, 'codex', '#!/bin/sh\nsleep 30\n');
  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'p1-timeout-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` },
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
  };

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const toolName of ['swarm_dispatch', 'swarm_blind_round', 'swarm_resume_feedback', 'swarm_wake_mentions']) {
      const tool = tools.find(item => item.name === toolName);
      assert.ok(tool, `missing tool ${toolName}`);
      const props = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
      assert.ok(props.timeout_ms, `${toolName} missing timeout_ms property`);
      assert.equal(props.timeout_ms.minimum, 5000);
      assert.equal(props.timeout_ms.maximum, 900000);
      assert.ok(!tool.inputSchema.required?.includes('timeout_ms'));
    }

    const init = await call('swarm_init', {
      goal: 'timeout-check',
      dynamic: true,
      members: [{ member_id: 'w1', role: 'verifier', driver: 'codex', mode: 'readonly' }],
    });
    assert.equal(init.isError, false);
    const swarmId = init.body.swarm_id as string;

    for (const badTimeout of [1000, 900001]) {
      const rejected = await call('swarm_dispatch', {
        swarm_id: swarmId,
        member_id: 'w1',
        prompt: 'bad',
        readonly: true,
        timeout_ms: badTimeout,
      });
      assert.equal(rejected.isError, true);
      assert.equal(rejected.body.code, 'INVALID_ARGUMENT');
    }

    const t0 = performance.now();
    const timedOut = await call('swarm_dispatch', {
      swarm_id: swarmId,
      member_id: 'w1',
      prompt: 'wait',
      readonly: true,
      timeout_ms: 5000,
    });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 12000, `expected <12s, took ${elapsed}ms`);
    assert.equal(timedOut.isError, true);
    assert.equal(timedOut.body.code, 'DRIVER_TIMEOUT');
    assert.equal(timedOut.body.details.timed_out, true);
    assert.equal(timedOut.body.details.driver, 'codex');

    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    try {
      assert.equal(getMember(db, swarmId, 'w1').status, 'error');
    } finally {
      db.close();
    }
  } finally {
    await client.close();
    children.check();
  }
});

test('P1 #7: Stop Hook resets fuse on new turn/conversation, skips wal-without-shm, and scans all workspacePaths', async t => {
  const makeBoard = (swarmId: string, status = 'ACTIVE') => {
    const dir = tmpRepo(t, '/tmp/x-swarm-p1-stop-');
    const dbPath = join(dir, '.x-swarm/board.db');
    const db = openBoardDb(dbPath);
    t.after(() => { if (db.isOpen) db.close(); });
    db.prepare(`INSERT INTO swarms(id,goal,preset_name,repo_root,base_commit,status) VALUES(?,?,?,?,?,?)`)
      .run(swarmId, 'stop-test', 'dynamic', dir, 'base', status);
    return { dir, db, dbPath, statePath: join(dir, '.x-swarm/stop-hook-state.json') };
  };

  // (a) Turn reset via continuationActive === false after tripping the 3-block fuse.
  const b1 = makeBoard('s-turn');
  assert.match(stopHook({ cwd: b1.dir, conversationId: 'c1', continuationActive: false }).reason, /第 1\/3 次/);
  assert.match(stopHook({ cwd: b1.dir, conversationId: 'c1', continuationActive: true }).reason, /第 2\/3 次/);
  assert.match(stopHook({ cwd: b1.dir, conversationId: 'c1', continuationActive: true }).reason, /第 3\/3 次/);
  const tripped = stopHook({ cwd: b1.dir, conversationId: 'c1', continuationActive: true });
  assert.equal(tripped.decision, 'allow');
  assert.match(tripped.stderr, /熔断放行/);
  const stateAfterTrip = JSON.parse(readFileSync(b1.statePath, 'utf8'));
  assert.equal(stateAfterTrip.conversation_id, 'c1');
  assert.ok(stateAfterTrip.tripped_at);

  const resetTurn = stopHook({ cwd: b1.dir, conversationId: 'c1', continuationActive: false });
  assert.equal(resetTurn.decision, 'continue');
  assert.match(resetTurn.reason, /第 1\/3 次/);
  assert.equal(JSON.parse(readFileSync(b1.statePath, 'utf8')).tripped_at, undefined);

  // (b) Conversation switch resets; omitting both fields preserves legacy continuation semantics.
  const b2 = makeBoard('s-conv');
  assert.match(stopHook({ cwd: b2.dir, conversationId: 'c1' }).reason, /第 1\/3 次/);
  assert.match(stopHook({ cwd: b2.dir, conversationId: 'c1' }).reason, /第 2\/3 次/);
  assert.match(stopHook({ cwd: b2.dir, conversationId: 'c2' }).reason, /第 1\/3 次/);
  assert.match(stopHook({ cwd: b2.dir }).reason, /第 2\/3 次/);

  // (c) Closed DB with -wal and no -shm returns allow without creating -shm or state file.
  const b3 = makeBoard('s-wal');
  b3.db.close();
  writeFileSync(`${b3.dbPath}-wal`, '');
  assert.deepEqual(stopHook({ cwd: b3.dir }), { decision: 'allow', stderr: '' });
  assert.ok(!existsSync(`${b3.dbPath}-shm`));
  assert.ok(!existsSync(b3.statePath));

  // (d) Multi-workspace scan when cwd is unset skips plain dir and COMPLETED board to find ACTIVE board.
  const plainDir = tmpRepo(t, '/tmp/x-swarm-p1-plain-');
  const boardA = makeBoard('a', 'COMPLETED');
  const boardB = makeBoard('b', 'ACTIVE');
  const multi = stopHook({ workspacePaths: [plainDir, boardA.dir, boardB.dir] });
  assert.equal(multi.decision, 'continue');
  assert.match(multi.reason, /b：/);
  assert.ok(existsSync(boardB.statePath));
  assert.ok(!existsSync(boardA.statePath));
});

test('P1 #8: worktrees isolate by swarmId after HALTED while keeping legacy .x-swarm/wt/<memberId> compatible', { timeout: 30000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });

  const binOk = makeFakeBin(t, 'claude', '#!/bin/sh\necho \'{"type":"result","subtype":"success","is_error":false,"session_id":"wt-s1","result":"OK"}\'\n');
  prependPath(t, binOk);

  const s1 = await initSwarm(db, root, 'wt-swarm-1', {
    dynamic: true,
    members: [{ member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' }],
  });
  await dispatchMember(db, s1, 'worker_a', 'work 1', { keepWorktree: true, timeoutMs: 20000 });
  const wt1 = join(root, '.x-swarm/wt', s1, 'worker_a');
  assert.equal(getMember(db, s1, 'worker_a').worktree_path, wt1);

  db.prepare("UPDATE swarms SET status = 'HALTED', halted_reason = 'three rounds' WHERE id = ?").run(s1);

  const s2 = await initSwarm(db, root, 'wt-swarm-2', {
    dynamic: true,
    members: [{ member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' }],
  });
  await dispatchMember(db, s2, 'worker_a', 'work 2', { keepWorktree: true, timeoutMs: 20000 });
  const wt2 = join(root, '.x-swarm/wt', s2, 'worker_a');
  assert.equal(getMember(db, s2, 'worker_a').worktree_path, wt2);
  assert.ok(existsSync(wt1) && existsSync(wt2));

  try {
    const diffsS2 = await readDiffs({ roots: [root], swarmId: s2 });
    assert.equal(diffsS2.empty, false);
    assert.equal(diffsS2.diffs.length, 1);
    assert.equal(diffsS2.diffs[0].member_id, 'worker_a');
    assert.equal(diffsS2.diffs[0].error, null);

    // Legacy path compatibility in readDiffs and cleanupWorktree.
    addMember({ db, swarmId: s2, callerId: 'coordinator' }, {
      member_id: 'worker_l', role: 'worker', driver: 'claude', mode: 'write',
    });
    const baseCommit = getSwarm(db, s2).base_commit;
    const legacyPath = join(root, '.x-swarm/wt/worker_l');
    const legacyBranch = `x-swarm/${s2}/worker_l`;
    await git(root, 'worktree', 'add', '-b', legacyBranch, legacyPath, baseCommit);
    db.prepare('UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?')
      .run(legacyPath, legacyBranch, s2, 'worker_l');

    const diffsWithLegacy = await readDiffs({ roots: [root], swarmId: s2 });
    const legacyDiff = diffsWithLegacy.diffs.find(d => d.member_id === 'worker_l');
    assert.ok(legacyDiff);
    assert.equal(legacyDiff.error, null);

    await assert.rejects(cleanupWorktree(root, legacyPath, 'main'), /unrelated worktree/);
    await assert.rejects(cleanupWorktree(root, legacyPath, 'x-swarm/other/worker_l'), /branch mismatch/);
    await cleanupWorktree(root, legacyPath, legacyBranch);
    assert.ok(!existsSync(legacyPath));
    db.prepare('UPDATE members SET worktree_path = NULL, branch_name = NULL WHERE swarm_id = ? AND member_id = ?')
      .run(s2, 'worker_l');
  } finally {
    await cleanupSwarmWorktrees(db, s1);
    await cleanupSwarmWorktrees(db, s2);
    await assertClean(root);
  }

  // Legacy path compatibility in MCP swarm_finish.
  const legacyRoot = tmpRepo(t, '/tmp/x-swarm-p1-legacy-finish-');
  await initRepo(legacyRoot);
  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'p1-legacy-finish',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { repo_root: legacyRoot, ...args } });
    return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
  };
  try {
    await client.connect(transport);
    const init = await call('swarm_init', {
      goal: 'legacy-finish',
      dynamic: true,
      members: [{ member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' }],
    });
    assert.equal(init.isError, false);
    const sid = init.body.swarm_id as string;

    const ldb = openBoardDb(join(legacyRoot, '.x-swarm/board.db'));
    try {
      const base = getSwarm(ldb, sid).base_commit;
      const legacyWt = join(legacyRoot, '.x-swarm/wt/worker_a');
      const legacyBr = `x-swarm/${sid}/worker_a`;
      mkdirSync(join(legacyRoot, '.x-swarm/wt'), { recursive: true });
      await git(legacyRoot, 'worktree', 'add', '-b', legacyBr, legacyWt, base);
      ldb.prepare('UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = ?')
        .run(legacyWt, legacyBr, sid, 'worker_a');
      const cast = ldb.prepare(`INSERT INTO audit_verdicts
        (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref)
        VALUES (?, ?, 1, 'coordinator', 'worker_a', 'APPROVE', 'ok', 'ref')`);
      cast.run(sid, 'PRE_AUDIT');
      cast.run(sid, 'FINAL_AUDIT');
    } finally {
      ldb.close();
    }

    const fin = await call('swarm_finish', { swarm_id: sid });
    assert.equal(fin.isError, false, JSON.stringify(fin.body));
    assert.equal(fin.body.status, 'COMPLETED');
    await assertClean(legacyRoot);
  } finally {
    await client.close();
    children.check();
  }
});
