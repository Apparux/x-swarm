import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { assertClean, createMcpClient, git, initRepo, peer, trackChildren } from './helpers.ts';
import { getMember, getSwarm, openBoardDb } from '../src/db/board.ts';
import { X_SWARM_COORDINATOR_TOOLS, X_SWARM_TOOLS } from '../src/drivers/types.ts';
import { createWorktree } from '../src/orchestrator/worktree.ts';
import { readView } from '../src/sidecar/snapshot.ts';

type Call = (name: string, args?: Record<string, unknown>, error?: string) => Promise<any>;
async function withControl(run: (call: Call, db: ReturnType<typeof openBoardDb>, root: string, id: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-control-'));
  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'm2-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
  });
  const call: Call = async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    assert.ok(Array.isArray(result.content));
    const value = JSON.parse(result.content[0].text);
    assert.equal(!!result.isError, !!error, `${name}: ${value.error ?? 'expected rejection'}`);
    if (error) assert.equal(value.code, error);
    return value;
  };
  try {
    await initRepo(root);
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [...X_SWARM_TOOLS, ...X_SWARM_COORDINATOR_TOOLS].sort());
    for (const tool of tools) {
      assert.match(tool.description!, /显式.*\/xswarm.*ACTIVE/);
      assert.ok(tool.inputSchema.required?.includes('repo_root'));
    }
    await call('swarm_status', {}, 'UNKNOWN_SWARM');
    assert.ok(!existsSync(join(root, '.x-swarm')));
    const { swarm_id } = await call('swarm_init', { goal: 'integration', preset_path: 'presets/default-ultra.yaml' });
    const db = openBoardDb(join(root, '.x-swarm/board.db'));
    try { await run(call, db, root, swarm_id); } finally { db.close(); }
  } finally {
    try { await client.close(); children.check(); } finally { rmSync(root, { recursive: true }); }
  }
}

const vote = { stage: 'PRE_AUDIT', round: 1, verdict: 'APPROVE', target_member_id: 'worker_a',
  reason: 'verified against the agreed scope', finding_ref: 'report:1' };

test('stateless stdio, ultra roster, real switches, delivery guards and DEFER vs distinct fix rounds', () =>
  withControl(async (call, db, root, id) => {
    const status = await call('swarm_status', { swarm_id: id });
    assert.equal(status.repo_root, root);
    assert.equal(status.preset_name, 'default-ultra');
    assert.deepEqual(status.members.map((m: { member_id: string }) => m.member_id), ['coordinator', 'worker_a', 'worker_b', 'v1']);
    await call('swarm_status', { swarm_id: 'missing' }, 'UNKNOWN_SWARM');
    db.exec("UPDATE members SET session_id='previous'");
    for (const member_id of ['worker_a', 'worker_b']) {
      const result = await call('switch_member', { member_id, driver: 'agy', model: 'gemini-4-neon-high', effort: null });
      assert.ok(result.session_cleared);
      assert.equal(getMember(db, id, member_id).session_id, null);
    }
    await call('switch_member', { member_id: 'v1', driver: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    assert.equal(getMember(db, id, 'v1').session_id, 'previous');
    assert.equal(getMember(db, id, 'v1').model, 'gpt-6.1-sol');
    await call('swarm_dispatch', { member_id: 'worker_a', prompt: 'write' }, 'AUDIT_REQUIRED');
    await call('swarm_blind_round', { blind_group: 'g', prompts: { worker_a: 'a', missing: 'b' } }, 'UNKNOWN_MEMBER');
    await call('cast_verdict', { ...vote, reason: ' ' }, 'INVALID_ARGUMENT');
    await call('cast_verdict', { ...vote, finding_ref: '' }, 'INVALID_ARGUMENT');
    for (const round of [1, 2, 3]) {
      const v = await call('cast_verdict', { ...vote, round, verdict: 'DEFER' });
      assert.equal(v.halted, false);
      assert.equal(v.unconverged_rounds, 0);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM audit_verdicts WHERE verdict='DEFER'").get()?.n, 3);
    await call('cast_verdict', vote);
    await call('swarm_resume_feedback', { member_ids: ['worker_a'], summary: 'ready', user_verbatim: 'go' }, 'NO_SESSION');
    for (const round of [1, 2, 3]) await call('cast_verdict', { ...vote, round, verdict: 'ACCEPT_FIX' });
    await call('swarm_dispatch', { member_id: 'v1', prompt: 'review' }, 'SWARM_HALTED');
    assert.equal((await call('board_read')).swarm_status, 'HALTED');
  }));

test('same-repository init reports the active ID and permits a new swarm after halt', () =>
  withControl(async (call, db, _, id) => {
    const duplicate = await call('swarm_init', { goal: 'duplicate' }, 'SWARM_ALREADY_ACTIVE');
    assert.equal(duplicate.details.swarm_id, id);
    assert.equal(db.prepare("SELECT count(*) n FROM swarms WHERE status='ACTIVE'").get()?.n, 1);
    db.prepare("UPDATE swarms SET status='HALTED' WHERE id=?").run(id);
    const next = await call('swarm_init', { goal: 'next' });
    assert.notEqual(next.swarm_id, id);
    assert.equal(getSwarm(db, next.swarm_id).status, 'ACTIVE');
    assert.equal(getSwarm(db, next.swarm_id).preset_name, 'dynamic');
    assert.ok(Array.isArray(next.agent_pool) && next.agent_pool.length >= 1);
  }));

test('verifier approvals cannot authorize writes or finish; final must follow pre and survive no later fix', () =>
  withControl(async (call, _, root, id) => {
    const verifier = peer(root, id, 'v1');
    const final = { ...vote, stage: 'FINAL_AUDIT' };
    try {
      await verifier.client.connect(verifier.transport);
      await verifier.call('cast_verdict', vote);
      await verifier.call('cast_verdict', final);
      await call('swarm_dispatch', { member_id: 'worker_a', prompt: 'write', resume: true }, 'AUDIT_REQUIRED');
      assert.match((await call('swarm_finish', {}, 'AUDIT_REQUIRED')).error, /PRE_AUDIT/);
      await call('cast_verdict', final);
      await call('cast_verdict', vote);
      assert.match((await call('swarm_finish', {}, 'AUDIT_REQUIRED')).error, /FINAL_AUDIT/);
      await call('cast_verdict', final);
      await verifier.call('cast_verdict', { ...final, verdict: 'ACCEPT_FIX' });
      assert.match((await call('swarm_finish', {}, 'AUDIT_REQUIRED')).error, /FINAL_AUDIT/);
      await call('cast_verdict', { ...final, round: 2 });
      assert.equal((await call('swarm_finish')).status, 'COMPLETED');
    } finally { await verifier.client.close(); }
  }));

test('UTF-8 message caps, default page, event-boundary continuations and oversized single preview', () =>
  withControl(async call => {
    const ids = [];
    for (let i = 0; i < 22; i++) {
      const event = await call('board_post', { content: '你好'.repeat(100), sender_id: 'v1' });
      assert.equal(event.sender_id, 'coordinator');
      ids.push(event.event_id);
    }
    assert.equal((await call('board_read')).events.length, 20);
    const content = '🚀'.repeat(16384);
    for (const name of ['board_post', 'blind_submit']) {
      const rejected = await call(name, { content: content + 'x', blind_group: 'g' }, 'INVALID_ARGUMENT');
      assert.match(rejected.error, /路径与摘要/);
      ids.push((await call(name, { content, blind_group: 'g' })).event_id);
    }
    const seen = [];
    let after_id = 0, oversized = 0;
    for (;;) {
      const page = await call('board_read', { after_id, max_bytes: 2048 });
      assert.ok(Buffer.byteLength(JSON.stringify(page.events)) <= 2048);
      if (!page.events.length) { assert.equal(page.truncated, false); break; }
      assert.ok(page.truncated && page.next_after_id > after_id);
      assert.equal(page.next_after_id, page.events.at(-1).id);
      for (const event of page.events) {
        seen.push(event.id);
        const payload = JSON.parse(event.payload_json);
        if (payload.truncated) { oversized++; assert.ok(payload.preview.includes('🚀') && payload.preview.isWellFormed()); }
        else assert.equal(payload.content, '你好'.repeat(100));
      }
      after_id = page.next_after_id;
    }
    assert.equal(oversized, 2);
    assert.deepEqual(seen, ids);
    assert.equal((await call('board_read', { after_id: ids[20], max_bytes: 262144 })).truncated, false);
    const preview = await call('board_read', { after_id: ids[21], max_bytes: 1024 });
    assert.equal(preview.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(preview.events)) <= 1024);
    for (const max_bytes of [1, 1000, 1023]) {
      assert.deepEqual(await call('board_read', { after_id: ids[21], max_bytes }), preview);
    }
    for (const max_bytes of [-1, 0, 1.5, 1024.5, 262145]) {
      await call('board_read', { max_bytes }, 'INVALID_ARGUMENT');
    }
  }));

for (const integrate of ['merge', 'cherry-pick']) {
  test(`finish protects busy, dirty and unmerged worktrees, then accepts ${integrate}`, () =>
    withControl(async (call, db, root, id) => {
      await call('swarm_finish', {}, 'AUDIT_REQUIRED');
      await call('cast_verdict', vote);
      const before = await call('swarm_finish', {}, 'AUDIT_REQUIRED');
      assert.match(before.error, /FINAL_AUDIT/);
      const { worktreePath: wt, branchName } = await createWorktree(root, id, 'worker_a', getSwarm(db, id).base_commit);
      db.prepare("UPDATE members SET worktree_path=?, branch_name=? WHERE member_id='worker_a'").run(wt, branchName);
      writeFileSync(join(wt, 'work.txt'), 'implementation');
      assert.deepEqual((await call('get_worktree_diff', { member_id: 'worker_a' })).untracked_files, ['work.txt']);
      await call('cast_verdict', { ...vote, stage: 'FINAL_AUDIT' });
      db.exec("UPDATE members SET status='working' WHERE member_id='worker_a'");
      await call('swarm_finish', {}, 'MEMBER_BUSY');
      db.exec("UPDATE members SET status='waiting'");
      await call('swarm_finish', {}, 'UNSAFE_WORKTREE');
      await git(wt, 'add', 'work.txt');
      await git(wt, 'commit', '-qm', 'implementation');
      await call('swarm_finish', {}, 'UNMERGED_WORKTREE');
      assert.ok(existsSync(join(wt, 'work.txt')));
      assert.equal(getSwarm(db, id).status, 'ACTIVE');
      if (integrate === 'merge') {
        const target = (await git(root, 'branch', '--show-current')).trim();
        const tip = await git(root, 'rev-parse', branchName);
        const binding = getMember(db, id, 'worker_a');
        for (const args of [['--detach', branchName], ['-c', 'x-swarm/preview']]) {
          await git(root, 'switch', ...args);
          await call('swarm_finish', {}, 'UNMERGED_WORKTREE');
          assert.ok(existsSync(join(wt, 'work.txt')));
          assert.equal(await git(root, 'rev-parse', branchName), tip);
          assert.deepEqual(getMember(db, id, 'worker_a'), binding);
          assert.equal(getSwarm(db, id).status, 'ACTIVE');
        }
        await git(root, 'switch', target);
      }
      await git(root, 'commit', '--allow-empty', '-qm', 'unrelated');
      await git(root, integrate, branchName);
      mkdirSync(join(wt, '.x-swarm'));
      writeFileSync(join(wt, '.x-swarm/build.cache'), 'ignored by the fixture repository');
      if (integrate === 'merge') {
        await git(root, 'branch', '-d', 'x-swarm/preview');
        const lock = join(root, '.git/refs/heads', `${branchName}.lock`);
        writeFileSync(lock, '', { flag: 'wx' });
        await call('swarm_finish', {}, 'TOOL_ERROR');
        assert.equal(getSwarm(db, id).status, 'ACTIVE');
        assert.equal(getMember(db, id, 'worker_a').worktree_path, null);
        assert.equal(getMember(db, id, 'worker_a').branch_name, branchName);
        unlinkSync(lock);
      }
      assert.equal((await call('swarm_finish')).status, 'COMPLETED');
      assert.equal(getSwarm(db, id).status, 'COMPLETED');
      assert.equal(getMember(db, id, 'worker_a').worktree_path, null);
      await assertClean(root);
    }));
}

test('dynamic swarm_init starts coordinator-only and add_member/remove_member rotate across custom defaults', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-dynamic-'));
  const defaultsPath = join(root, 'defaults.json');
  writeFileSync(defaultsPath, JSON.stringify({
    coordinator: { driver: 'agy', model: 'gemini-4-neon-xhigh', effort: null },
    worker_pool: [
      { driver: 'agy', model: 'gemini-4-neon-high', effort: null },
      { driver: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    ],
    verifier: { driver: 'claude', model: 'opus', effort: 'max' },
  }));
  const { client, transport } = createMcpClient({
    name: 'm4-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: { X_SWARM_DEFAULTS_PATH: defaultsPath },
  });
  const call: Call = async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    const value = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(!!result.isError, !!error, `${name}: ${value.error ?? 'expected rejection'}`);
    if (error) assert.equal(value.code, error);
    return value;
  };
  try {
    await initRepo(root);
    await client.connect(transport);
    const { swarm_id } = await call('swarm_init', { goal: 'dynamic roster', dynamic: true });
    const initStatus = await call('swarm_status', { swarm_id });
    assert.equal(initStatus.preset_name, 'dynamic');
    assert.deepEqual(initStatus.members.map((m: { member_id: string }) => m.member_id), ['coordinator']);
    const backend = await call('add_member', { swarm_id, member_id: 'backend', role: 'worker' });
    const frontend = await call('add_member', { swarm_id, member_id: 'frontend', role: 'worker' });
    const auditor = await call('add_member', { swarm_id, member_id: 'auditor', role: 'verifier', mode: 'write' });
    assert.equal(backend.driver, 'agy');
    assert.equal(backend.model, 'gemini-4-neon-high');
    assert.equal(frontend.driver, 'codex');
    assert.equal(frontend.model, 'gpt-6.1-sol');
    assert.equal(auditor.driver, 'claude');
    assert.equal(auditor.mode, 'readonly');
    await call('add_member', { swarm_id, member_id: 'backend', role: 'worker' }, 'DUPLICATE_MEMBER');
    await call('remove_member', { swarm_id, member_id: 'coordinator' }, 'FORBIDDEN_ROLE');
    const removed = await call('remove_member', { swarm_id, member_id: 'frontend' });
    assert.equal(removed.removed, true);
    const after = await call('swarm_status', { swarm_id });
    assert.deepEqual(after.members.map((m: { member_id: string }) => m.member_id), ['coordinator', 'backend', 'auditor']);
  } finally {
    await client.close();
    rmSync(root, { recursive: true });
  }
});

test('swarm_init defaults to dynamic coordinator-only and routes members flexibly by candidate agent_pool profile_id', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-pool-'));
  const defaultsPath = join(root, 'defaults.json');
  writeFileSync(defaultsPath, JSON.stringify({
    coordinator_profile_id: 'opus-lead',
    agent_pool: [
      {
        id: 'opus-lead', label: 'Opus 统筹', driver: 'claude', model: 'opus', effort: 'high',
        roles: ['coordinator', 'worker', 'verifier'], specialty: '统筹规划、架构设计', enabled: true,
      },
      {
        id: 'gemini-fe', label: 'Gemini 前端', driver: 'agy', model: 'gemini-4-neon-high', effort: null,
        roles: ['worker'], specialty: '前端 UI / 交互 / CSS', enabled: true,
      },
      {
        id: 'gpt-be', label: 'GPT 后端', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh',
        roles: ['worker', 'verifier'], specialty: '后端 API / 算法 / 红队审查', enabled: true,
      },
      {
        id: 'disabled-agent', label: '停用项', driver: 'agy', model: null, effort: null,
        roles: ['worker'], specialty: '停用', enabled: false,
      },
    ],
  }));
  const { client, transport } = createMcpClient({
    name: 'pool-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: { X_SWARM_DEFAULTS_PATH: defaultsPath },
  });
  const call: Call = async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    const value = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(!!result.isError, !!error, `${name}: ${value.error ?? 'expected rejection'}`);
    if (error) assert.equal(value.code, error);
    return value;
  };
  try {
    await initRepo(root);
    await client.connect(transport);
    // Omitting `dynamic` now defaults to dynamic coordinator-only (no hardcoded default-ultra members)
    const init = await call('swarm_init', { goal: 'full-stack feature' });
    assert.equal(init.status, 'ACTIVE');
    assert.equal(init.ui_link, '[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)');
    assert.equal(typeof init.ui_hint, 'string');
    assert.ok(init.ui_hint.includes('ui_link'));
    assert.deepEqual(init.agent_pool.map((p: { id: string }) => p.id), ['opus-lead', 'gemini-fe', 'gpt-be']);
    const status = await call('swarm_status', { swarm_id: init.swarm_id });
    assert.equal(status.preset_name, 'dynamic');
    assert.equal(status.ui_link, '[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)');
    assert.equal(status.members.length, 1);
    assert.equal(status.members[0].member_id, 'coordinator');
    assert.equal(status.members[0].driver, 'claude');
    assert.equal(status.members[0].model, 'opus');
    assert.deepEqual(status.agent_pool.map((p: { id: string }) => p.id), ['opus-lead', 'gemini-fe', 'gpt-be']);
    assert.ok(readFileSync(resolve('skills/xswarm/SKILL.md'), 'utf8').includes('[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)'));
    assert.ok(readFileSync(resolve('rules/gatekeeper.md'), 'utf8').includes('[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)'));

    // Spawn 2 parallel Gemini frontend workers + 1 GPT backend worker + 2 distinct Verifiers flexibly
    const fe1 = await call('add_member', { swarm_id: init.swarm_id, member_id: 'fe_nav', role: 'worker', profile_id: 'gemini-fe' });
    const fe2 = await call('add_member', { swarm_id: init.swarm_id, member_id: 'fe_panel', role: 'worker', profile_id: 'gemini-fe' });
    const be = await call('add_member', { swarm_id: init.swarm_id, member_id: 'be_api', role: 'worker', profile_id: 'gpt-be' });
    const v1 = await call('add_member', { swarm_id: init.swarm_id, member_id: 'v_static', role: 'verifier', mode: 'readonly', profile_id: 'gpt-be' });
    const v2 = await call('add_member', { swarm_id: init.swarm_id, member_id: 'v_arch', role: 'verifier', mode: 'verify', profile_id: 'opus-lead' });
    assert.equal(fe1.driver, 'agy');
    assert.equal(fe2.driver, 'agy');
    assert.equal(be.driver, 'codex');
    assert.equal(v1.driver, 'codex');
    assert.equal(v1.mode, 'readonly');
    assert.equal(v2.driver, 'claude');
    assert.equal(v2.mode, 'verify');

    // Role guard, disabled guard & strict profile_id lock
    await call('add_member', { swarm_id: init.swarm_id, member_id: 'bad_v', role: 'verifier', profile_id: 'gemini-fe' }, 'INVALID_ARGUMENT');
    await call('add_member', { swarm_id: init.swarm_id, member_id: 'bad_w', role: 'worker', profile_id: 'disabled-agent' }, 'INVALID_ARGUMENT');
    await call('add_member', { swarm_id: init.swarm_id, member_id: 'bad_eff', role: 'verifier', profile_id: 'gpt-be', effort: 'medium' }, 'INVALID_ARGUMENT');
    await call('add_member', { swarm_id: init.swarm_id, member_id: 'bad_eff_null', role: 'verifier', profile_id: 'gpt-be', effort: null }, 'INVALID_ARGUMENT');
    await call('add_member', { swarm_id: init.swarm_id, member_id: 'bad_model', role: 'worker', profile_id: 'gemini-fe', model: 'gemini-4-neon-low' }, 'INVALID_ARGUMENT');
    await call('switch_member', { swarm_id: init.swarm_id, member_id: 'be_api', profile_id: 'gpt-be', effort: 'low' }, 'INVALID_ARGUMENT');

    // switch_member supports switching via profile_id
    const switched = await call('switch_member', { swarm_id: init.swarm_id, member_id: 'be_api', profile_id: 'opus-lead' });
    assert.equal(switched.driver, 'claude');
    assert.equal(switched.model, 'opus');
    assert.equal(switched.profile_id, 'opus-lead');
  } finally {
    await client.close();
    rmSync(root, { recursive: true });
  }
});

test('swarm_init, swarm_status, add_member and switch_member surface effective_effort and codex low-fallback warning', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-eff-mcp-'));
  const codexHome = join(root, '.codex-mock');
  const defaultsPath = join(root, 'defaults.json');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n');
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-12-16T00:00:00Z',
    models: [
      {
        slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
      },
    ],
  }));
  writeFileSync(defaultsPath, JSON.stringify({
    coordinator_profile_id: 'agy-default',
    agent_pool: [
      { id: 'agy-default', driver: 'agy', model: 'gemini-4-neon-xhigh', effort: null, roles: ['coordinator'], enabled: true },
      { id: 'codex-default', driver: 'codex', model: null, effort: null, roles: ['worker', 'verifier'], enabled: true },
    ],
  }));

  const { client, transport } = createMcpClient({
    name: 'eff-warn-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: { X_SWARM_DEFAULTS_PATH: defaultsPath, CODEX_HOME: codexHome },
  });
  const call: Call = async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    const value = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(!!result.isError, !!error, `${name}: ${value.error ?? 'expected rejection'}`);
    if (error) assert.equal(value.code, error);
    return value;
  };
  try {
    await initRepo(root);
    await client.connect(transport);
    const init = await call('swarm_init', { goal: 'check effective effort' });
    const codexProfile = init.agent_pool.find((p: { id: string }) => p.id === 'codex-default');
    const agyProfile = init.agent_pool.find((p: { id: string }) => p.id === 'agy-default');
    assert.equal(codexProfile.effective_effort, 'low');
    assert.match(codexProfile.effort_warning, /model_reasoning_effort.*low/);
    assert.equal(agyProfile.effective_effort, 'xhigh');
    assert.equal(agyProfile.effort_warning, undefined);

    const added = await call('add_member', { swarm_id: init.swarm_id, member_id: 'auditor', role: 'verifier', profile_id: 'codex-default' });
    assert.equal(added.effective_effort, 'low');
    assert.match(added.effort_warning, /low/);

    const statusBefore = await call('swarm_status', { swarm_id: init.swarm_id });
    const auditorBefore = statusBefore.members.find((m: { member_id: string }) => m.member_id === 'auditor');
    assert.equal(auditorBefore.effective_effort, 'low');
    assert.match(auditorBefore.effort_warning, /low/);

    const switched = await call('switch_member', { swarm_id: init.swarm_id, member_id: 'auditor', driver: 'codex', effort: 'xhigh' });
    assert.equal(switched.effective_effort, 'xhigh');
    assert.equal(switched.effort_warning, undefined);

    const statusAfter = await call('swarm_status', { swarm_id: init.swarm_id });
    const auditorAfter = statusAfter.members.find((m: { member_id: string }) => m.member_id === 'auditor');
    assert.equal(auditorAfter.effective_effort, 'xhigh');
    assert.equal(auditorAfter.effort_warning, undefined);
  } finally {
    await client.close();
    rmSync(root, { recursive: true });
  }
});

test('MCP tools/list exposes readOnlyHint annotations on read-only tools for both coordinator and member servers', () =>
  withControl(async (_call, _db, root, id) => {
    const coord = createMcpClient({
      name: 'ann-coord-test',
      command: process.execPath,
      args: [resolve('src/mcp/server.ts'), '--coordinator'],
    });
    const memberPeer = peer(root, id, 'v1');
    try {
      await coord.client.connect(coord.transport);
      await memberPeer.client.connect(memberPeer.transport);

      const coordTools = (await coord.client.listTools()).tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
      const readOnlySet = new Set(['swarm_wait', 'swarm_status', 'board_read', 'get_worktree_diff', 'swarm_doctor', 'worktree_preflight']);
      for (const tool of coordTools) {
        if (readOnlySet.has(tool.name)) {
          assert.deepEqual(tool.annotations, {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          }, `${tool.name} must expose read-only annotations`);
        } else {
          assert.notEqual(tool.annotations?.readOnlyHint, true, `${tool.name} must not declare readOnlyHint: true`);
        }
      }

      const memberTools = (await memberPeer.client.listTools()).tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
      for (const tool of memberTools) {
        if (tool.name === 'board_read' || tool.name === 'get_worktree_diff') {
          assert.equal(tool.annotations?.readOnlyHint, true);
          assert.equal(tool.annotations?.idempotentHint, true);
        } else {
          assert.notEqual(tool.annotations?.readOnlyHint, true);
        }
      }
    } finally {
      await coord.client.close();
      await memberPeer.client.close();
    }
  }));

test('swarm_init wires pre_audit_max_rounds and final_audit_max_rounds into breaker_limits and cast_verdict enforcement', async () => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-breaker-mcp-'));
  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'breaker-mcp-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
  });
  const call: Call = async (name, args = {}, error) => {
    const result = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    const value = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(!!result.isError, !!error, `${name}: ${value.error ?? 'expected rejection'}`);
    if (error) assert.equal(value.code, error);
    return value;
  };
  try {
    await initRepo(root);
    await client.connect(transport);

    // Out-of-range breaker limits fail validation.
    await call('swarm_init', { goal: 'bad-min', pre_audit_max_rounds: 0 }, 'INVALID_ARGUMENT');
    await call('swarm_init', { goal: 'bad-max', final_audit_max_rounds: 11 }, 'INVALID_ARGUMENT');

    const init = await call('swarm_init', {
      goal: 'custom-stage-breakers',
      dynamic: true,
      pre_audit_max_rounds: 5,
      final_audit_max_rounds: 2,
      members: [{ member_id: 'worker_a', role: 'worker', driver: 'claude', mode: 'write' }],
    });
    assert.deepEqual(init.breaker_limits, { default: 3, PRE_AUDIT: 5, FINAL_AUDIT: 2 });

    const status = await call('swarm_status', { swarm_id: init.swarm_id });
    assert.deepEqual(status.breaker_limits, { default: 3, PRE_AUDIT: 5, FINAL_AUDIT: 2 });

    // PRE_AUDIT allows up to 4 ACCEPT_FIX rounds without halting when limit is 5.
    for (const round of [1, 2, 3, 4]) {
      const v = await call('cast_verdict', {
        swarm_id: init.swarm_id,
        stage: 'PRE_AUDIT',
        round,
        target_member_id: 'worker_a',
        verdict: 'ACCEPT_FIX',
        reason: `pre fix ${round}`,
        finding_ref: `event#${round}:1`,
      });
      assert.equal(v.halted, false);
      assert.equal(v.breaker_limit, 5);
      assert.equal(v.remaining_rounds, 5 - round);
    }
    const preApprove = await call('cast_verdict', {
      swarm_id: init.swarm_id,
      stage: 'PRE_AUDIT',
      round: 5,
      target_member_id: 'worker_a',
      verdict: 'APPROVE',
      reason: 'pre audit converged',
      finding_ref: 'event#5:ok',
    });
    assert.equal(preApprove.halted, false);
    assert.equal(preApprove.breaker_limit, 5);
    assert.equal(preApprove.remaining_rounds, 1);

    // FINAL_AUDIT halts on round 2 when final_audit_max_rounds is 2.
    const fin1 = await call('cast_verdict', {
      swarm_id: init.swarm_id,
      stage: 'FINAL_AUDIT',
      round: 1,
      target_member_id: 'worker_a',
      verdict: 'ACCEPT_FIX',
      reason: 'final fix 1',
      finding_ref: 'event#10:1',
    });
    assert.equal(fin1.halted, false);
    assert.equal(fin1.breaker_limit, 2);
    assert.equal(fin1.remaining_rounds, 1);

    const fin2 = await call('cast_verdict', {
      swarm_id: init.swarm_id,
      stage: 'FINAL_AUDIT',
      round: 2,
      target_member_id: 'worker_a',
      verdict: 'ACCEPT_FIX',
      reason: 'final fix 2',
      finding_ref: 'event#11:1',
    });
    assert.equal(fin2.halted, true);
    assert.equal(fin2.breaker_limit, 2);
    assert.equal(fin2.remaining_rounds, 0);
    assert.equal(fin2.swarm_status, 'HALTED');

    // Preset path also forwards pre_audit_max_rounds / final_audit_max_rounds.
    const initPreset = await call('swarm_init', {
      goal: 'preset-breaker-check',
      preset_path: 'presets/default-ultra.yaml',
      pre_audit_max_rounds: 4,
    });
    assert.deepEqual(initPreset.breaker_limits, { default: 3, PRE_AUDIT: 4, FINAL_AUDIT: 3 });
  } finally {
    await client.close();
    children.check();
    rmSync(root, { recursive: true });
  }
});

test('swarm_wait schema rejects ambiguous, duplicate, or invalid single vs multi-member combinations', () =>
  withControl(async (call, _db, _root, id) => {
    await call('swarm_wait', { swarm_id: id }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_id: 'worker_a', member_ids: ['worker_a'] }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_ids: [] }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_ids: ['worker_a', 'worker_a'] }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_ids: ['worker_a'], run_id: 'r1' }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_id: 'worker_a', mode: 'any' }, 'INVALID_ARGUMENT');
    await call('swarm_wait', { swarm_id: id, member_ids: ['worker_a', 'does_not_exist'] }, 'UNKNOWN_MEMBER');
  }));

test('Item #5 & #6: multi-worker FINAL_AUDIT gate, swarm_finish closing summary, and tool descriptions', () =>
  withControl(async (call, db, root, id) => {
    // 1. Verify tool descriptions document PRE_AUDIT vs per-worker FINAL_AUDIT contract and blind_reveal unpacking.
    const descClient = createMcpClient({
      name: 'desc-check-test',
      command: process.execPath,
      args: [resolve('src/mcp/server.ts'), '--coordinator'],
    });
    try {
      await descClient.client.connect(descClient.transport);
      const { tools } = await descClient.client.listTools();
      const castDesc = tools.find(t => t.name === 'cast_verdict')?.description ?? '';
      const finishDesc = tools.find(t => t.name === 'swarm_finish')?.description ?? '';
      const revealDesc = tools.find(t => t.name === 'blind_reveal')?.description ?? '';
      assert.match(castDesc, /PRE_AUDIT.*coordinator/i);
      assert.match(castDesc, /FINAL_AUDIT.*APPROVE.*each write worker/i);
      assert.match(finishDesc, /FINAL_AUDIT APPROVE.*missing_members/i);
      assert.match(finishDesc, /summary/i);
      assert.match(revealDesc, /content.*content_md_path/i);
      assert.match(revealDesc, /files.*payload_json/i);
    } finally {
      await descClient.client.close();
    }

    // 2. Bind two write workers with real worktrees/branches and merge both into target branch.
    const baseCommit = getSwarm(db, id).base_commit;
    const wtA = await createWorktree(root, id, 'worker_a', baseCommit);
    const wtB = await createWorktree(root, id, 'worker_b', baseCommit);
    db.prepare("UPDATE members SET worktree_path=?, branch_name=? WHERE swarm_id=? AND member_id='worker_a'")
      .run(wtA.worktreePath, wtA.branchName, id);
    db.prepare("UPDATE members SET worktree_path=?, branch_name=? WHERE swarm_id=? AND member_id='worker_b'")
      .run(wtB.worktreePath, wtB.branchName, id);

    writeFileSync(join(wtA.worktreePath, 'a.txt'), 'worker a work\n');
    await git(wtA.worktreePath, 'add', 'a.txt');
    await git(wtA.worktreePath, 'commit', '-qm', 'feat: worker a');

    writeFileSync(join(wtB.worktreePath, 'b.txt'), 'worker b work\n');
    await git(wtB.worktreePath, 'add', 'b.txt');
    await git(wtB.worktreePath, 'commit', '-qm', 'feat: worker b');

    await git(root, 'merge', wtA.branchName);
    await git(root, 'merge', wtB.branchName);

    // 3. Cast PRE_AUDIT verdicts across 2 rounds (including DEFER, REJECT_OVERENGINEERING, ACCEPT_FIX, APPROVE).
    const vPreDefer = await call('cast_verdict', {
      swarm_id: id, stage: 'PRE_AUDIT', round: 1, target_member_id: 'worker_a',
      verdict: 'DEFER', reason: 'defer telemetry cleanup', finding_ref: 'pre:r1:defer',
    });
    const vPreReject = await call('cast_verdict', {
      swarm_id: id, stage: 'PRE_AUDIT', round: 1, target_member_id: 'worker_b',
      verdict: 'REJECT_OVERENGINEERING', reason: 'skip speculative cache', finding_ref: 'pre:r1:reject',
    });
    await call('cast_verdict', {
      swarm_id: id, stage: 'PRE_AUDIT', round: 1, target_member_id: 'worker_a',
      verdict: 'ACCEPT_FIX', reason: 'tighten scope', finding_ref: 'pre:r1:fix',
    });
    await call('cast_verdict', {
      swarm_id: id, stage: 'PRE_AUDIT', round: 2, target_member_id: 'coordinator',
      verdict: 'APPROVE', reason: 'pre-audit scope approved', finding_ref: 'pre:r2:approve',
    });

    // 4. Approve ONLY worker_a in FINAL_AUDIT -> swarm_finish must reject listing ['worker_b'].
    await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 1, target_member_id: 'worker_a',
      verdict: 'APPROVE', reason: 'worker_a diff verified', finding_ref: 'fin:r1:a',
    });
    const missingB = await call('swarm_finish', { swarm_id: id }, 'AUDIT_REQUIRED');
    assert.match(missingB.error, /worker_b/);
    assert.equal(missingB.details.stage, 'FINAL_AUDIT');
    assert.deepEqual(missingB.details.missing_members, ['worker_b']);
    const snapMissingB = readView({ roots: [root], swarmId: id });
    assert.ok('stage' in snapMissingB && snapMissingB.stage);
    assert.equal(snapMissingB.stage.final_audit_approved, false);
    assert.equal(snapMissingB.stage.current, 'FINAL_AUDIT');

    // 5. Approve worker_b -> snapshot sees final_audit_approved=true; then cast FINAL_AUDIT ACCEPT_FIX targeting worker_a -> rejects ['worker_a'].
    const vFinDefer = await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 1, target_member_id: 'worker_b',
      verdict: 'DEFER', reason: 'minor naming suggestion', finding_ref: 'fin:r1:defer',
    });
    await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 1, target_member_id: 'worker_b',
      verdict: 'APPROVE', reason: 'worker_b diff verified', finding_ref: 'fin:r1:b',
    });
    const snapBothApproved = readView({ roots: [root], swarmId: id });
    assert.ok('stage' in snapBothApproved && snapBothApproved.stage);
    assert.equal(snapBothApproved.stage.final_audit_approved, true);
    assert.equal(snapBothApproved.stage.current, 'READY_TO_FINISH');

    await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 2, target_member_id: 'worker_a',
      verdict: 'ACCEPT_FIX', reason: 'add edge case assertion in worker_a', finding_ref: 'fin:r2:fix-a',
    });
    const missingA = await call('swarm_finish', { swarm_id: id }, 'AUDIT_REQUIRED');
    assert.match(missingA.error, /worker_a/);
    assert.deepEqual(missingA.details.missing_members, ['worker_a']);
    const snapMissingA = readView({ roots: [root], swarmId: id });
    assert.ok('stage' in snapMissingA && snapMissingA.stage);
    assert.equal(snapMissingA.stage.final_audit_approved, false);
    assert.equal(snapMissingA.stage.current, 'FINAL_AUDIT');

    // 6. Re-approve worker_a -> swarm_finish succeeds and returns closing summary.
    const vFinReject = await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 2, target_member_id: 'worker_a',
      verdict: 'REJECT_OVERENGINEERING', reason: 'do not add extra abstraction layer', finding_ref: 'fin:r2:reject-a',
    });
    await call('cast_verdict', {
      swarm_id: id, stage: 'FINAL_AUDIT', round: 2, target_member_id: 'worker_a',
      verdict: 'APPROVE', reason: 'worker_a re-verified', finding_ref: 'fin:r2:a',
    });
    const snapReady = readView({ roots: [root], swarmId: id });
    assert.ok('stage' in snapReady && snapReady.stage);
    assert.equal(snapReady.stage.final_audit_approved, true);
    assert.equal(snapReady.stage.current, 'READY_TO_FINISH');

    const finished = await call('swarm_finish', { swarm_id: id });
    assert.equal(finished.swarm_id, id);
    assert.equal(finished.status, 'COMPLETED');
    assert.deepEqual(finished.summary, {
      pre_audit_rounds: 2,
      final_audit_rounds: 2,
      verdict_counts: {
        ACCEPT_FIX: 2,
        REJECT_OVERENGINEERING: 2,
        DEFER: 2,
        APPROVE: 4,
      },
      deferred_items: [
        {
          id: vPreDefer.verdict_id,
          stage: 'PRE_AUDIT',
          round: 1,
          target_member_id: 'worker_a',
          finding_ref: 'pre:r1:defer',
          reason: 'defer telemetry cleanup',
        },
        {
          id: vFinDefer.verdict_id,
          stage: 'FINAL_AUDIT',
          round: 1,
          target_member_id: 'worker_b',
          finding_ref: 'fin:r1:defer',
          reason: 'minor naming suggestion',
        },
      ],
      rejected_items: [
        {
          id: vPreReject.verdict_id,
          stage: 'PRE_AUDIT',
          round: 1,
          target_member_id: 'worker_b',
          finding_ref: 'pre:r1:reject',
          reason: 'skip speculative cache',
        },
        {
          id: vFinReject.verdict_id,
          stage: 'FINAL_AUDIT',
          round: 2,
          target_member_id: 'worker_a',
          finding_ref: 'fin:r2:reject-a',
          reason: 'do not add extra abstraction layer',
        },
      ],
    });
    await assertClean(root);
  }));
