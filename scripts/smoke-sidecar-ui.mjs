#!/usr/bin/env node
// Sidecar HTTP/SSE/CSP/security smoke verification (zero external dependencies).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { addMember, appendEvent, openBoardDb, recordRunUsage } from '../src/db/board.ts';
import { createTranscriptWriter } from '../src/drivers/transcript.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { createWorktree } from '../src/orchestrator/worktree.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';

const repoRoot = realpathSync(mkdtempSync('/tmp/x-swarm-smoke-ui-'));
const token = 'smoke-ui-token-012345';

function checkNoUnsafeDomSinks() {
  const webDir = resolve('src/sidecar/web');
  for (const name of readdirSync(webDir)) {
    if (!name.endsWith('.js')) continue;
    const text = readFileSync(join(webDir, name), 'utf8');
    assert.ok(!/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/.test(text), `Unsafe DOM sink in ${name}`);
  }
}

async function run() {
  checkNoUnsafeDomSinks();
  execFileSync('git', ['init', '-b', 'main', repoRoot], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'smoke@x-swarm.local'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'X-Swarm Smoke'], { stdio: 'pipe' });
  writeFileSync(join(repoRoot, '.gitignore'), '.x-swarm/\n');
  writeFileSync(join(repoRoot, 'app.txt'), 'base\n');
  execFileSync('git', ['-C', repoRoot, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'init'], { stdio: 'pipe' });

  const dbPath = join(repoRoot, '.x-swarm/board.db');
  const db = openBoardDb(dbPath);
  const swarmId = await initSwarm(db, repoRoot, 'sidecar smoke', { dynamic: true });
  addMember({ db, swarmId, callerId: 'coordinator' }, {
    member_id: 'worker_a', role: 'worker', driver: 'codex', mode: 'write',
  });
  const baseCommit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const wt = await createWorktree(repoRoot, swarmId, 'worker_a', baseCommit);
  writeFileSync(join(wt.worktreePath, 'feature.txt'), 'hello\n');
  execFileSync('git', ['-C', wt.worktreePath, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wt.worktreePath, 'commit', '-m', 'feat'], { stdio: 'pipe' });
  db.prepare(`UPDATE members SET worktree_path = ?, branch_name = ? WHERE swarm_id = ? AND member_id = 'worker_a'`)
    .run(wt.worktreePath, wt.branchName, swarmId);
  appendEvent({ db, swarmId, callerId: 'worker_a' }, 'message', {
    content: 'Smoke report attached',
    artifact_paths: ['feature.txt'],
  }, { stage: 'EXECUTION', round: 1 });
  recordRunUsage(db, {
    swarm_id: swarmId,
    member_id: 'worker_a',
    run_id: 'run-smoke-1',
    driver: 'codex',
    model: 'gpt-5-codex',
    usage: {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 500,
      cache_creation_tokens: 0,
      total_tokens: 1700,
      cost_usd: 0.004625,
      cost_source: 'estimated',
    },
  });
  db.close();

  writeFileSync(join(repoRoot, '.x-swarm/plan.json'), JSON.stringify({
    goal: { title: 'Sidecar Smoke' },
    tasks: { worker_a: 'Implement feature', worker_b: 'Overlap test' },
    threads: [{ id: 't1', title: 'Main', tasks: ['worker_a', 'worker_b'] }],
    task_meta: {
      worker_a: { owned_paths: ['src/shared'], artifact_paths: ['feature.txt'] },
      worker_b: { owned_paths: ['src/shared/sub'], blocked_by: ['worker_a'] },
    },
  }));
  const tw = createTranscriptWriter(join(repoRoot, '.x-swarm/runtime/worker_a'), swarmId, 'run-smoke-1');
  tw.writeFinal('assistant', 'Implemented feature.txt', 'Final reply');

  const app = await createSidecarServer({ port: 0, repoRoot, token, enableWake: false });
  const q = `repo_root=${encodeURIComponent(repoRoot)}&swarm_id=${encodeURIComponent(swarmId)}`;
  try {
    const htmlRes = await fetch(app.url + '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    for (const asset of ['/styles.css', '/bees.js', '/graph.js', '/app.js']) {
      assert.equal((await fetch(app.url + asset)).status, 200, asset);
    }

    const snap = await (await fetch(`${app.url}/api/swarm?${q}`)).json();
    assert.equal(snap.usage.total_tokens, 1700);
    assert.equal(snap.plan.scope_conflicts.length, 1);
    assert.ok(snap.attention.some(a => a.id.startsWith('scope_conflict:')));

    const msgs = await (await fetch(`${app.url}/api/swarm/messages?${q}`)).json();
    const withArtifact = msgs.events.find(e => Array.isArray(e.payload?.artifact_paths));
    assert.ok(withArtifact, 'Expected a message event with artifact_paths');
    assert.deepEqual(withArtifact.payload.artifact_paths, ['feature.txt']);

    const diffs = await (await fetch(`${app.url}/api/swarm/diffs?${q}`)).json();
    assert.equal(diffs.diffs.length, 1);

    const transcript = await (await fetch(`${app.url}/api/swarm/transcript?${q}&member_id=worker_a`)).json();
    assert.equal(transcript.entries.length, 1);

    const list = await (await fetch(`${app.url}/api/swarm/list?${q}`)).json();
    assert.equal(list.swarms.length, 1);

    const doctor = await (await fetch(`${app.url}/api/swarm/doctor?repo_root=${encodeURIComponent(repoRoot)}`)).json();
    assert.ok(Array.isArray(doctor.checks) && doctor.checks.length >= 6);

    // Token and Origin guards
    for (const route of ['/api/swarm/worktree/preflight', '/api/swarm/worktree/gc', '/api/swarm/doctor/fix', '/api/swarm/archive', '/api/swarm/cleanup']) {
      const unauth = await fetch(app.url + route, { method: 'POST', body: '{}' });
      assert.equal(unauth.status, 401, `${route} must reject missing token`);
    }
    const forged = await fetch(`${app.url}/api/swarm/worktree/gc`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': token, Origin: 'https://evil.example' },
      body: JSON.stringify({ repo_root: repoRoot }),
    });
    assert.equal(forged.status, 403);

    const preflightRes = await fetch(`${app.url}/api/swarm/worktree/preflight`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_root: repoRoot, swarm_id: swarmId, member_id: 'worker_a' }),
    });
    assert.equal(preflightRes.status, 200);
    const preflight = await preflightRes.json();
    assert.equal(preflight.can_merge, true);
    assert.ok(preflight.confirmation_tokens?.squash);

    // SSE initial frame check
    const controller = new AbortController();
    const sse = await fetch(`${app.url}/api/swarm/events?${q}`, { signal: controller.signal });
    assert.equal(sse.status, 200);
    const reader = sse.body.getReader();
    const chunk = await reader.read();
    controller.abort();
    assert.match(new TextDecoder().decode(chunk.value), /event: snapshot/);

    console.log('smoke-sidecar-ui PASS (CSP, zero innerHTML, all routes, SSE, token/origin guards, preflight)');
  } finally {
    await app.close();
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error('smoke-sidecar-ui FAIL:', err);
  process.exitCode = 1;
});
