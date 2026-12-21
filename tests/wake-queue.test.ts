import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openBoardDb } from '../src/db/board.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import {
  bindLeadConversation, enqueueWakeEvent, readWakeHealth, redactWakeSummary,
} from '../src/orchestrator/wake-queue.ts';
import { createWakeConsumer } from '../src/sidecar/wake.ts';
import { initRepo } from './helpers.ts';

const TEST_UUID = '11111111-2222-4333-8444-555555555555';

test('wake-queue redacts secrets, enforces single-consumer lock, batches events, and updates health', async () => {
  const wakeDir = realpathSync(mkdtempSync('/tmp/x-swarm-wake-'));
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-wake-repo-'));
  try {
    const clean = redactWakeSummary('token sk-1234567890abcdef Bearer abcdefghij api_key=mysecret');
    assert.ok(!clean.includes('sk-1234567890abcdef'));
    assert.ok(!clean.includes('abcdefghij'));
    assert.ok(!clean.includes('mysecret'));

    bindLeadConversation(repo, 'sw1', TEST_UUID);
    enqueueWakeEvent({
      repo_root: repo,
      swarm_id: 'sw1',
      conversation_id: TEST_UUID,
      member_id: 'worker_a',
      kind: 'completed',
      summary: 'done A sk-secret123456',
    }, wakeDir);
    enqueueWakeEvent({
      repo_root: repo,
      swarm_id: 'sw1',
      conversation_id: TEST_UUID,
      member_id: 'worker_b',
      kind: 'error',
      summary: 'boom B',
    }, wakeDir);

    const delivered: Array<{ cid: string; prompt: string }> = [];
    const c1 = createWakeConsumer({
      wakeDir,
      debounceMs: 20,
      pollMs: 50,
      heartbeatMs: 50,
      detectAgentapiFn: () => true,
      sendFn: async (cid, prompt) => { delivered.push({ cid, prompt }); },
    });
    const c2 = createWakeConsumer({
      wakeDir,
      detectAgentapiFn: () => true,
      sendFn: async () => { throw new Error('second consumer must not run'); },
    });
    assert.equal(c1.start(), true);
    assert.equal(c2.start(), false);

    const healthBefore = readWakeHealth({ repoRoot: repo, swarmId: 'sw1', wakeDir });
    assert.equal(healthBefore.ready, true);
    assert.equal(healthBefore.lead_bound, true);

    await new Promise(r => setTimeout(r, 60));
    await c1.flush();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].cid, TEST_UUID);
    assert.match(delivered[0].prompt, /worker_a/);
    assert.match(delivered[0].prompt, /worker_b/);
    assert.ok(!delivered[0].prompt.includes('sk-secret123456'));

    const healthAfter = readWakeHealth({ repoRoot: repo, swarmId: 'sw1', wakeDir });
    assert.equal(healthAfter.delivered_count, 2);
    assert.equal(healthAfter.backlog, 0);

    await c1.stop();
    const healthStopped = readWakeHealth({ repoRoot: repo, swarmId: 'sw1', wakeDir });
    assert.equal(healthStopped.ready, false);
    assert.equal(healthStopped.reason, 'consumer_stale');
  } finally {
    rmSync(wakeDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('stop-audit-check allows Stop for live WORKING_MEMBERS only when healthy agentapi wake consumer and matching Lead UUID exist', async () => {
  const wakeDir = realpathSync(mkdtempSync('/tmp/x-swarm-stop-wake-'));
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-stop-repo-'));
  try {
    await initRepo(repo);
    const db = openBoardDb(join(repo, '.x-swarm/board.db'));
    const swarmId = await initSwarm(db, repo, 'wake stop gate', {
      dynamic: true,
      members: [{ member_id: 'w1', role: 'worker', driver: 'codex', mode: 'write' }],
    });
    db.prepare(`UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w1'`).run(swarmId);
    db.close();
    const stopScript = resolve('hooks/stop-audit-check.mjs');
    const callStop = (conversationId: string) => JSON.parse(execFileSync(process.execPath, [stopScript], {
      input: JSON.stringify({ cwd: repo, conversationId }),
      env: { ...process.env, X_SWARM_WAKE_DIR: wakeDir },
      encoding: 'utf8',
    }).trim());

    // Without wake consumer -> continues (blocks stop)
    assert.equal(callStop(TEST_UUID).decision, 'continue');

    // Bind matching lead + start live consumer -> allows stop
    bindLeadConversation(repo, swarmId, TEST_UUID);
    const consumer = createWakeConsumer({
      wakeDir,
      heartbeatMs: 1000,
      pollMs: 500,
      detectAgentapiFn: () => true,
      sendFn: async () => {},
    });
    consumer.start();
    try {
      assert.equal(callStop(TEST_UUID).decision, 'allow');
      // Wrong conversationId still gets blocked.
      assert.equal(callStop('99999999-2222-4333-8444-555555555555').decision, 'continue');
    } finally {
      await consumer.stop();
    }
    // After consumer stops -> blocks stop again.
    assert.equal(callStop(TEST_UUID).decision, 'continue');
    writeFileSync(join(wakeDir, 'done.txt'), 'ok');
  } finally {
    rmSync(wakeDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
