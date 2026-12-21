import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openBoardDb, recordRunUsage, summarizeSwarmUsage } from '../src/db/board.ts';
import { parseAgy } from '../src/drivers/agy.ts';
import { parseClaude } from '../src/drivers/claude.ts';
import { parseCodex } from '../src/drivers/codex.ts';
import { computeCacheHitRate } from '../src/drivers/usage.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { initRepo } from './helpers.ts';

test('usage extraction normalizes Claude, Codex, and AGY usage and computes cache hit rate', () => {
  const claude = parseClaude(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 's1',
    result: 'ok',
    total_cost_usd: 0.1234,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
  }), 'claude-sonnet-4-6');
  assert.equal(claude.usage?.input_tokens, 1000);
  assert.equal(claude.usage?.cache_read_tokens, 4000);
  assert.equal(claude.usage?.cache_creation_tokens, 500);
  assert.equal(claude.usage?.output_tokens, 200);
  assert.equal(claude.usage?.total_tokens, 5700);
  assert.equal(claude.usage?.cost_usd, 0.1234);
  assert.equal(claude.usage?.cost_source, 'provider');

  const codex = parseCodex([
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 50 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'done' } }),
  ].join('\n'), 'gpt-5-codex');
  assert.equal(codex.usage?.input_tokens, 800);
  assert.equal(codex.usage?.cache_read_tokens, 700);
  assert.equal(codex.usage?.output_tokens, 150);
  assert.equal(codex.usage?.total_tokens, 1650);
  assert.equal(codex.usage?.cost_source, 'estimated');

  const agy = parseAgy(JSON.stringify({
    status: 'SUCCESS',
    conversation_id: 'c1',
    response: 'hi',
    usage: { prompt_tokens: 300, candidatesTokenCount: 100, cached_tokens: 200 },
  }), 'gemini-4-neon-high');
  assert.equal(agy.usage?.input_tokens, 300);
  assert.equal(agy.usage?.output_tokens, 100);
  assert.equal(agy.usage?.cache_read_tokens, 200);
  assert.equal(agy.usage?.total_tokens, 600);

  assert.equal(computeCacheHitRate(1000, 4000), 0.8);
  assert.equal(computeCacheHitRate(1000, 0), null);
});

test('run_usage persists in SQLite, flags budget exceedance, and tolerates legacy DB without run_usage', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-usage-'));
  try {
    await initRepo(repo);
    const db = openBoardDb(join(repo, '.x-swarm/board.db'));
    const swarmId = await initSwarm(db, repo, 'usage test', {
      dynamic: true,
      config: { budget_max_tokens: 1500, budget_max_cost_usd: 0.05 },
    });
    recordRunUsage(db, {
      swarm_id: swarmId,
      member_id: 'worker_a',
      run_id: 'r1',
      driver: 'claude',
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 1000, output_tokens: 600, cache_read_tokens: 400, cache_creation_tokens: 0, total_tokens: 2000, cost_usd: 0.08, cost_source: 'provider' },
    });
    const configJson = String(db.prepare('SELECT config_json FROM swarms WHERE id = ?').get(swarmId)?.config_json);
    const summary = summarizeSwarmUsage(db, swarmId, configJson);
    assert.equal(summary.total_tokens, 2000);
    assert.equal(summary.budget.tokens_exceeded, true);
    assert.equal(summary.budget.cost_exceeded, true);
    assert.equal(summary.by_member.worker_a.total_tokens, 2000);
    db.close();

    // Legacy DB lacking run_usage table gracefully returns empty summary.
    const legacy = new DatabaseSync(':memory:');
    assert.equal(summarizeSwarmUsage(legacy, 'old-id').total_tokens, 0);
    legacy.close();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
