import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMember, getSwarm, openBoardDb } from '../src/db/board.ts';
import {
  cleanupSwarmWorktrees, dispatchBlindRound, dispatchMember, initSwarm, resumeWithUserFeedback, SwarmHaltedError,
} from '../src/orchestrator/runner.ts';
import { assertClean, git, initRepo, peer, trackChildren } from '../tests/helpers.ts';

export { assertClean, git, initRepo, peer, trackChildren };

async function smoke() {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-smoke-'));
  const presetDir = realpathSync(mkdtempSync('/tmp/x-swarm-smoke-preset-'));
  const smokePresetPath = join(presetDir, 'smoke.yaml');
  writeFileSync(smokePresetPath, [
    'name: smoke-cross-vendor',
    'members:',
    '  - member_id: coordinator',
    '    role: coordinator',
    '    driver: agy',
    '    effort: null',
    '    mode: readonly',
    '  - member_id: worker-a',
    '    role: worker',
    '    driver: claude',
    '    effort: low',
    '    mode: write',
    '  - member_id: worker-b',
    '    role: worker',
    '    driver: codex',
    '    effort: low',
    '    mode: write',
    '  - member_id: verifier',
    '    role: verifier',
    '    driver: agy',
    '    effort: null',
    '    mode: readonly',
  ].join('\n') + '\n');
  const children = trackChildren();
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  const a = 'worker-a', b = 'worker-b';
  const opts = { keepWorktree: true };
  let swarmId: string | undefined;
  const peers: ReturnType<typeof peer>[] = [];
  try {
    await initRepo(root);
    const id = swarmId = await initSwarm(db, root, 'Synthetic M1 smoke test', smokePresetPath);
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
      const wt = join(root, '.x-swarm/wt', id, worker);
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
      rmSync(presetDir, { recursive: true, force: true });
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
