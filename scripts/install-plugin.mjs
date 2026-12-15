import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const source = fileURLToPath(new URL('..', import.meta.url));
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const read = path => readFileSync(path, 'utf8');
const ownLink = path => stat(path)?.isSymbolicLink() && realpathSync(path) === resolve(source);
// File integrity matters on update/uninstall: a directory marker alone cannot detect user edits.
const fingerprint = data => hash('sha256', data);
const marked = body => `${body}\n<!-- x-swarm-managed ${fingerprint(body)} -->\n`;
const skill = 'skills/xswarm/SKILL.md';
const sidecar = 'sidecars/xswarm_board/sidecar.json';
const files = ['plugin.json', skill, 'rules/gatekeeper.md', 'hooks.json', 'mcp_config.json', 'assets/logo.svg', sidecar];

function checkDirectories(paths) {
  for (const path of paths) {
    const entry = stat(path);
    if (entry && !entry.isDirectory()) throw new Error(`Expected a real directory: ${path}`);
  }
}

function install() {
  const { values: { mode, scope, target, uninstall } } = parseArgs({ options: {
    mode: { type: 'string', default: 'sync' }, scope: { type: 'string', default: 'global' },
    target: { type: 'string' }, uninstall: { type: 'boolean' },
  } });
  const workspace = scope === 'workspace';
  if (!['sync', 'symlink'].includes(mode) || !['global', 'workspace'].includes(scope) ||
      (workspace ? !target : target !== undefined)) {
    throw new Error('Usage: [--mode sync|symlink] [--scope workspace --target <dir>] [--uninstall]');
  }
  const base = realpathSync(workspace ? target : homedir());
  const rawBuiltin = join(realpathSync(homedir()), '.gemini/antigravity-cli/builtin');
  const builtin = stat(rawBuiltin) ? realpathSync(rawBuiltin) : rawBuiltin;
  if (workspace && (base === builtin || base.startsWith(builtin + sep))) {
    throw new Error(`Refusing to modify Antigravity builtin directory: ${base}`);
  }
  const config = join(base, workspace ? '.agents' : '.gemini/config');
  const plugin = join(config, 'plugins/x-swarm'), shortcut = join(config, skill);
  const owner = join(plugin, '.x-swarm-managed');
  checkDirectories([...(workspace ? [] : [join(base, '.gemini')]), config, join(config, 'plugins'),
    join(config, 'skills'), dirname(shortcut)]);

  // Check both destinations before touching either. Never traverse a linked plugin to update its files.
  const entry = stat(plugin), linked = ownLink(plugin);
  const manifest = entry?.isDirectory() && stat(owner)?.isFile() && stat(owner).nlink === 1 && JSON.parse(read(owner));
  const managed = manifest?.source === source && manifest.files;
  const short = stat(shortcut);
  const current = short?.isFile() && short.nlink === 1 ? read(shortcut) : '';
  const ownedShort = current === marked(current.replace(/\n<!-- x-swarm-managed [a-f0-9]+ -->\n$/, ''));
  if (!uninstall && ((short && !ownedShort) || (entry && !managed && !linked))) {
    throw new Error(`Refusing to overwrite unmanaged ${short && !ownedShort ? shortcut : plugin}`);
  }
  const dirs = ['skills/xswarm', 'skills', 'rules', 'assets', 'sidecars/xswarm_board', 'sidecars']
    .map(name => join(plugin, name));
  const owned = [];
  if (managed) {
    checkDirectories(dirs);
    for (const file of files) {
      const path = join(plugin, file), existing = stat(path);
      if (!existing) continue;
      if (existing.isFile() && existing.nlink === 1 && fingerprint(readFileSync(path)) === managed[file]) owned.push(path);
      else if (!uninstall) throw new Error(`Refusing to overwrite modified plugin file: ${path}`);
      else console.warn(`Keeping modified plugin file: ${path}`);
    }
  }
  if (managed && mode === 'symlink' && !uninstall) {
    const known = new Set([owner, ...owned, ...dirs]);
    for (const dir of [plugin, ...dirs]) {
      if (!stat(dir)) continue;
      const extra = readdirSync(dir).map(name => join(dir, name)).find(path => !known.has(path));
      if (extra) throw new Error(`Cannot switch to symlink with unmanaged entry: ${extra}`);
    }
  }
  if (linked && (uninstall || mode === 'sync')) unlinkSync(plugin);
  if (managed && (uninstall || mode === 'symlink')) {
    for (const path of owned) unlinkSync(path);
    unlinkSync(owner);
    for (const dir of [...dirs, plugin]) if (stat(dir) && !readdirSync(dir).length) rmdirSync(dir);
  }
  if (uninstall) {
    if (ownedShort) {
      unlinkSync(shortcut);
      if (!readdirSync(dirname(shortcut)).length) rmdirSync(dirname(shortcut));
    }
    return;
  }

  mkdirSync(dirname(plugin), { recursive: true });
  if (mode === 'symlink') {
    if (!linked) symlinkSync(resolve(source), plugin, 'dir');
    console.warn('agy 1.5.30 运行时可能跳过跨根软链；未加载时请改用 --mode sync。');
  } else {
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const installed = {};
    for (const file of files) {
      let data = read(join(source, file));
      if (file === 'mcp_config.json') {
        const config = JSON.parse(data);
        config.mcpServers.control.args[0] = join(source, 'src/mcp/server.ts');
        config.mcpServers.control.env.X_SWARM_PLUGIN_ROOT = resolve(source);
        data = JSON.stringify(config, null, 2);
      } else if (file === sidecar) {
        const config = JSON.parse(data);
        config.args[0] = join(source, 'src/sidecar/server.ts');
        data = JSON.stringify(config, null, 2);
      } else if (file === 'hooks.json') {
        const hooks = JSON.parse(data);
        const path = join(source, 'hooks/stop-audit-check.mjs').replaceAll("'", "'\\''");
        hooks['xswarm-stop-audit'].Stop[0].command = `node '${path}'`;
        data = JSON.stringify(hooks, null, 2);
      }
      writeFileSync(join(plugin, file), data);
      installed[file] = fingerprint(data);
    }
    writeFileSync(owner, JSON.stringify({ source, files: installed }), { flag: managed ? 'w' : 'wx' });
  }
  mkdirSync(dirname(shortcut), { recursive: true });
  const body = read(join(source, skill)).replace('../../rules/gatekeeper.md', '../../plugins/x-swarm/rules/gatekeeper.md');
  writeFileSync(shortcut, marked(body));

  const options = { cwd: base, encoding: 'utf8', stdio: 'pipe' };
  execFileSync('agy', ['plugin', 'validate', plugin, '--strict'], options);
  const list = execFileSync('agy', ['plugin', 'list', '--json'], options);
  if (!list.includes('"x-swarm"')) console.warn('agy plugin list 未发现 x-swarm；请检查作用域并尝试 --mode sync。');
  else console.log(`x-swarm validated and listed (${scope}, ${mode}): ${plugin}`);
}

try { install(); }
catch (error) {
  console.error(error.stderr || error.stdout || error.message);
  process.exitCode = 1;
}
