#!/usr/bin/env node
// Standalone stdio MCP handshake & contract verification script (zero external dependencies).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = realpathSync(mkdtempSync('/tmp/x-swarm-verify-mcp-'));
const serverPath = resolve('src/mcp/server.ts');

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'verify@x-swarm.local'], { stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'X-Swarm Verify'], { stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), 'verify mcp\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'pipe' });
}

async function run() {
  initGitRepo(repoRoot);
  const proc = spawn(process.execPath, [serverPath, '--coordinator'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const replies = new Map();
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  proc.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) replies.set(msg.id, msg);
    }
  });

  const rpc = async (id, method, params = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (replies.has(id)) return replies.get(id);
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for MCP reply id=${id} (${method}). stderr=${stderr}`);
  };

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'verify-mcp', version: '1.0.0' },
    });
    assert.equal(init.result?.serverInfo?.name, 'x_swarm');

    const listed = await rpc(2, 'tools/list');
    const tools = listed.result?.tools ?? [];
    const byName = new Map(tools.map(t => [t.name, t]));
    for (const required of ['swarm_init', 'swarm_status', 'swarm_wait', 'swarm_doctor', 'swarm_bind_lead', 'worktree_preflight', 'board_post']) {
      assert.ok(byName.has(required), `Missing tool: ${required}`);
    }
    for (const ro of ['swarm_wait', 'swarm_status', 'board_read', 'get_worktree_diff', 'swarm_doctor', 'worktree_preflight']) {
      assert.equal(byName.get(ro)?.annotations?.readOnlyHint, true, `${ro} should set readOnlyHint=true`);
    }

    // Doctor must work BEFORE swarm_init creates board.db.
    const doctorCall = await rpc(3, 'tools/call', {
      name: 'swarm_doctor',
      arguments: { repo_root: repoRoot },
    });
    assert.ok(!doctorCall.result?.isError, `swarm_doctor failed: ${JSON.stringify(doctorCall)}`);
    const doctorReport = JSON.parse(doctorCall.result.content[0].text);
    assert.ok(Array.isArray(doctorReport.checks) && doctorReport.checks.length >= 5);

    const initSwarm = await rpc(4, 'tools/call', {
      name: 'swarm_init',
      arguments: { repo_root: repoRoot, goal: 'mcp-verify-smoke' },
    });
    assert.ok(!initSwarm.result?.isError, `swarm_init failed: ${JSON.stringify(initSwarm)}`);
    const created = JSON.parse(initSwarm.result.content[0].text);
    assert.equal(created.status, 'ACTIVE');

    const status = await rpc(5, 'tools/call', {
      name: 'swarm_status',
      arguments: { repo_root: repoRoot, swarm_id: created.swarm_id },
    });
    assert.ok(!status.result?.isError);
    const statusJson = JSON.parse(status.result.content[0].text);
    assert.equal(statusJson.swarm_id, created.swarm_id);
    assert.ok(statusJson.usage && statusJson.wake_health);

    const preflightMissing = await rpc(6, 'tools/call', {
      name: 'worktree_preflight',
      arguments: { repo_root: repoRoot, swarm_id: created.swarm_id, member_id: 'coordinator' },
    });
    assert.equal(preflightMissing.result?.isError, true);
    assert.equal(JSON.parse(preflightMissing.result.content[0].text).code, 'NO_WORKTREE');

    proc.stdin.end();
    await once(proc, 'exit');
    console.log(`verify-mcp PASS (${tools.length} tools verified, doctor overall=${doctorReport.overall})`);
  } finally {
    if (!proc.killed && proc.exitCode === null) proc.kill('SIGTERM');
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error('verify-mcp FAIL:', err);
  process.exitCode = 1;
});
