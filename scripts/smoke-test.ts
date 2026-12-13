import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getMember, getSwarm, openBoardDb } from '../src/db/board.ts';
import { spawnCli } from '../src/drivers/spawn.ts';
import { mcpEnv } from '../src/drivers/types.ts';
import {
  cleanupSwarmWorktrees, dispatchBlindRound, dispatchMember, initSwarm, resumeWithUserFeedback, SwarmHaltedError,
} from '../src/orchestrator/runner.ts';

export async function git(root: string, ...args: string[]) {
  return (await spawnCli('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], root)).rawStdout;
}

export async function initRepo(root: string) {
  await git(root, 'init', '-q');
  writeFileSync(join(root, '.gitignore'), '.x-swarm/\n');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  await git(root, 'add', '.gitignore', 'base.txt');
  await git(root, 'commit', '-qm', 'base');
}

export async function assertClean(root: string) {
  const list = await git(root, 'worktree', 'list', '--porcelain');
  assert.deepEqual(list.match(/^worktree .+$/gm), [`worktree ${root}`]);
  assert.equal(await git(root, 'branch', '--list', 'x-swarm/*'), '');
  assert.equal(await git(root, 'status', '--porcelain'), '');
}

export function peer(repoRoot: string, swarmId: string, memberId: string) {
  const serverScriptPath = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));
  const client = new Client({ name: 'm1-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [serverScriptPath], cwd: repoRoot,
    env: mcpEnv({ swarmId, memberId, repoRoot, serverScriptPath,
      runtimeDir: join(repoRoot, '.x-swarm/runtime', memberId), dbPath: join(repoRoot, '.x-swarm/board.db') }),
  });
  return {
    client, transport,
    async call(name: string, args: Record<string, unknown> = {}, expectedError?: string) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(Array.isArray(result.content));
      const [block] = result.content;
      assert.equal(block.type, 'text');
      const value = JSON.parse(block.text);
      assert.equal(result.isError === true, !!expectedError, `${name}: ${value.error ?? 'expected rejection'}`);
      if (expectedError) assert.equal(value.code, expectedError);
      return value;
    },
  };
}

export function trackChildren() {
  const events = channel('child_process');
  const pids: number[] = [];
  const record = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once('spawn', () => {
      if (child.pid) pids.push(['agy', 'claude', 'codex'].includes(child.spawnfile) ? -child.pid : child.pid);
    });
  };
  events.subscribe(record);
  return { pids, check() {
    events.unsubscribe(record);
    assert.ok(pids.length > 0);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `Live process/group ${pid}`);
  } };
}

async function smoke() {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-smoke-'));
  const children = trackChildren();
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  const a = 'worker-a', b = 'worker-b';
  const opts = { keepWorktree: true };
  let swarmId: string | undefined;
  const peers: ReturnType<typeof peer>[] = [];
  try {
    await initRepo(root);
    const id = swarmId = await initSwarm(db, root, 'Synthetic M1 smoke test');
    const member = (name: string) => getMember(db, id, name);
    assert.deepEqual(['coordinator', a, b, 'verifier'].map(m => member(m).driver), ['agy', 'claude', 'codex', 'agy']);
    const coordinator = peer(root, id, 'coordinator'), verifier = peer(root, id, 'verifier');
    peers.push(coordinator, verifier);
    for (const p of peers) await p.client.connect(p.transport);
    const { call } = coordinator;
    console.log('1/7 Git, WAL board and default swarm ready');

    // The challenge is never in either prompt: a correct response requires a live board_read.
    const challenge = randomUUID(), keyA = randomUUID(), keyB = randomUUID();
    await call('board_post', { content: `challenge: ${challenge}` });
    const blindPrompt = (key: string) => `Use only x_swarm MCP, no file or shell tools. Submit a blind draft with content "plan ${key}". After submitting and reading the board, reply with the challenge and all visible draft codes verbatim.`;
    const [first, second] = await dispatchBlindRound(db, id, 'm1', { [a]: blindPrompt(keyA), [b]: blindPrompt(keyB) });
    for (const [response, own, other] of [[first.text, keyA, keyB], [second.text, keyB, keyA]]) {
      assert.ok(response.includes(challenge) && response.includes(own) && !response.includes(other), 'Blind read mismatch');
    }
    assert.deepEqual((await call('board_read', { event_type: 'blind_draft' })).events, []);
    assert.equal((await call('blind_reveal', { blind_group: 'm1', expected_members: [a, b] })).unlocked_count, 2);
    const drafts = (await call('board_read', { event_type: 'blind_draft' })).events;
    assert.equal(drafts.length, 2);
    for (const [sender, key] of [[a, keyA], [b, keyB]]) {
      assert.ok(drafts.some((e: { sender_id: string; payload_json: string; blind_locked: number }) =>
        e.sender_id === sender && !e.blind_locked && e.payload_json.includes(key)));
    }
    console.log('2/7 Claude + Codex blind MCP reads isolated; coordinator revealed both drafts');

    const memory = randomUUID();
    const create = (name: string) => `In the current directory create only ${name}.txt containing "${name}". Do not stage or commit. No other actions. Reply OK.`;
    const writes = await Promise.allSettled([
      dispatchMember(db, id, a, `Remember this context code only in conversation, not on disk: ${memory}. ${create('alpha')}`, opts),
      dispatchMember(db, id, b, create('beta'), opts),
    ]);
    for (const result of writes) if (result.status === 'rejected') throw result.reason;
    const session = member(a).session_id;
    const codexSession = member(b).session_id;
    assert.ok(session && codexSession);
    for (const [worker, file] of [[a, 'alpha'], [b, 'beta']]) {
      const wt = join(root, '.x-swarm/wt', worker);
      assert.equal(member(worker).worktree_path, wt);
      const diff = await call('get_worktree_diff', { member_id: worker });
      assert.deepEqual(diff.untracked_files, [`${file}.txt`]);
      assert.equal(diff.diff, '');
      assert.equal(readFileSync(join(wt, `${file}.txt`), 'utf8').trim(), file);
    }
    assert.equal(await git(root, 'status', '--porcelain'), '');
    console.log('3/7 Parallel writes isolated: alpha.txt / beta.txt, main tree clean');

    await call('switch_member', { member_id: b, driver: 'agy' });
    assert.equal(member(b).driver, 'agy');
    assert.equal(member(b).session_id, null);
    const handover = randomUUID();
    await call('board_post', { content: `handover: ${handover}` });
    const takeover = await dispatchMember(db, id, b,
      'Use only x_swarm board_read. Reply with the handover code from the board. No files or commands.', opts);
    assert.equal(takeover.driver, 'agy');
    assert.ok(takeover.text.includes(handover));
    assert.equal(member(b).session_id, takeover.sessionId);
    assert.notEqual(takeover.sessionId, codexSession);
    console.log('4/7 Codex → agy cleared session; new conversation read the handover');

    const code = randomUUID(), receipt = randomUUID();
    await call('board_post', { content: `receipt: ${receipt}` });
    const verbatim = `请仅调用 x_swarm board_read，逐字返回上轮对话的 context code、本轮验证码 ${code} 和板上的 receipt，不改文件。`;
    const [resumed] = await resumeWithUserFeedback(db, id, [a], 'alpha.txt created', verbatim, opts);
    assert.equal(resumed.sessionId, session);
    assert.equal(member(a).session_id, session);
    for (const token of [code, memory, receipt]) assert.ok(resumed.text.includes(token), 'Resume lost context or MCP access');
    const feedback = (await call('board_read', { event_type: 'user_feedback' })).events;
    assert.equal(feedback.length, 1);
    assert.equal(feedback[0].sender_id, 'user');
    assert.deepEqual(JSON.parse(feedback[0].payload_json), { summary: 'alpha.txt created', user_verbatim: verbatim, target_members: [a] });
    console.log('5/7 Claude resumed same session; context, verbatim code and fresh MCP receipt matched');

    const review = (verdict: string, round: number) => verifier.call('cast_verdict', {
      stage: 'm1-review', round, target_member_id: a, verdict, reason: `Synthetic review ${round}`,
    });
    assert.equal((await review('REJECT_OVERENGINEERING', 1)).unconverged_rounds, 0);
    for (const round of [1, 2, 3]) assert.equal((await review('ACCEPT_FIX', round)).halted, round === 3);
    assert.equal(getSwarm(db, id).status, 'HALTED');
    const count = children.pids.length;
    await assert.rejects(dispatchMember(db, id, a, 'must not start'), SwarmHaltedError);
    assert.equal(children.pids.length, count);
    console.log('6/7 Three distinct fix rounds halted swarm; blocked dispatch spawned nothing');
  } finally {
    try {
      for (const p of peers) await p.client.close();
      if (swarmId) await cleanupSwarmWorktrees(db, swarmId);
      rmSync(join(root, '.x-swarm/runtime'), { recursive: true, force: true });
      await assertClean(root);
      children.check();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.ok(!existsSync(root));
  console.log('7/7 No extra worktrees, branches, live children or temporary repository');
}

if (import.meta.main) {
  smoke().catch(error => {
    for (const cause of error instanceof AggregateError ? error.errors : [error]) console.error(cause.message);
    process.exitCode = 1;
  });
}
