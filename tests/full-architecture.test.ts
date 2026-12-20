import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { git, initRepo } from './helpers.ts';
import { addMember, appendEvent, extractMentions, getMember, getSwarm, openBoardDb } from '../src/db/board.ts';
import { buildCodexArgs } from '../src/drivers/codex.ts';
import { getDriver } from '../src/drivers/index.ts';
import { X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS } from '../src/drivers/types.ts';
import { buildCoordinatorPrompt, resolveRosterPath } from '../src/orchestrator/coordinator.ts';
import { loadPreset } from '../src/orchestrator/preset.ts';
import { dispatchBlindRound, dispatchCoordinator, dispatchMember, initSwarm } from '../src/orchestrator/runner.ts';
import { createWorktree, resolveMemberTargetDir, snapshotWorktreeState } from '../src/orchestrator/worktree.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';
import { triggerCoordinatorTurn } from '../src/sidecar/snapshot.ts';

function tmpRepo(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-arch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('verify mode and coordinator MCP bindings build exact CLI flags across agy, claude, and codex', t => {
  const root = tmpRepo(t);
  const runtimeDir = join(root, '.x-swarm/runtime/v2');
  const mcp = {
    serverScriptPath: join(root, 'src/mcp/server.ts'),
    dbPath: join(root, '.x-swarm/board.db'),
    swarmId: 's1', memberId: 'v2', repoRoot: root, runtimeDir,
  };
  const wtDir = join(root, '.x-swarm/wt/worker_a');

  // Verify mode: allow running test commands, block editing business files
  const claudeVerify = getDriver('claude').buildArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp });
  assert.ok(claudeVerify.args.includes('Read,Glob,Grep,Bash'));
  assert.ok(claudeVerify.args.includes('--disallowedTools'));
  assert.ok(claudeVerify.args.includes('Edit,Write,NotebookEdit'));
  const claudeVerifySettings = JSON.parse(claudeVerify.args[claudeVerify.args.indexOf('--settings') + 1]);
  assert.deepEqual(claudeVerifySettings, { sandbox: { network: { allowLocalBinding: true } } });
  assert.equal('enabled' in claudeVerifySettings.sandbox, false);

  const agyVerify = getDriver('agy').buildArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp });
  const agySettings = JSON.parse(agyVerify.args[agyVerify.args.indexOf('--settings') + 1]);
  assert.ok(agySettings.permissions.allow.includes('command(*)'));
  assert.ok(agySettings.permissions.deny.includes('write_file(*)'));
  assert.ok(agySettings.permissions.deny.includes('edit_file(*)'));

  const codexVerify = getDriver('codex').buildArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp });
  assert.ok(codexVerify.args.includes('--enable') && codexVerify.args.includes('network_proxy'));
  assert.ok(codexVerify.args.includes('default_permissions="xswarm"'));
  assert.ok(codexVerify.args.includes('permissions.xswarm.extends=":read-only"'));
  assert.ok(codexVerify.args.includes('permissions.xswarm.network.enabled=true'));
  assert.ok(codexVerify.args.includes('permissions.xswarm.network.allow_local_binding=true'));
  assert.ok(codexVerify.args.includes('permissions.xswarm.network.mode="limited"'));
  assert.ok(!codexVerify.args.includes('-s'));
  assert.ok(codexVerify.args.includes('approval_policy="never"'));
  assert.ok(!codexVerify.args.includes('--dangerously-bypass-approvals-and-sandbox'));

  const codexVerifyLegacy = buildCodexArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp, sandboxCompat: 'legacy' });
  assert.equal(codexVerifyLegacy.args[codexVerifyLegacy.args.indexOf('-s') + 1], 'read-only');

  // Coordinator MCP binding: exposes --coordinator and all coordinator tools
  const coordMcp = { ...mcp, memberId: 'coordinator', runtimeDir: join(root, '.x-swarm/runtime/coordinator'), coordinator: true };
  getDriver('claude').buildArgs({ prompt: 'lead', mode: 'verify', targetDir: root, mcp: coordMcp });
  const claudeCfg = JSON.parse(readFileSync(join(coordMcp.runtimeDir, 'mcp.json'), 'utf8'));
  assert.deepEqual(claudeCfg.mcpServers.x_swarm.args, [coordMcp.serverScriptPath, '--coordinator']);
  assert.deepEqual(claudeCfg.mcpServers.x_swarm.env, {});

  getDriver('agy').buildArgs({ prompt: 'lead', mode: 'verify', targetDir: root, mcp: coordMcp });
  const agyCfg = JSON.parse(readFileSync(join(coordMcp.runtimeDir, '.agents/mcp_config.json'), 'utf8'));
  for (const tool of [...X_SWARM_TOOLS, ...X_SWARM_COORDINATOR_TOOLS]) {
    assert.deepEqual(agyCfg.mcpServers.x_swarm.tools[tool], { eager: true });
  }

  const codexCoord = getDriver('codex').buildArgs({ prompt: 'lead', mode: 'verify', targetDir: root, mcp: coordMcp });
  assert.ok(codexCoord.args.includes('approval_policy="never"'));
  assert.ok(codexCoord.args.includes(`mcp_servers.x_swarm.args=${JSON.stringify([coordMcp.serverScriptPath, '--coordinator'])}`));
  assert.ok(codexCoord.args.includes('mcp_servers.x_swarm.tools.swarm_wait.approval_mode="approve"'));
  assert.ok(codexCoord.args.includes('mcp_servers.x_swarm.tools.swarm_wake_mentions.approval_mode="approve"'));
  assert.ok(!codexCoord.args.some(a => a.startsWith('mcp_servers.x_swarm.env=')));
});

test('full-roster.yaml, project roster.yaml auto-discovery, and verify target worktree guard', async t => {
  const full = loadPreset('presets/full-roster.yaml');
  assert.equal(full.members.find(m => m.member_id === 'v1')?.mode, 'readonly');
  assert.equal(full.members.find(m => m.member_id === 'v2')?.mode, 'verify');

  const root = tmpRepo(t);
  await initRepo(root);
  const localRoster = join(root, '.x-swarm/roster.yaml');
  mkdirSync(join(root, '.x-swarm'), { recursive: true });
  writeFileSync(localRoster, readFileSync('presets/full-roster.yaml', 'utf8'));
  assert.equal(resolveRosterPath(root), localRoster);

  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'full-roster-goal', localRoster);
  assert.equal(getMember(db, swarmId, 'v2').mode, 'verify');

  // Verify verifier cannot be elevated to write, while verify mode is preserved
  const v3 = addMember({ db, swarmId, callerId: 'coordinator' }, {
    member_id: 'v3', role: 'verifier', driver: 'claude', mode: 'verify',
  });
  assert.equal(v3.mode, 'verify');

  // Worktree targeting & workspace pollution snapshot detection
  const baseCommit = (await git(root, 'rev-parse', 'HEAD')).trim();
  const wt = await createWorktree(root, swarmId, 'worker_a', baseCommit);
  assert.equal(resolveMemberTargetDir({ mode: 'verify', worktree_path: null }, root, wt.worktreePath), wt.worktreePath);
  assert.throws(() => resolveMemberTargetDir({ mode: 'verify', worktree_path: null }, root, root), /outside managed/);

  const before = await snapshotWorktreeState(wt.worktreePath);
  writeFileSync(join(wt.worktreePath, 'leak.tmp'), 'dirty');
  const after = await snapshotWorktreeState(wt.worktreePath);
  assert.notEqual(before, after);

  // Also detects content mutations on an already-dirty tracked file (U-09a)
  writeFileSync(join(wt.worktreePath, 'base.txt'), 'dirty-v1\n');
  const dirtyBefore = await snapshotWorktreeState(wt.worktreePath);
  writeFileSync(join(wt.worktreePath, 'base.txt'), 'dirty-v2\n');
  const dirtyAfter = await snapshotWorktreeState(wt.worktreePath);
  assert.notEqual(dirtyBefore, dirtyAfter);

  const prompt = buildCoordinatorPrompt(root, swarmId, 'full-roster-goal', '推进预审');
  assert.match(prompt, /Gatekeeper/);
  assert.match(prompt, /推进预审/);
});

test('extractMentions parses valid @member tokens without false positives on emails or sender', () => {
  const members = ['coordinator', 'worker_a', 'worker_b', 'v1', 'v2'];
  assert.deepEqual(
    extractMentions('请 @worker_a 和 @v2 核查，忽略 user@worker_b.com 和 @unknown 以及自己 @v1', members, 'v1'),
    ['worker_a', 'v2'],
  );
  assert.deepEqual(extractMentions('直接指定', members, 'coordinator', 'worker_b'), ['worker_b']);
});

test('sidecar GET /api/swarm/diffs and POST /api/swarm/board/post with @mentions work end-to-end', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'diff-and-mentions', 'presets/full-roster.yaml');
  const baseCommit = (await git(root, 'rev-parse', 'HEAD')).trim();
  const wt = await createWorktree(root, swarmId, 'worker_a', baseCommit);
  db.prepare('UPDATE members SET worktree_path=?, branch_name=? WHERE swarm_id=? AND member_id=?')
    .run(wt.worktreePath, wt.branchName, swarmId, 'worker_a');

  writeFileSync(join(wt.worktreePath, 'base.txt'), 'base\nadded line\n');
  await git(wt.worktreePath, 'add', 'base.txt');
  await git(wt.worktreePath, 'commit', '-qm', 'feat: add feature line');
  writeFileSync(join(wt.worktreePath, 'notes.txt'), 'untracked note\n');

  const app = await createSidecarServer({ port: 0, repoRoot: root, token: 'arch-token' });
  t.after(app.close);

  // GET /api/swarm/diffs
  const diffRes = await fetch(`${app.url}/api/swarm/diffs?repo_root=${encodeURIComponent(root)}&swarm_id=${swarmId}`);
  assert.equal(diffRes.status, 200);
  const diffBody = await diffRes.json();
  assert.equal(diffBody.empty, false);
  assert.equal(diffBody.diffs.length, 1);
  const d = diffBody.diffs[0];
  assert.equal(d.member_id, 'worker_a');
  assert.equal(d.stats.files, 1);
  assert.equal(d.stats.added, 1);
  assert.deepEqual(d.untracked_files, ['notes.txt']);
  assert.equal(d.commits.length, 1);
  assert.match(d.commits[0], /feat: add feature line/);
  assert.match(d.diff, /\+added line/);

  // POST /api/swarm/board/post requires token and extracts @mentions
  assert.equal((await fetch(`${app.url}/api/swarm/board/post`, { method: 'POST', body: '{}' })).status, 401);
  const postRes = await fetch(`${app.url}/api/swarm/board/post`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'arch-token' },
    body: JSON.stringify({
      repo_root: root, swarm_id: swarmId,
      content: '请 @worker_a 和 @v2 确认一下边界条件',
      stage: 'EXECUTION', wake: false,
    }),
  });
  assert.equal(postRes.status, 200);
  const postBody = await postRes.json();
  assert.deepEqual(postBody.mentions, ['worker_a', 'v2']);
  assert.deepEqual(postBody.waking, []);

  // POST /api/swarm/coordinator/run enforces token & busy guard
  assert.equal((await fetch(`${app.url}/api/swarm/coordinator/run`, { method: 'POST', body: '{}' })).status, 401);
  db.prepare("UPDATE members SET status='working' WHERE swarm_id=? AND member_id='coordinator'").run(swarmId);
  const busyCoord = await fetch(`${app.url}/api/swarm/coordinator/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'arch-token' },
    body: JSON.stringify({ repo_root: root, swarm_id: swarmId }),
  });
  assert.equal(busyCoord.status, 409);
});

test('graph.js supports timeline replay stepping from 0 to live and cleans up timers', () => {
  const created: Record<string, any>[] = [];
  function makeNode(tag: string) {
    const attrs: Record<string, string> = {};
    const children: any[] = [];
    const classes = new Set<string>();
    const node: Record<string, any> = {
      tag, attrs, children, textContent: '', value: '', disabled: false,
      classList: { toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); }, has: (n: string) => classes.has(n) },
      setAttribute(k: string, v: string) { attrs[k] = String(v); },
      append(...items: any[]) { children.push(...items); },
      replaceChildren(...items: any[]) { children.splice(0, children.length, ...items); },
      insertRow() {
        const row = makeNode('tr');
        row.insertCell = () => { const td = makeNode('td'); row.append(td); return td; };
        children.push(row);
        return row;
      },
    };
    created.push(node);
    return node;
  }
  const document = {
    createElement: makeNode,
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  let cleared = 0;
  const ctx: Record<string, any> = {
    document,
    setInterval: () => 123,
    clearInterval: () => { cleared++; },
  };
  ctx.globalThis = ctx;
  runInNewContext(readFileSync('src/sidecar/web/graph.js', 'utf8'), ctx);

  const container = makeNode('section');
  const members = [
    { member_id: 'coordinator', role: 'coordinator', driver: 'agy', mode: 'verify', status: 'waiting' },
    { member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write', status: 'waiting' },
    { member_id: 'v2', role: 'verifier', driver: 'codex', mode: 'verify', status: 'waiting' },
  ];
  const board = {
    events: [
      { id: 1, sender_id: 'worker_a', target_id: null, event_type: 'blind_draft', stage: 'DESIGN_BLIND', round: 1, blind_group: 'g1', payload: {} },
      { id: 2, sender_id: 'coordinator', target_id: null, event_type: 'blind_revealed', stage: 'blind', round: 1, blind_group: 'g1', payload: {} },
      { id: 3, sender_id: 'coordinator', target_id: null, event_type: 'message', stage: 'EXECUTION', round: 1, payload: { content: '@worker_a 开始', mentions: ['worker_a'] } },
      { id: 4, sender_id: 'v2', target_id: 'worker_a', event_type: 'verdict_cast', stage: 'FINAL_AUDIT', round: 1, payload: { verdict_id: 1, verdict: 'ACCEPT_FIX' } },
    ],
    verdicts: [{ id: 1, stage: 'FINAL_AUDIT', round: 1, reviewer_id: 'v2', target_member_id: 'worker_a', verdict: 'ACCEPT_FIX', reason: 'fix' }],
    blind_groups: [{ blind_group: 'g1', locked: false, submitted_members: ['worker_a'] }],
  };

  ctx.xSwarmDrawGraph(container, members, board, null, () => {});
  const slider = created.find(n => n.tag === 'input' && n.type === 'range')!;
  const firstBtn = created.find(n => n.tag === 'button' && n.textContent === '⏮')!;
  const nextBtn = created.find(n => n.tag === 'button' && n.textContent === '▶')!;
  const playBtn = created.find(n => n.tag === 'button' && n.title === '自动播放协作时间轴')!;
  assert.equal(slider.max, '4');
  assert.equal(slider.value, '4');

  // Rewind to step 0: zero edges rendered
  firstBtn.onclick();
  assert.equal(slider.value, '0');
  const stageHost = container.children[1];
  const svgAt0 = stageHost.children[1];
  assert.equal(svgAt0.children.filter((n: any) => n.tag === 'g' && String(n.attrs.class).includes('edge')).length, 0);

  // Step to 1 (blind_draft locked), 2 (revealed), 3 (@mention edge active)
  nextBtn.onclick();
  assert.match(stageHost.children.at(-1).textContent, /⛨ 隔离/);
  nextBtn.onclick();
  assert.match(stageHost.children.at(-1).textContent, /✓ 开牌/);
  nextBtn.onclick();
  const svgAt3 = stageHost.children[1];
  const activeEdges = svgAt3.children.filter((n: any) => n.tag === 'g' && String(n.attrs.class).includes('active'));
  assert.equal(activeEdges.length, 1);

  // Start and clean up replay timer
  playBtn.onclick();
  container._stopReplay();
  assert.equal(cleared, 1);
});

test('stop-audit-check.mjs dynamically names actual verifiers instead of hardcoded v1', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  await initSwarm(db, root, 'dynamic-hook-copy', {
    dynamic: true,
    members: [
      { member_id: 'impl', role: 'worker' },
      { member_id: 'auditor', role: 'verifier', mode: 'readonly' },
      { member_id: 'tester', role: 'verifier', mode: 'verify' },
    ],
  });
  db.close();
  const out = execFileSync(process.execPath, [resolve('hooks/stop-audit-check.mjs')], {
    input: JSON.stringify({ cwd: root, terminationReason: 'NO_TOOL_CALL' }),
    encoding: 'utf8',
  });
  const decision = JSON.parse(out);
  assert.equal(decision.decision, 'continue');
  assert.match(decision.reason, /auditor \/ tester/);
  assert.doesNotMatch(decision.reason, /派 v1/);
});

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

test('P0 U-01: MCP SIGTERM kills detached CLI process groups, resets working status, and never cross-swarm deadlocks', { timeout: 10000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarm1 = await initSwarm(db, root, 'sigterm-test', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'worker', driver: 'codex', mode: 'readonly' }],
  });

  const pidFile = join(root, '.x-swarm/fake-codex.pid');
  const binDir = makeFakeBin(t, 'codex', `#!/bin/sh
echo $$ > "${pidFile}"
sleep 20
`);
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };
  const mcp = spawn(process.execPath, [resolve('src/mcp/server.ts'), '--coordinator'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (mcp.exitCode === null && !mcp.killed) mcp.kill('SIGKILL'); });

  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'swarm_dispatch', arguments: { repo_root: root, swarm_id: swarm1, member_id: 'w1', prompt: 'wait', readonly: true } } }) + '\n');

  for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(50);
  assert.ok(existsSync(pidFile), 'fake codex should have started');
  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(childPid > 0);

  const exited = once(mcp, 'exit');
  mcp.kill('SIGTERM');
  const [exitCode] = await exited;
  assert.equal(exitCode, 0);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'detached CLI child must be terminated');
  assert.equal(getMember(db, swarm1, 'w1').status, 'error');

  // Even if an old HALTED swarm has a stale working row, a new ACTIVE swarm must NOT be blocked
  db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w1'").run(swarm1);
  db.prepare("UPDATE swarms SET status = 'HALTED' WHERE id = ?").run(swarm1);
  const swarm2 = await initSwarm(db, root, 'next-swarm', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'worker', driver: 'codex', mode: 'readonly' }],
  });

  const okBin = makeFakeBin(t, 'codex', `#!/bin/sh
echo '{"type":"thread.started","thread_id":"t-1"}'
echo '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"OK","phase":"final_answer"}}'
`);
  const prevPath = process.env.PATH;
  process.env.PATH = `${okBin}${delimiter}${prevPath ?? ''}`;
  t.after(() => { process.env.PATH = prevPath; });

  const res = await dispatchMember(db, swarm2, 'w1', 'ping', { readonly: true });
  assert.equal(res.text, 'OK');

  // Dead dispatcher PID in run.pid within the SAME ACTIVE swarm is automatically reaped
  db.prepare("UPDATE members SET status = 'working' WHERE swarm_id = ? AND member_id = 'w1'").run(swarm2);
  mkdirSync(join(root, '.x-swarm/runtime/w1'), { recursive: true });
  writeFileSync(join(root, '.x-swarm/runtime/w1/run.pid'), JSON.stringify({ pid: 999999, swarm_id: swarm2 }));
  const reaped = await dispatchMember(db, swarm2, 'w1', 'ping-again', { readonly: true });
  assert.equal(reaped.text, 'OK');
});

test('P0 U-02: dispatched coordinator can call swarm_finish via one-time run token while external callers remain blocked', { timeout: 10000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'coord-self-finish', {
    dynamic: true,
    members: [{ member_id: 'w1', role: 'worker', driver: 'claude', mode: 'readonly' }],
  });
  db.prepare("UPDATE members SET driver = 'claude' WHERE swarm_id = ? AND member_id = 'coordinator'").run(swarmId);
  const cast = db.prepare(`INSERT INTO audit_verdicts (swarm_id, stage, round, reviewer_id, target_member_id, verdict, reason, finding_ref)
    VALUES (?, ?, 1, 'coordinator', 'w1', 'APPROVE', 'ok', 'ref')`);
  cast.run(swarmId, 'PRE_AUDIT');
  cast.run(swarmId, 'FINAL_AUDIT');

  const logFile = join(root, '.x-swarm/coord-finish.json');
  const script = `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfg = JSON.parse(readFileSync(process.argv[mcpIdx + 1], 'utf8'));
const srv = cfg.mcpServers.x_swarm;
const reqs = [
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'swarm_finish', arguments: { repo_root: ${JSON.stringify(root)}, swarm_id: ${JSON.stringify(swarmId)} } } }),
].join('\\n') + '\\n';
const withoutToken = spawnSync(srv.command, srv.args, { input: reqs, encoding: 'utf8', env: { ...process.env, X_SWARM_COORDINATOR_RUN_TOKEN: '' } });
const withToken = spawnSync(srv.command, srv.args, { input: reqs, encoding: 'utf8', env: { ...process.env, ...srv.env } });
writeFileSync(${JSON.stringify(logFile)}, JSON.stringify({ without: withoutToken.stdout, with: withToken.stdout }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'coord-sess-1', result: 'DONE' }));
`;
  const binDir = makeFakeBin(t, 'claude', script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
  t.after(() => { process.env.PATH = prevPath; });

  const res = await dispatchCoordinator(db, swarmId, 'finish now');
  assert.equal(res.text, 'DONE');
  const recorded = JSON.parse(readFileSync(logFile, 'utf8'));
  const externalReply = recorded.without.trim().split('\n').map((l: string) => JSON.parse(l)).find((m: any) => m.id === 2);
  assert.equal(externalReply.result.isError, true);
  assert.equal(JSON.parse(externalReply.result.content[0].text).code, 'MEMBER_BUSY');

  const ownReply = recorded.with.trim().split('\n').map((l: string) => JSON.parse(l)).find((m: any) => m.id === 2);
  assert.ok(!ownReply.result.isError, recorded.with);
  assert.equal(JSON.parse(ownReply.result.content[0].text).status, 'COMPLETED');

  assert.equal(getSwarm(db, swarmId).status, 'COMPLETED');
  assert.equal(getMember(db, swarmId, 'coordinator').status, 'waiting');
  assert.ok(!existsSync(join(root, '.x-swarm/runtime/coordinator/coordinator-run.json')));
});

test('P0 U-03: opts.readonly=true forces readonly mode even on verify members (no Bash/command)', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'readonly-guard', 'presets/full-roster.yaml');

  const argsLog = join(root, '.x-swarm/claude-args.json');
  const script = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'v2-sess', result: 'OK' }));
`;
  const binDir = makeFakeBin(t, 'claude', script);
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
  t.after(() => { process.env.PATH = prevPath; });

  // Direct readonly dispatch on verify member v2
  await dispatchMember(db, swarmId, 'v2', 'audit only', { readonly: true });
  // Blind round involving verify member v2 and write member worker_b
  await dispatchBlindRound(db, swarmId, 'g1', { v2: 'blind v2', worker_b: 'blind b' });

  const calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
  assert.equal(calls.length, 3);
  for (const argv of calls) {
    assert.ok(argv.includes('Read,Glob,Grep'), `expected readonly tools in ${JSON.stringify(argv)}`);
    assert.ok(!argv.some(a => a.includes('Bash')), `Bash must never be granted when readonly=true: ${JSON.stringify(argv)}`);
  }
});

test('P0 U-04: Sidecar background tasks handle missing board.db inside try without unhandledRejection or recreating DB', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const dbPath = join(root, '.x-swarm/board.db');
  const db = openBoardDb(dbPath);
  const swarmId = await initSwarm(db, root, 'sidecar-bg-safe', { dynamic: true });
  db.close();

  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  let finished!: () => void;
  const done = new Promise<void>(r => { finished = r; });
  const { result } = triggerCoordinatorTurn({ repo_root: root, swarm_id: swarmId }, () => finished());
  assert.equal(result.started, true);
  // Delete board.db immediately after 202 before the async import resolves: must neither crash nor recreate DB (CR-01)
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  await done;
  await delay(50);

  assert.deepEqual(rejections, []);
  assert.ok(!existsSync(dbPath), 'Sidecar background task must not recreate missing board.db');
});

test('P1 U-10: stdio MCP server drains in-flight async tool calls before closing on stdin EOF', async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'eof', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'swarm_init', arguments: { repo_root: root, goal: 'eof-drain', dynamic: true } } }),
  ].join('\n') + '\n';
  const run = spawnSync(process.execPath, [resolve('src/mcp/server.ts'), '--coordinator'], { input: reqs, encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].id, 2);
  assert.ok(!replies[1].result.isError);
  assert.equal(JSON.parse(replies[1].result.content[0].text).status, 'ACTIVE');
});
