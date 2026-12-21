import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openBoardDb } from '../src/db/board.ts';
import {
  agyDriver, buildAgyArgs, clearAgyFallbackCache, isAgyModelRejectionError, resolveAgyModelForEffort,
} from '../src/drivers/agy.ts';
import { clearCatalogCacheForTests, type ModelCapability } from '../src/drivers/catalog.ts';
import { DriverError } from '../src/drivers/types.ts';
import { buildVerifierContractPreamble, dispatchMember, initSwarm } from '../src/orchestrator/runner.ts';
import { initRepo } from './helpers.ts';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeExe(dir: string, name: string, source: string): string {
  const full = join(dir, name);
  writeFileSync(full, source, { mode: 0o755 });
  chmodSync(full, 0o755);
  return full;
}

function makeMcp(root: string) {
  return {
    runtimeDir: join(root, 'rt'),
    serverScriptPath: join(root, 'server.ts'),
    dbPath: join(root, 'board.db'),
    repoRoot: root,
    memberId: 'agy-w',
    swarmId: 's1',
  };
}

const SAMPLE_CATALOG: ModelCapability[] = [
  {
    id: 'gemini-4-neon-low',
    label: 'Gemini 4 Neon (Low)',
    efforts: ['low', 'high', 'xhigh'],
    default_effort: 'low',
    embedded_effort: 'low',
    family: 'gemini-4-neon',
    variants: {
      low: 'gemini-4-neon-low',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    },
  },
  {
    id: 'gemini-4-neon-high',
    label: 'Gemini 4 Neon (High)',
    efforts: ['low', 'high', 'xhigh'],
    default_effort: 'high',
    embedded_effort: 'high',
    family: 'gemini-4-neon',
    variants: {
      low: 'gemini-4-neon-low',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    },
  },
  {
    id: 'gemini-4-neon-xhigh',
    label: 'Gemini 4 Neon (XHigh)',
    efforts: ['low', 'high', 'xhigh'],
    default_effort: 'xhigh',
    embedded_effort: 'xhigh',
    family: 'gemini-4-neon',
    variants: {
      low: 'gemini-4-neon-low',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    },
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    label: 'Orchestrator (Neon)',
    efforts: [],
    default_effort: null,
    embedded_effort: null,
    family: null,
  },
];

test('Item #4a: resolveAgyModelForEffort & buildAgyArgs handle catalog, unavailable tier fallback, rule mapping, same-tier dedup, and passthrough', t => {
  const dir = makeTempDir(t, '/tmp/x-swarm-agy-map-args-');
  const mcp = makeMcp(dir);

  // 1. Catalog-driven mapping: gemini-4-neon-xhigh + effort: 'low' -> --model gemini-4-neon-low, NO --effort
  const catResolved = resolveAgyModelForEffort('gemini-4-neon-xhigh', 'low', SAMPLE_CATALOG);
  assert.deepEqual(catResolved, {
    model: 'gemini-4-neon-low',
    effort: null,
    mappedFromModel: 'gemini-4-neon-xhigh',
    mappingSource: 'catalog',
  });
  const catBuilt = buildAgyArgs({
    prompt: 'audit', mode: 'readonly', targetDir: dir, mcp,
    model: 'gemini-4-neon-xhigh', effort: 'low', catalogModels: SAMPLE_CATALOG,
  });
  assert.equal(catBuilt.args[catBuilt.args.indexOf('--model') + 1], 'gemini-4-neon-low');
  assert.equal(catBuilt.args.includes('--effort'), false);

  // 2. Catalog unavailable tier fallback: catalog only has low/high/xhigh, requesting medium keeps xhigh
  const unavailableResolved = resolveAgyModelForEffort('gemini-4-neon-xhigh', 'medium', SAMPLE_CATALOG);
  assert.equal(unavailableResolved.model, 'gemini-4-neon-xhigh');
  assert.equal(unavailableResolved.effort, null);
  assert.equal(unavailableResolved.mappedFromModel, null);
  assert.equal(unavailableResolved.mappingSource, 'catalog_unavailable_fallback');
  assert.match(unavailableResolved.fallbackReason ?? '', /gemini-4-neon.*no "medium" variant.*low, high, xhigh/);
  const unavailableBuilt = buildAgyArgs({
    prompt: 'audit', mode: 'readonly', targetDir: dir, mcp,
    model: 'gemini-4-neon-xhigh', effort: 'medium', catalogModels: SAMPLE_CATALOG,
  });
  assert.equal(unavailableBuilt.args[unavailableBuilt.args.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
  assert.equal(unavailableBuilt.args.includes('--effort'), false);

  // 3. Rule-based mapping when catalog is empty: gemini-4-neon-xhigh + effort: 'medium' -> gemini-4-neon-medium
  const ruleResolved = resolveAgyModelForEffort('gemini-4-neon-xhigh', 'medium', []);
  assert.deepEqual(ruleResolved, {
    model: 'gemini-4-neon-medium',
    effort: null,
    mappedFromModel: 'gemini-4-neon-xhigh',
    mappingSource: 'rule',
  });
  const ruleBuilt = buildAgyArgs({
    prompt: 'audit', mode: 'readonly', targetDir: dir, mcp,
    model: 'gemini-4-neon-xhigh', effort: 'medium', catalogModels: [],
  });
  assert.equal(ruleBuilt.args[ruleBuilt.args.indexOf('--model') + 1], 'gemini-4-neon-medium');
  assert.equal(ruleBuilt.args.includes('--effort'), false);

  // 4. Same-tier dedup: gemini-4-neon-high + effort: 'high' -> gemini-4-neon-high, NO --effort
  const sameTierResolved = resolveAgyModelForEffort('gemini-4-neon-high', 'high', SAMPLE_CATALOG);
  assert.deepEqual(sameTierResolved, {
    model: 'gemini-4-neon-high',
    effort: null,
    mappedFromModel: null,
    mappingSource: 'same_tier',
  });
  const sameTierBuilt = buildAgyArgs({
    prompt: 'audit', mode: 'readonly', targetDir: dir, mcp,
    model: 'gemini-4-neon-high', effort: 'high', catalogModels: SAMPLE_CATALOG,
  });
  assert.equal(sameTierBuilt.args[sameTierBuilt.args.indexOf('--model') + 1], 'gemini-4-neon-high');
  assert.equal(sameTierBuilt.args.includes('--effort'), false);

  // 5. Non-embedded model passthrough: gemini-pro-orchestrator-neon + effort: 'medium' -> --model AND --effort medium
  const passthroughResolved = resolveAgyModelForEffort('gemini-pro-orchestrator-neon', 'medium', SAMPLE_CATALOG);
  assert.deepEqual(passthroughResolved, {
    model: 'gemini-pro-orchestrator-neon',
    effort: 'medium',
    mappedFromModel: null,
    mappingSource: 'passthrough',
  });
  const passthroughBuilt = buildAgyArgs({
    prompt: 'audit', mode: 'readonly', targetDir: dir, mcp,
    model: 'gemini-pro-orchestrator-neon', effort: 'medium', catalogModels: SAMPLE_CATALOG,
  });
  assert.equal(passthroughBuilt.args[passthroughBuilt.args.indexOf('--model') + 1], 'gemini-pro-orchestrator-neon');
  assert.equal(passthroughBuilt.args[passthroughBuilt.args.indexOf('--effort') + 1], 'medium');

  // 6. None cases (blank/null model or null effort)
  assert.deepEqual(resolveAgyModelForEffort('  ', 'high', SAMPLE_CATALOG), {
    model: null, effort: 'high', mappedFromModel: null, mappingSource: 'none',
  });
  assert.deepEqual(resolveAgyModelForEffort(' gemini-4-neon-xhigh ', null, SAMPLE_CATALOG), {
    model: 'gemini-4-neon-xhigh', effort: null, mappedFromModel: null, mappingSource: 'none',
  });
});

test('Item #4a: resolveAgyModelForEffort falls back to discoverLocalCatalogSync when catalogModels is omitted', t => {
  const dir = makeTempDir(t, '/tmp/x-swarm-agy-catalog-sync-');
  const prevCache = process.env.X_SWARM_AGY_MODELS_CACHE;
  const cachePath = join(dir, 'agy-cache.json');
  t.after(() => {
    if (prevCache === undefined) delete process.env.X_SWARM_AGY_MODELS_CACHE;
    else process.env.X_SWARM_AGY_MODELS_CACHE = prevCache;
    clearCatalogCacheForTests();
  });

  clearCatalogCacheForTests();
  writeFileSync(cachePath, JSON.stringify({
    fetched_at: new Date().toISOString(),
    models: [
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    ],
  }));
  process.env.X_SWARM_AGY_MODELS_CACHE = cachePath;

  const fromDisk = resolveAgyModelForEffort('gemini-4-neon-xhigh', 'low');
  assert.equal(fromDisk.mappingSource, 'catalog');
  assert.equal(fromDisk.model, 'gemini-4-neon-low');
  assert.equal(fromDisk.effort, null);

  const missingVariant = resolveAgyModelForEffort('gemini-4-neon-xhigh', 'medium');
  assert.equal(missingVariant.mappingSource, 'catalog_unavailable_fallback');
  assert.equal(missingVariant.model, 'gemini-4-neon-xhigh');
});

test('Item #4a: agyDriver.run reactive Layer-2 fallback retries once on rejected rule-mapped model and caches rejection', async t => {
  assert.equal(isAgyModelRejectionError('Error: unknown model gemini-4-neon-medium'), true);
  assert.equal(isAgyModelRejectionError('invalid model specified'), true);
  assert.equal(isAgyModelRejectionError('model "gemini-4-neon-medium" not found'), true);
  assert.equal(isAgyModelRejectionError('model foo is unsupported'), true);
  assert.equal(isAgyModelRejectionError('model foo does not exist'), true);
  assert.equal(isAgyModelRejectionError('no such model: foo'), true);
  assert.equal(isAgyModelRejectionError('flags provided but not defined: -effort'), false);
  assert.equal(isAgyModelRejectionError('401 Unauthorized'), false);

  const dir = makeTempDir(t, '/tmp/x-swarm-agy-model-fallback-');
  const prevPath = process.env.PATH ?? '';
  const prevCache = process.env.X_SWARM_AGY_MODELS_CACHE;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevCache === undefined) delete process.env.X_SWARM_AGY_MODELS_CACHE;
    else process.env.X_SWARM_AGY_MODELS_CACHE = prevCache;
    clearAgyFallbackCache();
    clearCatalogCacheForTests();
  });

  clearAgyFallbackCache();
  clearCatalogCacheForTests();
  // Ensure empty catalog so resolveAgyModelForEffort takes the 'rule' path
  process.env.X_SWARM_AGY_MODELS_CACHE = join(dir, 'absent-agy-cache.json');

  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, 'agy-calls.jsonl');
  makeFakeExe(binDir, 'agy', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + '\\n');
const mIdx = argv.indexOf('--model');
const model = mIdx >= 0 ? argv[mIdx + 1] : '';
if (model === 'gemini-4-neon-medium') {
  console.error('Error: unknown model: gemini-4-neon-medium');
  process.exit(1);
}
if (model === 'gemini-4-neon-max') {
  console.error('Error: model gemini-4-neon-max does not exist');
  process.exit(1);
}
if (model === 'gemini-4-carbon-low' || model === 'gemini-4-carbon-xhigh') {
  console.error('Error: invalid model: ' + model);
  process.exit(1);
}
if (argv.includes('--effort')) {
  console.error('flags provided but not defined: -effort');
  process.exit(2);
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'ag-mod-1', status: 'SUCCESS', response: 'MODEL_OK:' + model } }));
`);
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  const mcp = makeMcp(dir);
  const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);

  // Call 1: tries rule-mapped gemini-4-neon-medium (no --effort) -> rejected -> retries ONCE with original gemini-4-neon-xhigh (no --effort)
  const r1 = await agyDriver.run({
    prompt: 'first', mode: 'readonly', targetDir: dir,
    model: 'gemini-4-neon-xhigh', effort: 'medium', mcp, timeoutMs: 10_000,
  });
  assert.equal(r1.text, 'MODEL_OK:gemini-4-neon-xhigh');
  assert.equal(r1.sessionId, 'ag-mod-1');
  const calls1 = readCalls();
  assert.equal(calls1.length, 2, 'should try rule-mapped model once then fall back to original model');
  assert.equal(calls1[0][calls1[0].indexOf('--model') + 1], 'gemini-4-neon-medium');
  assert.equal(calls1[0].includes('--effort'), false);
  assert.equal(calls1[1][calls1[1].indexOf('--model') + 1], 'gemini-4-neon-xhigh');
  assert.equal(calls1[1].includes('--effort'), false);

  // Call 2: hits cached rejection -> bypasses gemini-4-neon-medium immediately (0 wasted retries)
  const r2 = await agyDriver.run({
    prompt: 'second', mode: 'readonly', targetDir: dir,
    model: 'gemini-4-neon-xhigh', effort: 'medium', mcp, timeoutMs: 10_000,
  });
  assert.equal(r2.text, 'MODEL_OK:gemini-4-neon-xhigh');
  const calls2 = readCalls();
  assert.equal(calls2.length, 3, 'second call must skip rejected rule-mapped model with 0 wasted retries');
  assert.equal(calls2[2][calls2[2].indexOf('--model') + 1], 'gemini-4-neon-xhigh');
  assert.equal(calls2[2].includes('--effort'), false);

  // Call 3: if BOTH rule-mapped model AND original model fail, retry happens once and DriverError propagates
  clearAgyFallbackCache();
  await assert.rejects(
    agyDriver.run({
      prompt: 'both-bad', mode: 'readonly', targetDir: dir,
      model: 'gemini-4-carbon-xhigh', effort: 'low', mcp, timeoutMs: 10_000,
    }),
    err => err instanceof DriverError && err.exitCode === 1,
  );
  const calls3 = readCalls();
  assert.equal(calls3.length, 5, 'must attempt rule-mapped model once then fallback original once');
  assert.equal(calls3[3][calls3[3].indexOf('--model') + 1], 'gemini-4-carbon-low');
  assert.equal(calls3[4][calls3[4].indexOf('--model') + 1], 'gemini-4-carbon-xhigh');

  // Call 4: even after skipEffort cache is primed for passthrough model, suffix mapping still maps to gemini-4-neon-max
  clearAgyFallbackCache();
  await agyDriver.run({
    prompt: 'prime-skip-effort', mode: 'readonly', targetDir: dir,
    model: 'gemini-pro-orchestrator-neon', effort: 'high', mcp, timeoutMs: 10_000,
  });
  const mappedAfterSkip = await agyDriver.run({
    prompt: 'mapped-with-skip-effort', mode: 'readonly', targetDir: dir,
    model: 'gemini-4-neon-high', effort: 'low', mcp, timeoutMs: 10_000,
  });
  assert.equal(mappedAfterSkip.text, 'MODEL_OK:gemini-4-neon-low');
});

test('Item #3: buildVerifierContractPreamble enforces V1 redline & R2+ convergence guard while preserving V2', () => {
  const v1R1 = buildVerifierContractPreamble('readonly', 1);
  assert.ok(v1R1);
  assert.match(v1R1, /^\[x-swarm verifier contract · V1 readonly\]/);
  assert.match(v1R1, /Scope discipline:.*get_worktree_diff.*stat_only.*changed_files.*paths.*vendor\//);
  assert.match(v1R1, /Critical\/Blocking/);
  assert.match(v1R1, /reproducible production failure/);
  assert.match(v1R1, /contract\/API violation/);
  assert.match(v1R1, /data corruption/);
  assert.match(v1R1, /external\/untrusted-surface privilege escalation/);
  assert.match(v1R1, /<textarea>.*CRLF.*LF/i);
  assert.match(v1R1, /non-native bypasses/);
  assert.match(v1R1, /stacked local trusted-ops misconfigurations/);
  assert.match(v1R1, /R2\+ convergence rule/);
  assert.doesNotMatch(v1R1, /\[R\d+ convergence guard\]/);

  const v1Default = buildVerifierContractPreamble('readonly');
  assert.equal(v1Default, v1R1);

  const v1R2 = buildVerifierContractPreamble('readonly', 2);
  assert.ok(v1R2);
  assert.match(v1R2, /\[R2 convergence guard\]: This is re-audit round R2\./);
  assert.match(v1R2, /ONLY unclosed prior ACCEPT_FIX items or regressions newly introduced by this fix may be tagged `Critical\/Blocking`/);
  assert.match(v1R2, /do NOT peel the onion/);

  const v1R3 = buildVerifierContractPreamble('readonly', 3);
  assert.ok(v1R3);
  assert.match(v1R3, /\[R3 convergence guard\]: This is re-audit round R3\./);
  assert.match(v1R3, /ONLY unclosed prior ACCEPT_FIX items or regressions newly introduced by this fix may be tagged `Critical\/Blocking`/);

  const v2R2 = buildVerifierContractPreamble('verify', 2);
  assert.ok(v2R2);
  assert.match(v2R2, /^\[x-swarm verifier contract · V2 verify\]/);
  assert.match(v2R2, /do NOT block approval/);
  assert.doesNotMatch(v2R2, /convergence guard/);

  assert.equal(buildVerifierContractPreamble('write', 2), null);
});

test('Item #3 & policy anchor: gatekeeper.md and SKILL.md enforce V1 redline, R2+ convergence, timeout limits, and strict effort locking', () => {
  const gatekeeper = readFileSync(resolve('rules/gatekeeper.md'), 'utf8');
  const skill = readFileSync(resolve('skills/xswarm/SKILL.md'), 'utf8');

  // Strict effort locking preserved in both docs
  assert.match(gatekeeper, /## 严格锁定用户指定的思考强度/);
  assert.match(gatekeeper, /严禁主控.*擅自降档/);
  assert.match(skill, /严格锁定用户指定的思考强度（全厂商一律生效）/);
  assert.match(skill, /严禁以省配额或防超时为由降低思考强度/);
  assert.doesNotMatch(skill, /优先用\s*`medium`/);

  // V1 severity redline & HTML5 <textarea> CRLF->LF exclusion in gatekeeper.md
  assert.match(gatekeeper, /`Critical\/Blocking` 硬性门槛/);
  assert.match(gatekeeper, /<textarea>.*CRLF.*LF/);
  assert.match(gatekeeper, /非原生黑客手段/);
  assert.match(gatekeeper, /多重本地可信运维\/管理员误操作叠加/);
  assert.match(gatekeeper, /R2 及以后复审轮次的“范围收敛”约束/);
  assert.match(gatekeeper, /上一轮 `ACCEPT_FIX` 未闭环或修复不完整/);
  assert.match(gatekeeper, /本次修复新引入的回归缺陷/);

  // V1 severity redline, R2+ convergence, and timeout_ms limits in SKILL.md
  assert.match(skill, /5000–900000 ms/);
  assert.match(skill, /`write` 模式默认 300000 ms/);
  assert.match(skill, /`readonly`\/`verify` 模式默认 150000 ms/);
  assert.match(skill, /effective_effort.*xhigh.*600000 ms.*300000 ms/);
  assert.match(skill, /## 2 · PRE_AUDIT[\s\S]*?<textarea>[\s\S]*?R2\+ 范围收敛[\s\S]*?## 3 · EXECUTION/);
  assert.match(skill, /## 4 · FINAL_AUDIT[\s\S]*?<textarea>[\s\S]*?R2\+ 范围收敛[\s\S]*?## 合入与清理红线/);
});

test('Item #3: dispatchMember forwards opts.round to buildVerifierContractPreamble for R1 and R2+ readonly verifiers', async t => {
  const root = makeTempDir(t, '/tmp/x-swarm-round-preamble-');
  await initRepo(root);
  const binDir = makeTempDir(t, '/tmp/x-swarm-round-bin-');
  const prevPath = process.env.PATH ?? '';
  t.after(() => { process.env.PATH = prevPath; });

  const promptLog = join(root, '.x-swarm/round-prompts.jsonl');
  makeFakeExe(binDir, 'claude', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const prompt = process.argv.at(-1) ?? '';
appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(prompt) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'v-rnd', result: 'OK' }));
`);
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;

  const db = openBoardDb(join(root, '.x-swarm/board.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const swarmId = await initSwarm(db, root, 'round-preamble-test', {
    dynamic: true,
    members: [{ member_id: 'v1', role: 'verifier', driver: 'claude', mode: 'readonly' }],
  });

  await dispatchMember(db, swarmId, 'v1', 'AUDIT_ROUND_1', { readonly: true, round: 1 });
  await dispatchMember(db, swarmId, 'v1', 'AUDIT_ROUND_2', { readonly: true, round: 2 });

  const prompts = readFileSync(promptLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /^\[x-swarm verifier contract · V1 readonly\]/);
  assert.doesNotMatch(prompts[0], /\[R\d+ convergence guard\]/);
  assert.match(prompts[1], /\[R2 convergence guard\]: This is re-audit round R2\./);
});
