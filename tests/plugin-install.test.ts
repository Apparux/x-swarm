import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { loadPreset } from '../src/orchestrator/preset.ts';

const read = (path: string) => readFileSync(path, 'utf8');
const skill = 'skills/xswarm/SKILL.md';
const sidecar = 'sidecars/xswarm_board/sidecar.json';
const logo = 'assets/logo.svg';
function sandbox(run: (home: string, install: (...args: string[]) => string, agy: (...args: string[]) => string) => void) {
  const home = realpathSync(mkdtempSync('/tmp/x-swarm-install-'));
  const options = { env: { ...process.env, HOME: home }, encoding: 'utf8', stdio: 'pipe' } as const;
  try {
    run(home, (...args) => execFileSync(process.execPath, ['scripts/install-plugin.mjs', ...args], options),
      (...args) => execFileSync('agy', ['plugin', ...args], options));
    for (const file of ['.gemini/config/config.json', '.claude.json', '.codex/config.toml']) {
      assert.ok(!existsSync(join(home, file)), file);
    }
  } finally { rmSync(home, { recursive: true }); }
}

test('real agy strict discovery, explicit invocation only, targeted rule and valid default-ultra preset', () =>
  sandbox((_, __, agy) => {
    const { components, findings } = JSON.parse(agy('validate', '.', '--strict', '--json'));
    const { hooks, mcpServers, rules, skills } = components;
    assert.deepEqual({ hooks, mcpServers, rules, skills }, { hooks: 1, mcpServers: 1, rules: 1, skills: 1 });
    assert.equal(components.sidecars, 1);
    assert.deepEqual(findings, []);
    const manifest = JSON.parse(read(sidecar));
    assert.equal(manifest.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
    assert.equal(resolve(dirname(sidecar), manifest.args[0]), resolve('src/sidecar/server.ts'));
    assert.ok(!('agent_permissions' in manifest));
    assert.match(read(skill).split('---')[1], /^disable-model-invocation: true$/m);
    assert.match(read('rules/gatekeeper.md').split('---')[1], /^trigger: model_decision$/m);
    assert.equal(loadPreset('presets/default-ultra.yaml').name, 'default-ultra');
  }));

test('isolated global sync is real, discoverable and repeatable; uninstall removes only managed files', () =>
  sandbox((home, install, agy) => {
    const config = join(home, '.gemini/config'), plugin = join(config, 'plugins/x-swarm');
    install();
    install();
    assert.ok(lstatSync(plugin).isDirectory());
    assert.ok(!existsSync(join(plugin, 'node_modules')));
    for (const file of ['plugin.json', skill, 'rules/gatekeeper.md', logo]) assert.equal(read(join(plugin, file)), read(file));
    assert.deepEqual(JSON.parse(read(join(plugin, sidecar))).args, [resolve('src/sidecar/server.ts')]);
    assert.deepEqual(JSON.parse(agy('validate', plugin, '--strict', '--json')).findings, []);
    // Plugin skill is exposed directly as /xswarm; never create a duplicate top-level shortcut copy.
    assert.ok(!existsSync(join(config, skill)));
    assert.deepEqual(JSON.parse(read(join(plugin, 'mcp_config.json'))).mcpServers.control.args,
      [resolve('src/mcp/server.ts'), '--coordinator']);
    const hook = JSON.parse(read(join(plugin, 'hooks.json')))['xswarm-stop-audit'].Stop[0];
    assert.ok(hook.command.includes(resolve('hooks/stop-audit-check.mjs')));
    const listed = () => JSON.parse(agy('list', '--json')).some((p: { name: string; enabled: boolean }) => p.name === 'x-swarm' && p.enabled);
    assert.ok(listed());
    install('--uninstall');
    install('--uninstall');
    assert.ok(!existsSync(plugin) && !existsSync(dirname(join(config, skill))) && !listed());
  }));

test('sync to symlink refuses extras before removing any managed files', () =>
  sandbox((home, install, agy) => {
    install();
    const plugin = join(home, '.gemini/config/plugins/x-swarm');
    const manifest = read(join(plugin, '.x-swarm-managed'));
    writeFileSync(join(plugin, 'user.md'), 'mine');
    assert.throws(() => install('--mode', 'symlink'), /unmanaged entry: .*user\.md/);
    assert.equal(read(join(plugin, 'plugin.json')), read('plugin.json'));
    assert.equal(read(join(plugin, '.x-swarm-managed')), manifest);
    assert.equal(read(join(plugin, 'user.md')), 'mine');
    agy('validate', plugin, '--strict');
    install();
  }));

test('workspace install and uninstall reject builtin targets and their aliases before writing', () =>
  sandbox((home, install) => {
    const builtin = join(home, '.gemini/antigravity-cli/builtin');
    const swarm = join(builtin, 'plugins/swarm'), link = join(home, 'alias');
    mkdirSync(swarm, { recursive: true });
    symlinkSync(swarm, link);
    for (const target of [builtin, swarm, link]) {
      for (const args of [[], ['--uninstall']]) {
        assert.throws(() => install('--scope', 'workspace', '--target', target, ...args), /Refusing to modify Antigravity builtin/);
        assert.ok(!existsSync(join(target, '.agents')));
      }
    }
  }));

test('workspace install and uninstall protect builtin plugins when .gemini is a symlink', () =>
  sandbox((home, install) => {
    const real = join(home, 'gemini-data');
    mkdirSync(join(real, 'antigravity-cli/builtin/plugins/swarm'), { recursive: true });
    symlinkSync(real, join(home, '.gemini'));
    const target = join(home, '.gemini/antigravity-cli/builtin/plugins/swarm');
    for (const args of [[], ['--uninstall']]) {
      assert.throws(() => install('--scope', 'workspace', '--target', target, ...args), /Refusing to modify Antigravity builtin/);
      assert.deepEqual(readdirSync(target), []);
    }
  }));

test('workspace symlink and sync can replace each other without following the link into the source', () =>
  sandbox((home, install) => {
    const scope = ['--scope', 'workspace', '--target', home];
    const plugin = join(home, '.agents/plugins/x-swarm');
    install(...scope, '--mode', 'symlink');
    assert.ok(lstatSync(plugin).isSymbolicLink());
    assert.equal(realpathSync(plugin), realpathSync('.'));
    assert.deepEqual(JSON.parse(read(join(plugin, sidecar))).args, ['../../src/sidecar/server.ts']);
    assert.equal(read(join(plugin, logo)), read(logo));
    install(...scope);
    assert.ok(lstatSync(plugin).isDirectory());
    install(...scope, '--mode', 'symlink');
    install(...scope, '--uninstall');
    assert.equal(lstatSync(plugin, { throwIfNoEntry: false }), undefined);
    assert.ok(!existsSync(join(home, '.agents', skill)) && existsSync('plugin.json'));
  }));

test('legacy managed shortcut is auto-cleaned while foreign short skill, extras and linked destinations survive', async () => {
  const { hash } = await import('node:crypto');
  sandbox((home, install) => {
    const config = join(home, '.gemini/config'), shortcut = join(config, skill), plugin = join(config, 'plugins/x-swarm');
    // Seed a legacy x-swarm-managed shortcut and ensure install removes it cleanly.
    mkdirSync(dirname(shortcut), { recursive: true });
    const legacyBody = 'legacy xswarm shortcut';
    writeFileSync(shortcut, `${legacyBody}\n<!-- x-swarm-managed ${hash('sha256', legacyBody)} -->\n`);
    install();
    assert.ok(!existsSync(shortcut));
    assert.ok(!existsSync(dirname(shortcut)));

    const rule = join(plugin, 'rules/gatekeeper.md');
    writeFileSync(rule, 'user rule');
    assert.throws(() => install(), /modified/);
    assert.equal(read(rule), 'user rule');
    mkdirSync(dirname(shortcut), { recursive: true });
    const custom = 'user custom skill\n';
    writeFileSync(shortcut, custom);
    writeFileSync(join(plugin, 'user.md'), 'user file');
    const conflict = spawnSync(process.execPath, ['scripts/install-plugin.mjs'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /modified/);
    install('--uninstall');
    assert.equal(read(shortcut), custom);
    assert.equal(read(rule), 'user rule');
    assert.equal(read(join(plugin, 'user.md')), 'user file');
    mkdirSync(join(home, '.agents'));
    symlinkSync(config, join(home, '.agents/plugins'));
    assert.throws(() => install('--scope', 'workspace', '--target', home), /real directory/);
  });
});
