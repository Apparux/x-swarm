import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openBoardDb } from '../src/db/board.ts';
import { applyDoctorFix, runSwarmDoctor } from '../src/orchestrator/doctor.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { initRepo } from './helpers.ts';

test('runSwarmDoctor detects version mismatch, respects closed WAL zero-side-files, and runs allowlisted fixes only', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-doctor-repo-'));
  const fakePlugin = realpathSync(mkdtempSync('/tmp/x-swarm-doctor-plugin-'));
  const wakeDir = realpathSync(mkdtempSync('/tmp/x-swarm-doctor-wake-'));
  const recentPath = join(fakePlugin, 'recent-workspaces.json');
  try {
    await initRepo(repo);
    const dbPath = join(repo, '.x-swarm/board.db');
    const db = openBoardDb(dbPath);
    await initSwarm(db, repo, 'doctor test', { dynamic: true });
    db.close();
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    // Create mismatched manifests in fakePlugin
    mkdirSync(join(fakePlugin, 'sidecars/xswarm_panel'), { recursive: true });
    writeFileSync(join(fakePlugin, 'plugin.json'), JSON.stringify({ name: 'x-swarm', version: '1.0.0' }));
    writeFileSync(join(fakePlugin, 'package.json'), JSON.stringify({ name: 'x-swarm', version: '0.9.9' }));
    writeFileSync(join(fakePlugin, 'hooks.json'), JSON.stringify({}));
    writeFileSync(join(fakePlugin, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
    writeFileSync(join(fakePlugin, 'sidecars/xswarm_panel/sidecar.json'), JSON.stringify({}));
    writeFileSync(recentPath, JSON.stringify({ workspaces: ['/nonexistent/stale-repo', repo] }));

    const report = await runSwarmDoctor({
      repoRoot: repo,
      pluginRoot: fakePlugin,
      wakeDir,
      recentWorkspacesPath: recentPath,
      catalogOptions: {
        checkInstalled: bin => bin === 'codex',
        codexHome: fakePlugin,
        claudeDir: fakePlugin,
        agySettingsPath: join(fakePlugin, 'no-agy.json'),
        agyCachePath: join(fakePlugin, 'no-cache.json'),
      },
      detectCodexFn: async () => ({ compat: 'legacy', enableNetworkProxyFlag: false }),
    });
    assert.equal(report.overall, 'warn');
    assert.equal(report.checks.find(c => c.id === 'plugin_consistency')?.status, 'warn');
    assert.equal(report.checks.find(c => c.id === 'drivers_and_sandbox')?.status, 'warn');
    assert.equal(report.checks.find(c => c.id === 'board_and_sqlite')?.status, 'ok');
    assert.equal(report.checks.find(c => c.id === 'recent_workspaces')?.status, 'warn');
    // Zero side-files created on closed WAL DB
    assert.equal(existsSync(`${dbPath}-wal`), false);
    assert.equal(existsSync(`${dbPath}-shm`), false);

    // Reject unknown fix action
    await assert.rejects(() => applyDoctorFix('drop_database', { repoRoot: repo }), /Unsupported doctor fix/);

    // Apply allowlisted prune_recent_workspaces fix
    const fixed = await applyDoctorFix('prune_recent_workspaces', {
      repoRoot: repo,
      pluginRoot: fakePlugin,
      wakeDir,
      recentWorkspacesPath: recentPath,
      catalogOptions: {
        checkInstalled: bin => bin === 'codex',
        codexHome: fakePlugin,
        claudeDir: fakePlugin,
        agySettingsPath: join(fakePlugin, 'no-agy.json'),
        agyCachePath: join(fakePlugin, 'no-cache.json'),
      },
      detectCodexFn: async () => ({ compat: 'v2', enableNetworkProxyFlag: true }),
    });
    assert.equal(fixed.fixed, true);
    assert.equal((fixed.details as { removed: number }).removed, 1);
    assert.equal(fixed.report.checks.find(c => c.id === 'recent_workspaces')?.status, 'ok');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakePlugin, { recursive: true, force: true });
    rmSync(wakeDir, { recursive: true, force: true });
  }
});
