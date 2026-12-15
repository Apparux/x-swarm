import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { git, initRepo } from '../scripts/smoke-test.ts';
import { addMember, appendEvent, extractMentions, getMember, openBoardDb } from '../src/db/board.ts';
import { getDriver } from '../src/drivers/index.ts';
import { X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS } from '../src/drivers/types.ts';
import { buildCoordinatorPrompt, resolveRosterPath } from '../src/orchestrator/coordinator.ts';
import { loadPreset } from '../src/orchestrator/preset.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { createWorktree, resolveMemberTargetDir, snapshotWorktreeState } from '../src/orchestrator/worktree.ts';
import { createSidecarServer } from '../src/sidecar/server.ts';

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

  const agyVerify = getDriver('agy').buildArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp });
  const agySettings = JSON.parse(agyVerify.args[agyVerify.args.indexOf('--settings') + 1]);
  assert.ok(agySettings.permissions.allow.includes('command(*)'));
  assert.ok(agySettings.permissions.deny.includes('write_file(*)'));
  assert.ok(agySettings.permissions.deny.includes('edit_file(*)'));

  const codexVerify = getDriver('codex').buildArgs({ prompt: 'test', mode: 'verify', targetDir: wtDir, mcp });
  assert.equal(codexVerify.args[codexVerify.args.indexOf('-s') + 1], 'read-only');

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
  assert.ok(codexCoord.args.includes(`mcp_servers.x_swarm.args=${JSON.stringify([coordMcp.serverScriptPath, '--coordinator'])}`));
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
