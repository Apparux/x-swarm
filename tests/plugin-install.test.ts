import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { loadPreset } from '../src/orchestrator/preset.ts';

const read = (path: string) => readFileSync(path, 'utf8');
const skill = 'skills/xswarm/SKILL.md';
const sidecar = 'sidecars/xswarm_panel/sidecar.json';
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
    assert.deepEqual({ hooks, mcpServers, rules, skills }, { hooks: 2, mcpServers: 1, rules: 1, skills: 1 });
    assert.equal(components.sidecars, 1);
    assert.deepEqual(findings, []);
    const manifest = JSON.parse(read(sidecar));
    assert.ok(!sidecar.toLowerCase().includes('swarm_board'), 'Sidecar ID must not collide with antigravity-mobile native swarm_board hijack');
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
    const hooksConfig = JSON.parse(read(join(plugin, 'hooks.json')));
    const hook = hooksConfig['xswarm-stop-audit'].Stop[0];
    assert.ok(hook.command.includes(resolve('hooks/stop-audit-check.mjs')));
    const preHook = hooksConfig['xswarm-coordinator-guard'].PreToolUse[0].hooks[0];
    assert.ok(preHook.command.includes(resolve('hooks/pre-tool-guard.mjs')));
    const listed = () => JSON.parse(agy('list', '--json')).some((p: { name: string; enabled: boolean }) => p.name === 'x-swarm' && p.enabled);
    assert.ok(listed());
    install('--uninstall');
    install('--uninstall');
    assert.ok(!existsSync(plugin) && !existsSync(dirname(join(config, skill))) && !listed());
  }));

test('sync upgrade cleanly removes legacy managed sidecars/xswarm_board without leaving duplicate sidecars', () =>
  sandbox((home, install, agy) => {
    const plugin = join(home, '.gemini/config/plugins/x-swarm');
    // Seed a legacy managed sync install containing sidecars/xswarm_board/sidecar.json
    install();
    const legacyDir = join(plugin, 'sidecars/xswarm_board');
    const legacyFile = join(legacyDir, 'sidecar.json');
    const legacyBody = '{"legacy":true}\n';
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(legacyFile, legacyBody);
    const ownerPath = join(plugin, '.x-swarm-managed');
    const manifest = JSON.parse(read(ownerPath));
    const { hash } = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
    manifest.files['sidecars/xswarm_board/sidecar.json'] = hash('sha256', legacyBody);
    writeFileSync(ownerPath, JSON.stringify(manifest));

    install();
    assert.ok(!existsSync(legacyFile), 'legacy xswarm_board/sidecar.json must be removed on sync upgrade');
    assert.ok(!existsSync(legacyDir), 'empty legacy xswarm_board directory must be cleaned');
    assert.ok(existsSync(join(plugin, sidecar)));
    assert.deepEqual(JSON.parse(agy('validate', plugin, '--strict', '--json')).findings, []);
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

test('official agy plugin install works out of the box with ZERO node_modules (MCP, Sidecar, Stop Hook) and uninstalls cleanly', async () => {
  const { cpSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { initRepo } = await import('./helpers.ts');

  const tmp = realpathSync(mkdtempSync('/tmp/x-swarm-zerodep-'));
  const staging = join(tmp, 'repo');
  const home = join(tmp, 'home');
  const workRepo = join(tmp, 'work');
  mkdirSync(staging, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(workRepo, { recursive: true });
  try {
    // Copy repository files excluding node_modules and .git to simulate clean `agy plugin install <url>`
    for (const entry of ['plugin.json', 'mcp_config.json', 'hooks.json', 'package.json', 'assets', 'hooks', 'presets', 'rules', 'sidecars', 'skills', 'src']) {
      cpSync(entry, join(staging, entry), { recursive: true });
    }
    const env = { ...process.env, HOME: home };
    execFileSync('agy', ['plugin', 'install', staging], { env, encoding: 'utf8', stdio: 'pipe' });
    const installed = join(home, '.gemini/config/plugins/x-swarm');
    assert.ok(existsSync(join(installed, 'plugin.json')));
    assert.ok(!existsSync(join(installed, 'node_modules')));
    assert.deepEqual(JSON.parse(execFileSync('agy', ['plugin', 'validate', installed, '--strict', '--json'], { env, encoding: 'utf8' })).findings, []);

    await initRepo(workRepo);

    // 1. Verify MCP server (--coordinator) boots and executes swarm_init with ZERO node_modules
    const mcpProc = spawn(process.execPath, [join(installed, 'src/mcp/server.ts'), '--coordinator'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines: string[] = [];
    let buf = '';
    mcpProc.stdout.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    const waitReply = async (id: number) => {
      for (let i = 0; i < 100; i++) {
        const hit = lines.map(l => JSON.parse(l)).find(m => m.id === id);
        if (hit) return hit;
        await new Promise(r => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for MCP reply ${id}`);
    };
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
    const initReply = await waitReply(1);
    assert.equal(initReply.result.serverInfo.name, 'x_swarm');
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listReply = await waitReply(2);
    assert.ok(listReply.result.tools.some((t: { name: string }) => t.name === 'swarm_init'));
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'swarm_init', arguments: { repo_root: workRepo, goal: 'zero-dep-check', preset_path: 'presets/full-roster.yaml' } } }) + '\n');
    const callReply = await waitReply(3);
    assert.ok(!callReply.result.isError);
    assert.equal(JSON.parse(callReply.result.content[0].text).status, 'ACTIVE');
    mcpProc.stdin.end();
    await once(mcpProc, 'exit');

    // 2. Verify Sidecar server boots from sidecars/xswarm_panel with ZERO node_modules
    const sidecarProc = spawn(process.execPath, ['../../src/sidecar/server.ts', '--port', '0', '--repo-root', workRepo], {
      cwd: join(installed, 'sidecars/xswarm_panel'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const [line] = await once(sidecarProc.stdout, 'data');
      const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0];
      assert.equal((await fetch(url + '/')).status, 200);
      const snap = await (await fetch(url + '/api/swarm')).json();
      assert.equal(snap.swarm.goal, 'zero-dep-check');
      assert.equal((await fetch(url + '/api/swarm/defaults')).status, 200);
      assert.equal((await fetch(url + '/api/swarm/diffs')).status, 200);
    } finally {
      sidecarProc.kill('SIGTERM');
      await once(sidecarProc, 'exit');
    }

    // 3. Verify Stop Hook runs from plugin root cwd (matching hooks.json)
    const hookOut = execFileSync(process.execPath, ['./hooks/stop-audit-check.mjs'], {
      cwd: installed,
      env,
      input: JSON.stringify({ cwd: workRepo, terminationReason: 'NO_TOOL_CALL' }),
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(hookOut).decision, 'continue');

    // 4. Verify official `agy plugin uninstall x-swarm` removes the plugin cleanly
    execFileSync('agy', ['plugin', 'uninstall', 'x-swarm'], { env, encoding: 'utf8', stdio: 'pipe' });
    assert.ok(!existsSync(installed));
    assert.deepEqual(JSON.parse(execFileSync('agy', ['plugin', 'list', '--json'], { env, encoding: 'utf8' })), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
