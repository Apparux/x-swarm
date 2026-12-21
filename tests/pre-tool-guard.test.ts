import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openBoardDb } from '../src/db/board.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { initRepo } from './helpers.ts';

const hookScript = resolve('hooks/pre-tool-guard.mjs');

function runPreHook(payload: unknown): { decision: string; reason?: string } {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const out = execFileSync(process.execPath, [hookScript], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim());
}

test('pre-tool-guard allows edits when no active swarm exists and never creates WAL side files', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-prehook-'));
  try {
    await initRepo(repo);
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '1', name: 'edit_file', args: { Path: join(repo, 'src/index.ts') } },
    }).decision, 'allow');

    // Create a closed COMPLETED swarm DB and confirm zero -wal/-shm side files are created.
    const dbPath = join(repo, '.x-swarm/board.db');
    const db = openBoardDb(dbPath);
    const swarmId = await initSwarm(db, repo, 'done task', { dynamic: true });
    db.prepare(`UPDATE swarms SET status = 'COMPLETED' WHERE id = ?`).run(swarmId);
    db.close();
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    const res = runPreHook({
      cwd: repo,
      toolCall: { id: '2', name: 'write_file', args: { Path: join(repo, 'app.ts') } },
    });
    assert.equal(res.decision, 'allow');
    assert.equal(existsSync(`${dbPath}-wal`), false);
    assert.equal(existsSync(`${dbPath}-shm`), false);

    // Non-edit tools and malformed stdin fail open.
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '3', name: 'read_file', args: { Path: join(repo, 'app.ts') } },
    }).decision, 'allow');
    assert.equal(runPreHook('{bad-json').decision, 'allow');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-tool-guard gates business edits during ACTIVE swarm while allowing .x-swarm metadata and checking worktree owned_paths', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-prehook-active-'));
  const outside = realpathSync(mkdtempSync('/tmp/x-swarm-prehook-out-'));
  try {
    await initRepo(repo);
    const dbPath = join(repo, '.x-swarm/board.db');
    const db = openBoardDb(dbPath);
    const swarmId = await initSwarm(db, repo, 'active task', { dynamic: true });
    db.close();

    // Business file inside active repo -> force_ask
    const blocked = runPreHook({
      cwd: repo,
      toolCall: { id: '1', name: 'edit_file', args: { Path: join(repo, 'src/main.ts') } },
    });
    assert.equal(blocked.decision, 'force_ask');
    assert.match(blocked.reason ?? '', /Coordinator Guard/);
    assert.match(blocked.reason ?? '', new RegExp(swarmId));

    // Relative path resolved against cwd -> force_ask
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '2', name: 'write_file', args: { Path: 'lib/util.ts' } },
    }).decision, 'force_ask');

    // Allowed .x-swarm state paths -> allow
    for (const rel of ['.x-swarm/plan.json', '.x-swarm/artifacts/report.md', '.x-swarm/runtime/x.log', '.x-swarm/wake/lead.json']) {
      assert.equal(runPreHook({
        cwd: repo,
        toolCall: { id: rel, name: 'write_file', args: { Path: join(repo, rel) } },
      }).decision, 'allow', rel);
    }

    // Outside repo -> allow
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '3', name: 'write_file', args: { Path: join(outside, 'note.txt') } },
    }).decision, 'allow');

    // Inside managed worktree without owned_paths -> allow
    const wtFile = join(repo, '.x-swarm/wt', swarmId, 'worker_a', 'src/ui/app.ts');
    mkdirSync(join(repo, '.x-swarm/wt', swarmId, 'worker_a', 'src/ui'), { recursive: true });
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '4', name: 'edit_file', args: { Path: wtFile } },
    }).decision, 'allow');

    // With owned_paths declared in plan.json: in-scope allowed, out-of-scope force_ask
    writeFileSync(join(repo, '.x-swarm/plan.json'), JSON.stringify({
      goal: { title: 'Test' },
      tasks: { worker_a: 'UI' },
      threads: [{ id: 't1', title: 'UI', tasks: ['worker_a'] }],
      task_meta: { worker_a: { owned_paths: ['src/ui'] } },
    }));
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '5', name: 'edit_file', args: { Path: wtFile } },
    }).decision, 'allow');
    const outOfScope = runPreHook({
      cwd: repo,
      toolCall: { id: '6', name: 'edit_file', args: { Path: join(repo, '.x-swarm/wt', swarmId, 'worker_a', 'src/api/server.ts') } },
    });
    assert.equal(outOfScope.decision, 'force_ask');
    assert.match(outOfScope.reason ?? '', /Write-Scope Guard/);
    assert.match(outOfScope.reason ?? '', /owned_paths/);

    // HALTED swarm -> allow
    const db2 = openBoardDb(dbPath);
    db2.prepare(`UPDATE swarms SET status = 'HALTED', halted_reason = 'test' WHERE id = ?`).run(swarmId);
    db2.close();
    assert.equal(runPreHook({
      cwd: repo,
      toolCall: { id: '7', name: 'edit_file', args: { Path: join(repo, 'src/main.ts') } },
    }).decision, 'allow');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
