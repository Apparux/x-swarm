import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  clearCatalogCacheForTests, discoverCatalog, discoverLocalCatalogSync, parseAgyModelsOutput,
  parseCodexConfigToml, resolveEffectiveEffort,
} from '../src/drivers/catalog.ts';
import { BUILTIN_DEFAULTS, resolveCoordinatorAgent, resolveMemberAgent, roleDefaultsSchema } from '../src/orchestrator/defaults.ts';
import { loadPreset } from '../src/orchestrator/preset.ts';

test('parseCodexConfigToml reads only top-level model and model_reasoning_effort', () => {
  const toml = `
# comment
model = "gpt-6.3-astra"
model_reasoning_effort = 'xhigh' # trailing comment

[projects."/tmp/demo"]
model = "should-be-ignored"
model_reasoning_effort = "low"
`;
  assert.deepEqual(parseCodexConfigToml(toml), { model: 'gpt-6.3-astra', effort: 'xhigh' });
});

test('parseAgyModelsOutput parses both tabbed pipe output and aligned TTY output with spinners', () => {
  const tabbed = [
    '\r\x1b[2K⠋ Fetching available models...\rgemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(tabbed), [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  ]);

  const spaced = 'claude-opus-5-5-high           Claude Opus 5.5 (High)\nclaude-opus-5-5-low            Claude Opus 5.5 (Low)\n';
  assert.deepEqual(parseAgyModelsOutput(spaced), [
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  ]);
});

test('discoverCatalog reads isolated agy/claude/codex configs accurately without leaking secrets', async t => {
  clearCatalogCacheForTests();
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-catalog-'));
  t.after(() => { clearCatalogCacheForTests(); rmSync(root, { recursive: true }); });

  const codexHome = join(root, 'codex');
  const claudeDir = join(root, 'claude');
  const agySettingsPath = join(root, 'agy-settings.json');
  const agyCachePath = join(root, 'agy-cache.json');

  writeFileSync(join(root, 'dummy'), '');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n');
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-12-15T00:00:00Z',
    models: [
      {
        slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', priority: 2,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
      },
      {
        slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' },
          { effort: 'ultra', description: 'Auto delegate' },
          { effort: 'persistent', description: 'Long running' },
        ],
      },
      {
        slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', priority: 3,
        default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }],
      },
    ],
  }));

  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    model: 'Fable',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'sk-super-secret-token-must-never-leak',
      ANTHROPIC_BASE_URL: 'https://secret.example.invalid',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'gpt-6.3-astra',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-6.2-sol',
    },
    modelSettings: {
      fable: { effortLevel: 'xhigh' },
      opus: { effortLevel: 'high' },
    },
  }));

  writeFileSync(agySettingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }));

  let agyCalls = 0;
  const agyOutput = [
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  ].join('\n');

  const opts = {
    codexHome, claudeDir, agySettingsPath, agyCachePath,
    checkInstalled: () => true,
    runAgyModels: async () => { agyCalls++; return agyOutput; },
  };

  const first = await discoverCatalog({ ...opts, waitForRefresh: true });
  assert.equal(agyCalls, 1);

  // Never leak tokens or base URLs from claude settings.json
  const serialized = JSON.stringify(first);
  assert.doesNotMatch(serialized, /sk-super-secret|secret\.example/);

  // Verify agy family grouping, embedded efforts, and orchestrator empty efforts
  assert.equal(first.drivers.agy.default_model, 'gemini-4-neon-xhigh');
  assert.equal(first.drivers.agy.default_effort, 'xhigh');
  const neon = first.drivers.agy.models.find(m => m.id === 'gemini-4-neon-xhigh')!;
  assert.deepEqual(neon.efforts, ['low', 'high', 'xhigh']);
  assert.equal(neon.embedded_effort, 'xhigh');
  assert.equal(neon.variants?.low, 'gemini-4-neon-low');
  const carbon = first.drivers.agy.models.find(m => m.id === 'gemini-4-carbon-high')!;
  assert.deepEqual(carbon.efforts, ['low', 'high']);
  const orch = first.drivers.agy.models.find(m => m.id === 'gemini-pro-orchestrator-neon')!;
  assert.deepEqual(orch.efforts, []);

  // Verify claude aliases, target models, per-model effortLevel, and absence of 'none'
  assert.equal(first.drivers.claude.default_model, 'fable');
  assert.equal(first.drivers.claude.default_effort, 'xhigh');
  assert.ok(!first.drivers.claude.cli_efforts.includes('none'));
  assert.equal(first.drivers.claude.models[0].label, 'fable → gpt-6.3-astra');
  assert.equal(first.drivers.claude.models.find(m => m.id === 'opus')?.default_effort, 'high');

  // Verify codex ordering, hidden filtering, and per-model effort differences
  assert.equal(first.drivers.codex.default_model, 'gpt-6.3-astra');
  assert.equal(first.drivers.codex.default_effort, 'high');
  assert.deepEqual(first.drivers.codex.models.map(m => m.id), ['gpt-6.3-astra', 'gpt-6-luna']);
  assert.deepEqual(first.drivers.codex.models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.deepEqual(first.drivers.codex.models[1].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(first.drivers.codex.models[0].effort_descriptions?.ultra, 'Auto delegate');

  // Cached hit should not re-invoke agy models
  const second = await discoverCatalog(opts);
  assert.equal(agyCalls, 1);
  assert.equal(second.drivers.agy.refreshing, false);
  assert.equal(second.drivers.agy.models.length, 6);

  // forceRefresh should re-invoke agy models
  await discoverCatalog({ ...opts, forceRefresh: true });
  assert.equal(agyCalls, 2);
});

test('driver-specific effort validation rejects unsupported cross-vendor combinations and accepts codex ultra/persistent', () => {
  assert.deepEqual(BUILTIN_DEFAULTS.coordinator, { driver: 'agy', model: null, effort: null });
  assert.equal(BUILTIN_DEFAULTS.coordinator_profile_id, 'agy-default');
  assert.deepEqual(BUILTIN_DEFAULTS.worker_pool, [
    { driver: 'claude', model: null, effort: null },
    { driver: 'codex', model: null, effort: null },
  ]);
  assert.deepEqual(BUILTIN_DEFAULTS.verifier, { driver: 'codex', model: null, effort: null });
  assert.equal(BUILTIN_DEFAULTS.agent_pool.length, 3);

  // Valid codex ultra / persistent (legacy payload auto-synthesizes agent_pool and deduplicates matching specs)
  const parsedLegacy = roleDefaultsSchema.parse({
    coordinator: { driver: 'agy', model: null, effort: 'none' },
    worker_pool: [
      { driver: 'claude', model: 'fable', effort: 'xhigh' },
      { driver: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' },
    ],
    verifier: { driver: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' },
  });
  assert.equal(parsedLegacy.agent_pool.length, 4);
  assert.equal(parsedLegacy.coordinator_profile_id, 'agy-default');

  // Legacy identical worker + verifier merge cleanly into a single multi-role profile preserving worker order
  const mergedLegacy = roleDefaultsSchema.parse({
    coordinator: { driver: 'agy', model: 'gemini-4-neon-xhigh', effort: null },
    worker_pool: [
      { driver: 'claude', model: null, effort: null },
      { driver: 'codex', model: null, effort: 'xhigh' },
    ],
    verifier: { driver: 'codex', model: null, effort: 'xhigh' },
  });
  assert.equal(mergedLegacy.agent_pool.length, 3);
  const mergedCodex = mergedLegacy.agent_pool.find(p => p.driver === 'codex')!;
  assert.deepEqual(mergedCodex.roles, ['worker', 'verifier']);

  // New candidate agent_pool format with domain specialties & profile_id resolution
  const poolDefaults = roleDefaultsSchema.parse({
    coordinator_profile_id: 'opus-lead',
    agent_pool: [
      {
        id: 'opus-lead', label: 'Opus 统筹', driver: 'claude', model: 'opus', effort: 'high',
        roles: ['coordinator', 'worker'], specialty: '统筹规划、架构设计', enabled: true,
      },
      {
        id: 'gemini-fe', label: 'Gemini 前端', driver: 'agy', model: 'gemini-4-neon-high', effort: null,
        roles: ['worker'], specialty: '前端 UI、CSS 与交互设计', enabled: true,
      },
      {
        id: 'gpt-be', label: 'GPT 后端', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh',
        roles: ['worker', 'verifier'], specialty: '后端 API、算法与红队审查', enabled: true,
      },
      {
        id: 'paused-agent', label: '停用测试', driver: 'claude', model: null, effort: null,
        roles: ['worker'], specialty: '停用项', enabled: false,
      },
    ],
  });
  assert.deepEqual(poolDefaults.coordinator, { driver: 'claude', model: 'opus', effort: 'high' });
  assert.deepEqual(resolveCoordinatorAgent(poolDefaults), { driver: 'claude', model: 'opus', effort: 'high' });
  assert.deepEqual(resolveMemberAgent(poolDefaults, { role: 'worker', profile_id: 'gemini-fe' }), {
    driver: 'agy', model: 'gemini-4-neon-high', effort: null,
  });
  assert.deepEqual(resolveMemberAgent(poolDefaults, { role: 'verifier', profile_id: 'gpt-be' }), {
    driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh',
  });
  assert.throws(() => resolveMemberAgent(poolDefaults, { role: 'verifier', profile_id: 'gemini-fe' }), /not configured for role/);
  assert.throws(() => resolveMemberAgent(poolDefaults, { role: 'worker', profile_id: 'paused-agent' }), /disabled/);
  assert.throws(() => resolveMemberAgent(poolDefaults, { role: 'worker', profile_id: 'missing' }), /Unknown agent profile_id/);

  // profile_id strictly locks driver, model, and effort; conflicting overrides reject while matching values pass
  assert.throws(
    () => resolveMemberAgent(poolDefaults, { role: 'verifier', profile_id: 'gpt-be', effort: 'medium' }),
    { code: 'INVALID_ARGUMENT', message: /Cannot override effort on configured profile_id "gpt-be"/ },
  );
  assert.throws(
    () => resolveMemberAgent(poolDefaults, { role: 'verifier', profile_id: 'gpt-be', effort: null }),
    { code: 'INVALID_ARGUMENT', message: /Cannot override effort/ },
  );
  assert.throws(
    () => resolveMemberAgent(poolDefaults, { role: 'worker', profile_id: 'gemini-fe', model: 'gemini-4-neon-low' }),
    { code: 'INVALID_ARGUMENT', message: /Cannot override model on configured profile_id "gemini-fe"/ },
  );
  assert.throws(
    () => resolveMemberAgent(poolDefaults, { role: 'worker', profile_id: 'gemini-fe', driver: 'codex' }),
    { code: 'INVALID_ARGUMENT', message: /Cannot override driver on configured profile_id "gemini-fe"/ },
  );
  assert.throws(
    () => resolveCoordinatorAgent(poolDefaults, { profile_id: 'opus-lead', effort: 'low' }),
    { code: 'INVALID_ARGUMENT', message: /Cannot override effort on configured profile_id "opus-lead"/ },
  );
  assert.deepEqual(
    resolveMemberAgent(poolDefaults, { role: 'verifier', profile_id: 'gpt-be', driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' }),
    { driver: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
  );
  assert.deepEqual(
    resolveCoordinatorAgent(poolDefaults, { profile_id: 'opus-lead', driver: 'claude', model: 'opus', effort: 'high' }),
    { driver: 'claude', model: 'opus', effort: 'high' },
  );

  // Reject duplicate IDs or all-disabled pool
  assert.throws(() => roleDefaultsSchema.parse({
    agent_pool: [
      { id: 'dup', driver: 'agy', model: null, effort: null, roles: ['worker'], enabled: true },
      { id: 'dup', driver: 'codex', model: null, effort: null, roles: ['worker'], enabled: true },
    ],
  }), /Duplicate agent profile id/);
  assert.throws(() => roleDefaultsSchema.parse({
    agent_pool: [{ id: 'off', driver: 'agy', model: null, effort: null, roles: ['worker'], enabled: false }],
  }), /At least one agent profile must be enabled/);

  // Invalid: claude does not support 'none' or 'ultra'
  for (const bad of ['none', 'ultra', 'persistent']) {
    assert.throws(() => roleDefaultsSchema.parse({
      coordinator: BUILTIN_DEFAULTS.coordinator,
      verifier: BUILTIN_DEFAULTS.verifier,
      worker_pool: [{ driver: 'claude', model: null, effort: bad }],
    }), /claude does not support effort/);
  }
  // Invalid: codex does not support 'none'
  assert.throws(() => roleDefaultsSchema.parse({
    coordinator: BUILTIN_DEFAULTS.coordinator,
    worker_pool: BUILTIN_DEFAULTS.worker_pool,
    verifier: { driver: 'codex', model: null, effort: 'none' },
  }), /codex does not support effort/);
  // Invalid: agy does not support 'ultra'
  assert.throws(() => roleDefaultsSchema.parse({
    worker_pool: BUILTIN_DEFAULTS.worker_pool,
    verifier: BUILTIN_DEFAULTS.verifier,
    coordinator: { driver: 'agy', model: null, effort: 'ultra' },
  }), /agy does not support effort/);

  // resolveMemberAgent rejects effort incompatible with inherited driver
  assert.throws(() => resolveMemberAgent(BUILTIN_DEFAULTS, { role: 'worker', effort: 'none' }), { code: 'INVALID_ARGUMENT' });
});

test('presets/default.yaml does not hardcode effort: low and resolveEffectiveEffort flags codex low-fallback', async t => {
  const defaultPreset = loadPreset();
  assert.ok(defaultPreset.members.every(m => m.effort == null), 'presets/default.yaml must inherit CLI default instead of hardcoding low');

  clearCatalogCacheForTests();
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-effort-fallback-'));
  t.after(() => { clearCatalogCacheForTests(); rmSync(root, { recursive: true }); });
  const { mkdirSync } = await import('node:fs');
  const codexHome = join(root, 'codex');
  mkdirSync(codexHome, { recursive: true });

  // config.toml omits model_reasoning_effort; models_cache.json defaults gpt-6.3-astra to low and gpt-6-luna to medium
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n');
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-12-16T00:00:00Z',
    models: [
      {
        slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
      },
      {
        slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', priority: 2,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
    ],
  }));

  const snap = discoverLocalCatalogSync({
    codexHome,
    claudeDir: join(root, 'missing-claude'),
    agySettingsPath: join(root, 'missing-agy.json'),
    agyCachePath: join(root, 'missing-agy-cache.json'),
    checkInstalled: () => true,
  });
  assert.equal(snap.drivers.codex.config_effort, null);
  assert.equal(snap.drivers.codex.default_effort, 'low');

  // Unset effort + unset config.toml => warns about fallback to low on gpt-6.3-astra
  const lowFallback = resolveEffectiveEffort({ driver: 'codex', model: null, effort: null }, snap.drivers.codex);
  assert.equal(lowFallback.effective_effort, 'low');
  assert.equal(lowFallback.effort_source, 'model_default');
  assert.match(lowFallback.effort_warning ?? '', /model_reasoning_effort.*low/);

  // Switching to gpt-6-luna (default medium) uses model default medium with no low warning
  const medFallback = resolveEffectiveEffort({ driver: 'codex', model: 'gpt-6-luna', effort: null }, snap.drivers.codex);
  assert.equal(medFallback.effective_effort, 'medium');
  assert.equal(medFallback.effort_source, 'model_default');
  assert.equal(medFallback.effort_warning, null);

  // Explicit effort clears warning
  const explicit = resolveEffectiveEffort({ driver: 'codex', model: null, effort: 'xhigh' }, snap.drivers.codex);
  assert.equal(explicit.effective_effort, 'xhigh');
  assert.equal(explicit.effort_source, 'explicit');
  assert.equal(explicit.effort_warning, null);

  // Adding model_reasoning_effort in config.toml resolves via config with no warning
  writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "xhigh"\n');
  clearCatalogCacheForTests();
  const snapWithCfg = discoverLocalCatalogSync({
    codexHome,
    claudeDir: join(root, 'missing-claude'),
    agySettingsPath: join(root, 'missing-agy.json'),
    agyCachePath: join(root, 'missing-agy-cache.json'),
    checkInstalled: () => true,
  });
  assert.equal(snapWithCfg.drivers.codex.config_effort, 'xhigh');
  const fromConfig = resolveEffectiveEffort({ driver: 'codex', model: null, effort: null }, snapWithCfg.drivers.codex);
  assert.equal(fromConfig.effective_effort, 'xhigh');
  assert.equal(fromConfig.effort_source, 'config');
  assert.equal(fromConfig.effort_warning, null);
});
