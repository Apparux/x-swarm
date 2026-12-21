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
import { DriverError, summarizeHeadTail } from '../src/drivers/types.ts';
import { dispatchMember, initSwarm } from '../src/orchestrator/runner.ts';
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

function paneDom(fetchImpl?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json: () => Promise<any> }> | { ok: boolean; json: () => any }) {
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
      dataset: {},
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
    fetch: fetchImpl ?? (async () => ({ ok: true, json: async () => ({}) })),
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
  const errEvents = board.events.filter((e: any) => e.payload?.metadata?.action === 'coordinator_run_error');
  assert.equal(errEvents.length, 1, 'Expected strictly 1 coordinator_run_error board post');
  assert.equal(board.events.filter((e: any) => e.payload?.metadata?.action === 'driver_error' && e.target_id === 'coordinator').length, 0,
    'Sidecar coordinator turn must not double-post driver_error alongside coordinator_run_error');
  const [errEvent] = errEvents;
  assert.match(errEvent.payload.content, /主控（agy）执行失败/);
  assert.match(errEvent.payload.content, /上游模型生成失败/);
  assert.match(errEvent.payload.content, /来源：/);
  assert.match(errEvent.payload.content, /建议：/);
  assert.equal(errEvent.payload.metadata.diagnosis.category, 'upstream_generation');
});

test('head+tail stderr summary preserves opening CLI errors and classifies agy/codex/claude model_unavailable accurately', () => {
  const availableModels = Array.from({ length: 24 }, (_, i) => `  Available Model Candidate ${i + 1} (High)`).join('\n');
  const agyRealStderr = [
    'error: invalid model selection (--model "nonexistent-model-v092-test" --effort ""): model nonexistent-model-v092-test is not recognized as a known model or custom model in settings',
    'Available models:',
    availableModels,
    '  Claude Sonnet 5.5 (High)',
  ].join('\n');
  assert.ok(agyRealStderr.length > 700);

  const agyErr = new DriverError('agy', ['-p', 'probe', '--model', 'nonexistent-model-v092-test'], '/repo', 1, false, agyRealStderr, '');
  assert.ok(agyErr.message.length < 1024);
  assert.match(agyErr.message, /stderr=error: invalid model selection .*nonexistent-model-v092-test is not recognized as a known model/);
  assert.match(agyErr.message, /… .*Claude Sonnet 5\.5 \(High\)$/);

  const agyDiag = diagnoseDriverError(agyErr, { driver: 'agy', memberId: 'diag_probe' });
  assert.equal(agyDiag.category, 'model_unavailable');
  assert.equal(agyDiag.source, 'driver_cli');
  assert.equal(agyDiag.retryable, false);
  assert.ok(agyDiag.raw_excerpt.length <= 360);
  assert.match(agyDiag.raw_excerpt, /^error: invalid model selection .*nonexistent-model-v092-test/);
  assert.match(agyDiag.raw_excerpt, / … .*Claude Sonnet 5\.5 \(High\)$/);

  // Legacy string fallback from DriverError.message also keeps head sentence and classifies correctly
  const legacyDiag = diagnoseDriverError(agyErr.message, { driver: 'agy', memberId: 'diag_probe' });
  assert.equal(legacyDiag.category, 'model_unavailable');
  assert.equal(legacyDiag.retryable, false);
  assert.match(legacyDiag.raw_excerpt, /^error: invalid model selection .*nonexistent-model-v092-test/);
  assert.doesNotMatch(legacyDiag.raw_excerpt, /\[x-swarm:agy\]/);

  // agy invalid --effort
  const agyEffortErr = new DriverError(
    'agy',
    ['-p', 'probe', '--effort', 'nonexistent-effort'],
    '/repo',
    1,
    false,
    'error: invalid model selection (--model "" --effort "nonexistent-effort"): invalid --effort "nonexistent-effort" (valid: none, low, medium, high, xhigh, max)',
    '',
  );
  assert.equal(diagnoseDriverError(agyEffortErr, { driver: 'agy' }).category, 'model_unavailable');

  // claude unrecognized_model + long tail
  const claudeStderr = '[claude-code:unrecognized_model] {"model":"nonexistent-model-v092-test","query_source":"sdk"}\n' + 'Usage: claude [options]\n'.repeat(40);
  const claudeDiag = diagnoseDriverError(new DriverError('claude', ['-p'], '/repo', 1, false, claudeStderr, ''), { driver: 'claude' });
  assert.equal(claudeDiag.category, 'model_unavailable');
  assert.equal(claudeDiag.retryable, false);
  assert.match(claudeDiag.raw_excerpt, /\[claude-code:unrecognized_model\]/);

  // codex unsupported/missing model + long help tail
  const codexStderr = 'ERROR: The model `gpt-nonexistent-v092` does not exist or you do not have access to it.\n' + '--help detail line\n'.repeat(45);
  const codexDiag = diagnoseDriverError(new DriverError('codex', ['exec'], '/repo', 1, false, codexStderr, ''), { driver: 'codex' });
  assert.equal(codexDiag.category, 'model_unavailable');
  assert.equal(codexDiag.retryable, false);
  assert.match(codexDiag.raw_excerpt, /The model `gpt-nonexistent-v092` does not exist/);

  // False-positive guard: upstream 500 or JSON parse mentioning "model" does not get mislabeled model_unavailable
  const parseJsonErr = new DriverError('claude', ['-p'], '/repo', 0, false, '', '', new Error('Unexpected token in JSON.parse of model output'));
  assert.equal(diagnoseDriverError(parseJsonErr, { driver: 'claude' }).category, 'protocol_parse');
  assert.equal(summarizeHeadTail('abc', 10), 'abc');
  assert.ok(summarizeHeadTail('x'.repeat(200), 60).length <= 60);
});

test('driver failures auto-record deduped board_events (including timeout & blind redaction), never hijack board_recorded, and render in Sidecar board', { timeout: 25000 }, async t => {
  const root = tmpRepo(t);
  await initRepo(root);
  const binDir = makeFakeBin(t, 'agy', `#!/bin/sh
mode_prompt=""
for a in "$@"; do
  mode_prompt="$a"
done
case "$*" in
  *OK_REPLY*)
    echo '{"event":"init","conversation_id":"agy-ok-1"}'
    echo '{"event":"result","result":{"conversation_id":"agy-ok-1","status":"SUCCESS","response":"ALL_GOOD"}}'
    exit 0
    ;;
  *SLEEP_TIMEOUT*)
    echo "still working..." >&2
    sleep 10
    exit 0
    ;;
  *BLIND_FAIL*)
    echo "SECRET_BLIND_STDOUT_LEAK_TOKEN"
    echo "error: invalid model selection (--model bad): model bad is not recognized as a known model" >&2
    exit 1
    ;;
  *)
    echo "error: invalid model selection (--model nonexistent-model-v092-test): model nonexistent-model-v092-test is not recognized as a known model" >&2
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      echo "  Available model entry #$i with extra padding text" >&2
    done
    exit 1
    ;;
esac
`);

  const children = trackChildren();
  const { client, transport } = createMcpClient({
    name: 'board-err-mcp-test',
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
    goal: 'board-error-auto-record',
    dynamic: true,
    members: [
      { member_id: 'diag_probe', role: 'verifier', driver: 'agy', model: 'nonexistent-model-v092-test', mode: 'readonly' },
      { member_id: 'blind_b', role: 'worker', driver: 'agy', mode: 'readonly' },
    ],
  });
  assert.equal(init.isError, false);
  const swarmId = init.body.swarm_id as string;

  // 1. Dispatched DRIVER_ERROR auto-records 1 system driver_error event on board_events
  const fail1 = await call('swarm_dispatch', {
    swarm_id: swarmId,
    member_id: 'diag_probe',
    prompt: 'FAIL_MODEL',
    readonly: true,
    stage: 'PRE_AUDIT',
    round: 2,
  });
  assert.equal(fail1.isError, true);
  assert.equal(fail1.body.code, 'DRIVER_ERROR');
  assert.equal(fail1.body.details.diagnosis.category, 'model_unavailable');
  assert.equal(fail1.body.details.diagnosis.retryable, false);
  const runId1 = fail1.body.details.run_id as string;

  // Repeated swarm_wait calls on the same run_id must NOT duplicate board error events
  const waitAgain1 = await call('swarm_wait', { swarm_id: swarmId, member_id: 'diag_probe', run_id: runId1 });
  const waitAgain2 = await call('swarm_wait', { swarm_id: swarmId, member_id: 'diag_probe', run_id: runId1 });
  assert.equal(waitAgain1.body.code, 'DRIVER_ERROR');
  assert.equal(waitAgain2.body.code, 'DRIVER_ERROR');

  const boardAfter1 = await call('board_read', { swarm_id: swarmId });
  const errPosts1 = boardAfter1.body.events
    .map((e: any) => ({ ...e, payload: JSON.parse(e.payload_json) }))
    .filter((e: any) => e.payload?.metadata?.action === 'driver_error' && e.payload?.metadata?.run_id === runId1);
  assert.equal(errPosts1.length, 1);
  assert.equal(errPosts1[0].sender_id, 'system');
  assert.equal(errPosts1[0].target_id, 'diag_probe');
  assert.equal(errPosts1[0].stage, 'PRE_AUDIT');
  assert.equal(errPosts1[0].round, 2);
  assert.equal(errPosts1[0].payload.metadata.code, 'DRIVER_ERROR');
  assert.equal(errPosts1[0].payload.metadata.model, 'nonexistent-model-v092-test');
  assert.equal(errPosts1[0].payload.metadata.diagnosis.category, 'model_unavailable');
  assert.match(errPosts1[0].payload.metadata.diagnosis.raw_excerpt, /error: invalid model selection/);

  // 2. Subsequent successful dispatch without member board_post still auto-records ('auto', never misclassified as 'member')
  await call('switch_member', { swarm_id: swarmId, member_id: 'diag_probe', driver: 'agy', model: null });
  const ok1 = await call('swarm_dispatch', {
    swarm_id: swarmId,
    member_id: 'diag_probe',
    prompt: 'OK_REPLY',
    readonly: true,
    stage: 'PRE_AUDIT',
    round: 2,
  });
  assert.equal(ok1.isError, false, JSON.stringify(ok1.body));
  assert.equal(ok1.body.board_recorded, 'auto');
  assert.ok(typeof ok1.body.event_id === 'number');

  // 3. Blind round failure records safe DESIGN_BLIND event with zero stdout leakage
  const blindFail = await call('swarm_blind_round', {
    blind_group: 'g-fail-blind',
    prompts: { diag_probe: 'BLIND_FAIL', blind_b: 'BLIND_FAIL' },
  });
  assert.equal(blindFail.isError, true);
  assert.equal(blindFail.body.code, 'DRIVER_ERROR');
  const boardAfterBlind = await call('board_read', { swarm_id: swarmId });
  const allBoardRaw = JSON.stringify(boardAfterBlind.body);
  assert.doesNotMatch(allBoardRaw, /SECRET_BLIND_STDOUT_LEAK_TOKEN/, 'blind failure must never leak stdout to board');
  const blindErrs = boardAfterBlind.body.events
    .map((e: any) => ({ ...e, payload: JSON.parse(e.payload_json) }))
    .filter((e: any) => e.payload?.metadata?.action === 'driver_error' && e.stage === 'DESIGN_BLIND');
  assert.ok(blindErrs.length >= 1, 'Expected safe DESIGN_BLIND driver_error event on board');
  assert.doesNotMatch(readFileSync(join(root, '.x-swarm/runtime/diag_probe/last-run.json'), 'utf8'), /SECRET_BLIND_STDOUT_LEAK_TOKEN/);

  // 4. Direct dispatchMember timeout auto-records DRIVER_TIMEOUT, and board failure cannot mask DriverError
  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const prevPath = process.env.PATH ?? '';
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  await assert.rejects(
    dispatchMember(db, swarmId, 'diag_probe', 'SLEEP_TIMEOUT', {
      readonly: true,
      timeoutMs: 400,
      stage: 'FINAL_AUDIT',
      round: 3,
      runId: 'timeout-board-run-1',
    }),
    err => err instanceof DriverError && err.timedOut,
  );
  const timeoutRow = db.prepare(`SELECT sender_id, target_id, stage, round, payload_json FROM board_events
    WHERE swarm_id = ? AND json_extract(payload_json, '$.metadata.run_id') = 'timeout-board-run-1'`).get(swarmId) as any;
  assert.ok(timeoutRow, 'Expected DRIVER_TIMEOUT auto-recorded on board_events');
  assert.equal(timeoutRow.sender_id, 'system');
  assert.equal(timeoutRow.target_id, 'diag_probe');
  assert.equal(timeoutRow.stage, 'FINAL_AUDIT');
  assert.equal(timeoutRow.round, 3);
  const timeoutPayload = JSON.parse(timeoutRow.payload_json);
  assert.equal(timeoutPayload.metadata.code, 'DRIVER_TIMEOUT');
  assert.equal(timeoutPayload.metadata.timed_out, true);
  assert.equal(timeoutPayload.metadata.diagnosis.category, 'timeout');

  // Calling dispatchMember under a temporary INSERT failure on board_events still surfaces original DriverError & sets error status
  db.exec(`CREATE TEMP TRIGGER block_board_insert BEFORE INSERT ON board_events
    BEGIN SELECT RAISE(ABORT, 'simulated board write block'); END`);
  await assert.rejects(
    dispatchMember(db, swarmId, 'diag_probe', 'FAIL_MODEL', { readonly: true, runId: 'fault-isolated-run' }),
    err => err instanceof DriverError && err.exitCode === 1,
  );
  db.exec('DROP TRIGGER block_board_insert');

  // 5. Sidecar UI renders msg-error row, code pill, source label, and collapsible raw_excerpt details in Board tab
  const snap = readView({ roots: [root], swarmId });
  const msgs = readView({ roots: [root], swarmId }, 'messages');
  const { ui, controls, elements } = paneDom(async url => ({
    ok: true,
    json: async () => (url.startsWith('/api/swarm/messages') ? msgs : {}),
  }));
  ui.apply(snap);
  ui.show(1);
  await new Promise<void>(r => setImmediate(r));
  const feedText = collectText(elements.get('feed'));
  assert.match(feedText, /DRIVER_ERROR/);
  assert.match(feedText, /DRIVER_TIMEOUT/);
  assert.match(feedText, /查看原始错误摘要/);
  assert.ok(controls.find(c => c.tag === 'article' && typeof c.className === 'string' && c.className.includes('msg-error')));
  assert.ok(controls.find(c => c.tag === 'span' && c.className === 'msg-err-pill' && collectText(c).trim() === 'DRIVER_ERROR'));
  assert.ok(controls.find(c => c.tag === 'details' && c.className === 'msg-err-details'));
});
