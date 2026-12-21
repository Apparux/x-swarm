import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const source = fileURLToPath(new URL('..', import.meta.url));
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const read = path => readFileSync(path, 'utf8');
function inspectLink(path) {
  if (!stat(path)?.isSymbolicLink()) return { isLink: false, own: false, broken: false, target: null };
  let rawTarget = null;
  try { rawTarget = readlinkSync(path); } catch { /* ignore */ }
  try {
    return { isLink: true, own: realpathSync(path) === resolve(source), broken: false, target: rawTarget };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const resolvedTarget = rawTarget ? resolve(dirname(path), rawTarget) : null;
      return { isLink: true, own: resolvedTarget === resolve(source), broken: true, target: rawTarget };
    }
    return { isLink: true, own: false, broken: true, target: rawTarget };
  }
}
const ownLink = path => inspectLink(path).own;
// File integrity matters on update/uninstall: a directory marker alone cannot detect user edits.
const fingerprint = data => hash('sha256', data);
const marked = body => `${body}\n<!-- x-swarm-managed ${fingerprint(body)} -->\n`;
const skill = 'skills/xswarm/SKILL.md';
const sidecar = 'sidecars/xswarm_panel/sidecar.json';
const legacyFiles = ['sidecars/xswarm_board/sidecar.json'];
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
  const homeReal = realpathSync(homedir());
  for (const variant of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    const rawBuiltin = join(homeReal, '.gemini', variant, 'builtin');
    let builtin = rawBuiltin;
    try {
      if (stat(rawBuiltin)) builtin = realpathSync(rawBuiltin);
    } catch { /* broken symlink — keep lexical path */ }
    if (workspace && (base === builtin || base.startsWith(builtin + sep))) {
      throw new Error(`Refusing to modify Antigravity builtin directory: ${base}`);
    }
  }
  const config = join(base, workspace ? '.agents' : '.gemini/config');
  const plugin = join(config, 'plugins/x-swarm'), shortcut = join(config, skill);
  const owner = join(plugin, '.x-swarm-managed');
  checkDirectories([...(workspace ? [] : [join(base, '.gemini')]), config, join(config, 'plugins')]);

  // Check plugin destination before writing. Never traverse a linked plugin to update its files.
  const entry = stat(plugin), linkInfo = inspectLink(plugin), linked = linkInfo.own;
  let manifest = null;
  if (entry?.isDirectory() && stat(owner)?.isFile() && stat(owner).nlink === 1) {
    try {
      manifest = JSON.parse(read(owner));
    } catch (error) {
      throw new Error(`Corrupted managed manifest at ${owner}: ${error.message}. Inspect or remove ${plugin} manually.`);
    }
  }
  const managed = manifest?.source === source && manifest.files;
  const short = stat(shortcut);
  const current = short?.isFile() && short.nlink === 1 ? read(shortcut) : '';
  const ownedShort = current === marked(current.replace(/\n<!-- x-swarm-managed [a-f0-9]+ -->\n$/, ''));
  if (!uninstall && entry && !managed && !linked) {
    const detail = linkInfo.broken ? ` (broken symlink -> ${linkInfo.target ?? 'unknown'})` : '';
    throw new Error(`Refusing to overwrite unmanaged ${plugin}${detail}`);
  }
  if (uninstall && entry && !managed && !linked) {
    if (linkInfo.broken) {
      console.error(`Refusing to uninstall unmanaged broken symlink ${plugin} -> ${linkInfo.target ?? 'unknown'}`);
    } else {
      console.error(`Refusing to uninstall unmanaged ${plugin} (not managed by install-plugin.mjs; if installed via agy plugin install, run: agy plugin uninstall x-swarm)`);
    }
    process.exitCode = 1;
    return;
  }
  const dirs = ['skills/xswarm', 'skills', 'rules', 'assets', 'sidecars/xswarm_panel', 'sidecars/xswarm_board', 'sidecars']
    .map(name => join(plugin, name));
  const owned = [];
  const legacyOwned = [];
  if (managed) {
    checkDirectories(dirs);
    for (const file of files) {
      const path = join(plugin, file), existing = stat(path);
      if (!existing) continue;
      if (existing.isFile() && existing.nlink === 1 && fingerprint(readFileSync(path)) === managed[file]) owned.push(path);
      else if (!uninstall) throw new Error(`Refusing to overwrite modified plugin file: ${path}`);
      else console.warn(`Keeping modified plugin file: ${path}`);
    }
    for (const file of legacyFiles) {
      const path = join(plugin, file), existing = stat(path);
      if (!existing) continue;
      if (existing.isFile() && existing.nlink === 1 && fingerprint(readFileSync(path)) === managed[file]) {
        owned.push(path);
        legacyOwned.push(path);
      } else if (!uninstall) {
        throw new Error(`Refusing to overwrite modified legacy plugin file: ${path}`);
      } else {
        console.warn(`Keeping modified legacy plugin file: ${path}`);
      }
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
  } else if (managed && legacyOwned.length) {
    for (const path of legacyOwned) unlinkSync(path);
    const legacyDir = join(plugin, 'sidecars/xswarm_board');
    if (stat(legacyDir) && !readdirSync(legacyDir).length) rmdirSync(legacyDir);
  }
  // Clean up any legacy managed shortcut copy (Antigravity now exposes plugin skills directly as /xswarm).
  if (ownedShort) {
    unlinkSync(shortcut);
    if (stat(dirname(shortcut))?.isDirectory() && !readdirSync(dirname(shortcut)).length) rmdirSync(dirname(shortcut));
  }
  if (uninstall) return;

  mkdirSync(dirname(plugin), { recursive: true });
  if (mode === 'symlink') {
    if (!linked) symlinkSync(resolve(source), plugin, 'dir');
    console.warn('agy 1.5.30 运行时可能跳过跨根软链；未加载时请改用 --mode sync。');
  } else {
    const rendered = files.map(file => {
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
        const stopPath = join(source, 'hooks/stop-audit-check.mjs').replaceAll("'", "'\\''");
        const prePath = join(source, 'hooks/pre-tool-guard.mjs').replaceAll("'", "'\\''");
        hooks['xswarm-stop-audit'].Stop[0].command = `node '${stopPath}'`;
        if (hooks['xswarm-coordinator-guard']?.PreToolUse?.[0]?.hooks?.[0]) {
          hooks['xswarm-coordinator-guard'].PreToolUse[0].hooks[0].command = `node '${prePath}'`;
        }
        data = JSON.stringify(hooks, null, 2);
      }
      return { file, path: join(plugin, file), data, hash: fingerprint(data) };
    });
    const installed = Object.fromEntries(rendered.map(item => [item.file, item.hash]));
    const createdFiles = [];
    const createdDirs = [];
    const ensureDir = dir => {
      if (stat(dir)) return;
      const parent = dirname(dir);
      if (parent !== dir) ensureDir(parent);
      mkdirSync(dir);
      createdDirs.push(dir);
    };
    const syncDirs = ['skills/xswarm', 'skills', 'rules', 'assets', 'sidecars/xswarm_panel', 'sidecars']
      .map(name => join(plugin, name));
    try {
      ensureDir(plugin);
      for (const dir of syncDirs) ensureDir(dir);
      for (const item of rendered) {
        const existed = Boolean(stat(item.path));
        writeFileSync(item.path, item.data);
        if (!existed) createdFiles.push(item.path);
      }
      const ownerExisted = Boolean(stat(owner));
      writeFileSync(owner, JSON.stringify({ source, files: installed }), { flag: managed ? 'w' : 'wx' });
      if (!ownerExisted) createdFiles.push(owner);
    } catch (error) {
      for (const path of createdFiles.reverse()) {
        try { unlinkSync(path); } catch { /* ignore */ }
      }
      for (const dir of createdDirs.reverse()) {
        try { if (stat(dir) && !readdirSync(dir).length) rmdirSync(dir); } catch { /* ignore */ }
      }
      throw error;
    }
  }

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
