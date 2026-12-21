import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createMcpClient, initRepo, trackChildren } from './helpers.ts';
import { BoardError, openBoardDb, SwarmHaltedError } from '../src/db/board.ts';
import { readLastRunRecord, writeLastRunRecord } from '../src/drivers/activity.ts';
import { parseAgy } from '../src/drivers/agy.ts';
import { diagnoseDriverError, formatFriendlyError, stripDriverErrorPrefix } from '../src/drivers/diagnostics.ts';
import { DriverError } from '../src/drivers/types.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { readView, shutdownBackgroundTasks, triggerCoordinatorTurn } from '../src/sidecar/snapshot.ts';

function tmpRepo(t: TestContext, prefix = '/tmp/x-swarm-diag-') {
  const root = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeBin(t: TestContext, name: string, script: string) {
  const binDir = realpathSync(mkdtempSync('/tmp/x-swarm-diag-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const target = join(binDir, name);
  writeFileSync(target, script, { mode: 0o755 });
  chmodSync(target, 0o755);
  return binDir;
}

function paneDom() {
  const controls: Record<string, any>[] = [];
  const elements = new Map<string, Record<string, any>>();
  function createElement(tag: string) {
    const children: unknown[] = [];
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const node: Record<string, any> = {
      tag,
      tagName: tag.toUpperCase(),
      children,
      firstChild: {},
      textContent: '',
      className: '',
      value: '',
      hidden: false,
      disabled: false,
      style: { setProperty() {} },
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, on?: boolean) { if (on ?? !classes.has(c)) classes.add(c); else classes.delete(c); },
        contains: (c: string) => classes.has(c),
      },
      append(...items: unknown[]) { children.push(...items); },
      replaceChildren(...items: unknown[]) { children.splice(0, children.length, ...items); },
      hasChildNodes: () => children.length > 0,
      querySelectorAll() { return []; },
      querySelector() { return null; },
    };
    controls.push(node);
    return node;
  }
  const document = {
    documentElement: { dataset: {} },
    createElement,
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, createElement(id));
      return elements.get(id)!;
    },
  };
  class Observer { observe() {} }
  const source = readFileSync('src/sidecar/web/app.js', 'utf8');
  const ui = runInNewContext(`${source}\n({apply, show})`, {
    document,
    URLSearchParams,
    location: { search: '' },
    clearTimeout,
    setTimeout,
    Option: class { value = ''; textContent = ''; constructor(t = '', v = '') { this.textContent = t; this.value = v; } },
    MutationObserver: Observer,
    ResizeObserver: Observer,
    matchMedia: () => ({}),
    requestAnimationFrame() {},
    drawGraph() {},
    getComputedStyle: () => ({ backgroundColor: 'color(srgb 0.98 0.98 0.98)', getPropertyValue: () => 'white' }),
    window: { addEventListener() {}, sidecar: { onWorkspaceChange() {}, getWorkspaceUris: () => new Promise(() => {}) } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  return { ui, controls, elements };
}

function collectText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as { textContent?: string; children?: unknown[] };
  return [n.textContent || '', ...(n.children ?? []).map(collectText)].join(' ');
}

test('diagnoseDriverError classifies upstream generation error, CLI errors, redacts blind stdout, and formats cleanly', () => {
  const exactGenerationErr = [
    'Agent execution terminated due to error.',
    'agent executor error: generating and executing: A response attempt was discarded due to a generation error',
    'Output retries exhausted after 4 attempts',
  ].join('\n');

  const genDriverErr = new DriverError('agy', ['-p', 'secret prompt', '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)"]}}'], '/repo', 1, false, exactGenerationErr, '');
  const genDiag = diagnoseDriverError(genDriverErr, { driver: 'agy', memberId: 'worker_a' });
  assert.equal(genDiag.category, 'upstream_generation');
  assert.equal(genDiag.source, 'upstream_model');
  assert.equal(genDiag.retryable, true);
  assert.equal(genDiag.driver, 'agy');
  assert.match(genDiag.summary, /上游模型生成失败.*非 x-swarm 插件问题/);
  assert.match(genDiag.suggestion, /switch_member|重试/);
  assert.doesNotMatch(genDiag.raw_excerpt, /\[x-swarm:agy\]|secret prompt|args=/);
  assert.match(genDiag.raw_excerpt, /Output retries exhausted after 4 attempts/);

  const friendly = formatFriendlyError(genDiag);
  assert.match(friendly, /^AGY \(Antigravity\) 上游模型生成失败/);
  assert.match(friendly, /\n来源：上游模型 \/ 执行器服务（非 x-swarm 插件故障）/);
  assert.match(friendly, /\n建议：/);
  assert.match(friendly, /\n原始摘要：/);

  // Nested object error in parseAgy stream-json result is extracted cleanly
  const agyFailJson = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'c1',
      status: 'ERROR',
      error: { message: 'agent executor error: A response attempt was discarded due to a generation error' },
    },
  });
  let thrownFromParse: unknown;
  try {
    parseAgy(agyFailJson);
  } catch (err) {
    thrownFromParse = err;
  }
  assert.ok(thrownFromParse instanceof Error);
  assert.match(thrownFromParse.message, /agy ERROR: agent executor error/);
  assert.equal(diagnoseDriverError(thrownFromParse, { driver: 'agy' }).category, 'upstream_generation');

  // Timeout
  const toErr = new DriverError('codex', ['exec'], '/repo', null, true, '', '');
  const toDiag = diagnoseDriverError(toErr, { timeoutMs: 300_000, memberId: 'worker_b' });
  assert.equal(toDiag.category, 'timeout');
  assert.equal(toDiag.source, 'timeout');
  assert.equal(toDiag.retryable, true);
  assert.match(toDiag.summary, /300s/);
  assert.match(toDiag.suggestion, /timeout_ms|resume/);

  // Missing CLI (ENOENT)
  const enoentCause = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
  const missingDiag = diagnoseDriverError(new DriverError('agy', ['-p', 'p'], '/repo', null, false, '', '', enoentCause));
  assert.equal(missingDiag.category, 'cli_missing');
  assert.equal(missingDiag.source, 'local_env');
  assert.equal(missingDiag.retryable, false);

  // Rate limit
  const rateDiag = diagnoseDriverError(new DriverError('claude', ['-p'], '/repo', 1, false, 'Error 429: rate limit exceeded', ''));
  assert.equal(rateDiag.category, 'rate_limit');
  assert.equal(rateDiag.source, 'upstream_model');
  assert.equal(rateDiag.retryable, true);

  // Auth
  const authDiag = diagnoseDriverError(new DriverError('codex', ['exec'], '/repo', 1, false, '401 Unauthorized: please login first', ''));
  assert.equal(authDiag.category, 'auth');
  assert.equal(authDiag.source, 'driver_cli');
  assert.equal(authDiag.retryable, false);
  assert.match(authDiag.suggestion, /codex login/);

  // Model unavailable
  const modelDiag = diagnoseDriverError(new DriverError('agy', ['-p'], '/repo', 1, false, 'Unknown model: gemini-99-fake', ''));
  assert.equal(modelDiag.category, 'model_unavailable');
  assert.equal(modelDiag.retryable, false);

  // Network
  const netDiag = diagnoseDriverError(new DriverError('codex', ['exec'], '/repo', 1, false, 'request failed: ECONNREFUSED 127.0.0.1:443', ''));
  assert.equal(netDiag.category, 'network');
  assert.equal(netDiag.source, 'local_env');
  assert.equal(netDiag.retryable, true);

  // Sandbox
  const sbDiag = diagnoseDriverError(new DriverError('codex', ['exec'], '/repo', 1, false, 'sandbox-exec: Operation not permitted (EPERM)', ''));
  assert.equal(sbDiag.category, 'sandbox');
  assert.equal(sbDiag.source, 'sandbox');
  assert.equal(sbDiag.retryable, false);

  // Session mismatch
  const sessDiag = diagnoseDriverError(new DriverError('claude', ['-p'], '/repo', 0, false, '', '', new Error('Resume session mismatch: expected s1, got s2')));
  assert.equal(sessDiag.category, 'session_mismatch');
  assert.equal(sessDiag.retryable, true);

  // Protocol parse
  const parseDiag = diagnoseDriverError(new DriverError('agy', ['-p'], '/repo', 0, false, '', '', new Error('Missing agy stream-json result event')));
  assert.equal(parseDiag.category, 'protocol_parse');
  assert.equal(parseDiag.retryable, true);

  // Generic exit
  const exitDiag = diagnoseDriverError(new DriverError('codex', ['exec'], '/repo', 2, false, 'unexpected failure', ''), { memberId: 'worker_b' });
  assert.equal(exitDiag.category, 'process_exit');
  assert.equal(exitDiag.source, 'driver_cli');
  assert.match(exitDiag.summary, /exitCode=2/);

  // BoardError
  const haltedDiag = diagnoseDriverError(new SwarmHaltedError('PRE_AUDIT loop'));
  assert.equal(haltedDiag.category, 'board_constraint');
  assert.equal(haltedDiag.source, 'x_swarm');
  assert.equal(haltedDiag.retryable, false);
  assert.match(haltedDiag.summary, /熔断/);

  const busyDiag = diagnoseDriverError(new BoardError('MEMBER_BUSY', 'worker_a is working'), { memberId: 'worker_a' });
  assert.equal(busyDiag.category, 'board_constraint');
  assert.equal(busyDiag.retryable, true);

  // Blind redaction: stdoutSnippet must NEVER enter raw_excerpt or trigger classification
  const blindErr = new DriverError('agy', ['-p', 'blind'], '/repo', 1, false, '', 'SECRET_BLIND_STDOUT_LEAK generation error');
  const blindDiag = diagnoseDriverError(blindErr, { driver: 'agy', memberId: 'blind_w', redactStdout: true });
  assert.doesNotMatch(blindDiag.raw_excerpt, /SECRET_BLIND_STDOUT_LEAK/);
  assert.equal(blindDiag.category, 'process_exit');

  // Legacy [x-swarm:...] prefix stripping handles JSON brackets in args cleanly
  const legacyRaw = '[x-swarm:agy] exit=1 cwd=/repo args=["-p","<redacted>","--settings","{\\"deny\\":[\\"write_file(*)\\"]}"] stderr=Agent execution terminated due to error.';
  assert.equal(stripDriverErrorPrefix(legacyRaw), 'Agent execution terminated due to error.');
});

test('MCP swarm_dispatch surfaces structured diagnosis & friendly hint on DRIVER_ERROR and persists last-run.json', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const binDir = makeFakeBin(t, 'agy', `#!/bin/sh
echo "Agent execution terminated due to error." >&2
echo "agent executor error: generating and executing: A response attempt was discarded due to a generation error" >&2
echo "Output retries exhausted after 4 attempts" >&2
exit 1
`);

  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'diag-mcp-test',
    command: process.execPath,
    args: [resolve('src/mcp/server.ts'), '--coordinator'],
    env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` },
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { repo_root: root, ...args } });
    return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
  };
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    children.check();
  });

  const init = await call('swarm_init', {
    goal: 'diag-mcp',
    dynamic: true,
    members: [{ member_id: 'fe', role: 'worker', driver: 'agy', mode: 'readonly' }],
  });
  assert.equal(init.isError, false);
  const swarmId = init.body.swarm_id as string;

  const failed = await call('swarm_dispatch', {
    swarm_id: swarmId,
    member_id: 'fe',
    prompt: 'inspect UI',
    readonly: true,
  });
  assert.equal(failed.isError, true);
  assert.equal(failed.body.code, 'DRIVER_ERROR');
  assert.equal(failed.body.details.diagnosis.category, 'upstream_generation');
  assert.equal(failed.body.details.diagnosis.source, 'upstream_model');
  assert.equal(failed.body.details.diagnosis.retryable, true);
  assert.match(failed.body.details.hint, /上游模型生成失败/);
  assert.match(failed.body.details.hint, /switch_member/);

  const persisted = readLastRunRecord(root, swarmId, 'fe');
  assert.ok(persisted && !persisted.ok && persisted.error);
  assert.equal((persisted.error.details.diagnosis as any).category, 'upstream_generation');
});

test('Sidecar snapshot exposes member.last_error (with cache invalidation & legacy fallback), board error diagnosis, and renders UI cards cleanly', { timeout: 20000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'sidecar-diag', {
    dynamic: true,
    members: [
      { member_id: 'fe', role: 'worker', driver: 'agy', mode: 'write' },
      { member_id: 'be', role: 'worker', driver: 'codex', mode: 'write' },
    ],
  });

  // 1. Legacy last-run.json without details.diagnosis falls back gracefully via diagnoseDriverError
  db.prepare("UPDATE members SET status='error' WHERE swarm_id=? AND member_id='fe'").run(swarmId);
  const feRt = join(root, '.x-swarm/runtime/fe');
  writeLastRunRecord(feRt, {
    swarm_id: swarmId,
    member_id: 'fe',
    run_id: 'r-legacy',
    started_at: 1000,
    finished_at: 2000,
    timeout_ms: 150_000,
    ok: false,
    error: {
      code: 'DRIVER_ERROR',
      message: '[x-swarm:agy] exit=1 cwd=/repo args=["-p","<redacted>"] stderr=Agent execution terminated due to error. Output retries exhausted after 4 attempts',
      details: { driver: 'agy', exitCode: 1, timed_out: false },
    },
  });

  const snap1 = readView({ roots: [root], swarmId });
  assert.ok(!snap1.empty && 'members' in snap1 && snap1.members);
  const fe1 = snap1.members.find(m => m.member_id === 'fe')!;
  const be1 = snap1.members.find(m => m.member_id === 'be')!;
  assert.ok(fe1.last_error);
  assert.equal(fe1.last_error.category, 'upstream_generation');
  assert.equal(fe1.last_error.source, 'upstream_model');
  assert.equal(fe1.last_error.retryable, true);
  assert.match(fe1.last_error.summary, /上游模型生成失败/);
  assert.doesNotMatch(fe1.last_error.raw_excerpt, /\[x-swarm:agy\]/);
  assert.equal(be1.last_error, null);

  // 2. Updating last-run.json invalidates snapshot cache version
  writeLastRunRecord(feRt, {
    swarm_id: swarmId,
    member_id: 'fe',
    run_id: 'r-updated',
    started_at: 3000,
    finished_at: 5000,
    timeout_ms: 150_000,
    ok: false,
    error: {
      code: 'DRIVER_ERROR',
      message: 'rate limit reached',
      details: {
        diagnosis: {
          category: 'rate_limit',
          source: 'upstream_model',
          source_label: '上游配额 / 速率限制',
          summary: 'AGY (Antigravity) 触发上游速率限制或配额耗尽（429 / Quota）',
          suggestion: '请稍后重试，或切换其他有配额的模型。',
          retryable: true,
          driver: 'agy',
          raw_excerpt: '429 Too Many Requests',
        },
      },
    },
  });
  const snap2 = readView({ roots: [root], swarmId });
  assert.ok(!snap2.empty && 'members' in snap2 && snap2.members);
  assert.notEqual(snap2.version, snap1.version);
  assert.equal(snap2.members.find(m => m.member_id === 'fe')!.last_error!.category, 'rate_limit');

  // 3. UI renders overview error strip, member inline error card, and drawer box without disturbing switch form
  const { ui, controls, elements } = paneDom();
  ui.apply(snap2);
  const ovText = collectText(elements.get('overview'));
  assert.match(ovText, /1 名成员执行异常/);
  assert.match(ovText, /触发上游速率限制或配额耗尽/);
  ui.show(2);
  const membersText = collectText(elements.get('member-list'));
  assert.match(membersText, /上游配额 \/ 速率限制/);
  assert.match(membersText, /429 Too Many Requests/);
  assert.ok(controls.find(c => c.tag === 'form' && c.children.some((f: any) => f.tag === 'fieldset')));

  // 4. triggerCoordinatorTurn failure writes coordinator/last-run.json & posts diagnosed board message
  const binDir = makeFakeBin(t, 'agy', `#!/bin/sh
echo "agent executor error: generating and executing: A response attempt was discarded due to a generation error" >&2
exit 1
`);
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  triggerCoordinatorTurn({ repo_root: root, swarm_id: swarmId, resume: false, mode: 'readonly' });
  await shutdownBackgroundTasks(8000);

  const coordRecord = readLastRunRecord(root, swarmId, 'coordinator');
  assert.ok(coordRecord && !coordRecord.ok && coordRecord.error);
  assert.equal((coordRecord.error.details.diagnosis as any).category, 'upstream_generation');

  const board = readView({ roots: [root], swarmId }, 'messages');
  assert.ok(!board.empty && 'events' in board && board.events);
  const errEvent = board.events.find((e: any) => e.payload?.metadata?.action === 'coordinator_run_error');
  assert.ok(errEvent, 'Expected coordinator_run_error board post');
  assert.match(errEvent.payload.content, /主控（agy）执行失败/);
  assert.match(errEvent.payload.content, /上游模型生成失败/);
  assert.match(errEvent.payload.content, /来源：/);
  assert.match(errEvent.payload.content, /建议：/);
  assert.equal(errEvent.payload.metadata.diagnosis.category, 'upstream_generation');
});
