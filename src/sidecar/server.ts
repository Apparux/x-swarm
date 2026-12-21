import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { CatalogOptions } from '../drivers/catalog.ts';
import { createHub } from './sse.ts';

const HTML_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'";

type CachedAsset = { sig: string; raw: Buffer; gz: Buffer | null };
const assets = new Map([['/', 'index.html'], ['/styles.css', 'styles.css'], ['/bees.js', 'bees.js'], ['/app.js', 'app.js'], ['/graph.js', 'graph.js']]);
const routes = new Map<string, 'snapshot' | 'messages' | 'raw'>([
  ['/api/swarm', 'snapshot'], ['/api/swarm/messages', 'messages'], ['/api/swarm/raw', 'raw'],
]);
const assetCache = new Map<string, CachedAsset>();
let preloadCached: CachedAsset | null = null;

function packAsset(raw: Buffer, sig: string): CachedAsset {
  return { sig, raw, gz: raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : null };
}
function getPreloadAsset(): CachedAsset {
  if (preloadCached) return preloadCached;
  let buf: Buffer;
  try { buf = readFileSync(new URL('preload.js', import.meta.resolve('sidecar_sdk'))); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') buf = Buffer.from('// Standalone browser');
    else throw e;
  }
  preloadCached = packAsset(buf, 'preload');
  return preloadCached;
}
function getWebAsset(pathname: string): CachedAsset {
  if (pathname === '/preload.js') return getPreloadAsset();
  const fileUrl = new URL(`web/${assets.get(pathname)}`, import.meta.url);
  const info = statSync(fileUrl, { bigint: true });
  const sig = `${info.ino}:${info.size}:${info.mtimeNs}`;
  const hit = assetCache.get(pathname);
  if (hit && hit.sig === sig) return hit;
  const packed = packAsset(readFileSync(fileUrl), sig);
  assetCache.set(pathname, packed);
  return packed;
}

type Backend = {
  snapshot: typeof import('./snapshot.ts');
  catalog: typeof import('../drivers/catalog.ts');
  defaults: typeof import('../orchestrator/defaults.ts');
  board: typeof import('../db/board.ts');
  zod: typeof import('../vendor/zod.mjs');
};
let backendPromise: Promise<Backend> | null = null;
let loadedBackend: Backend | null = null;
function loadBackend(): Promise<Backend> {
  if (loadedBackend) return Promise.resolve(loadedBackend);
  backendPromise ??= Promise.all([
    import('./snapshot.ts'),
    import('../drivers/catalog.ts'),
    import('../orchestrator/defaults.ts'),
    import('../db/board.ts'),
    import('../vendor/zod.mjs'),
  ]).then(([snapshot, catalog, defaults, board, zod]) => {
    loadedBackend = { snapshot, catalog, defaults, board, zod };
    return loadedBackend;
  });
  return backendPromise;
}

const statuses: Record<string, number> = { INVALID_ARGUMENT: 400, UNKNOWN_SWARM: 404, UNKNOWN_MEMBER: 404,
  FORBIDDEN_ROLE: 403, FORBIDDEN_REPO: 403, MEMBER_BUSY: 409, DUPLICATE_MEMBER: 409, MEMBER_ID_REUSED: 409,
  BLIND_PENDING: 409, BLIND_ALREADY_REVEALED: 409, UNMERGED_WORKTREE: 409, SWARM_HALTED: 409, SWARM_INACTIVE: 409,
  SWARM_ACTIVE: 409, NO_WORKTREE: 409,
  TOO_LARGE: 413, DATABASE_BUSY: 503 };
function canonicalDir(path: string, allowRelative = false): string | null {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (!allowRelative && (!isAbsolute(trimmed) || trimmed.split('/').includes('..'))) return null;
  try {
    const resolved = realpathSync(allowRelative ? resolve(trimmed) : trimmed);
    return statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}
function assertAllowedRepoRoot(payload: unknown, allowedRaw: string | undefined, BoardErrorCtor: typeof import('../db/board.ts').BoardError) {
  if (!payload || typeof payload !== 'object' || typeof (payload as { repo_root?: unknown }).repo_root !== 'string') {
    throw new BoardErrorCtor('INVALID_ARGUMENT', 'Missing repo_root');
  }
  const requested = (payload as { repo_root: string }).repo_root;
  if (!isAbsolute(requested) || requested.includes('\0') || requested.split('/').includes('..')) {
    throw new BoardErrorCtor('INVALID_ARGUMENT', 'Invalid workspace path');
  }
  const expected = allowedRaw ? canonicalDir(allowedRaw, true) : null;
  const actual = canonicalDir(requested, false);
  if (!expected || !actual || actual !== expected) {
    throw new BoardErrorCtor('FORBIDDEN_REPO', 'Repository outside allowed --repo-root');
  }
}
function loopbackHost(value?: string) {
  const host = value?.trim().toLowerCase() ?? '';
  const match = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(host);
  const port = match ? Number(match[2]) : 0;
  return port >= 1 && port <= 65535 ? host : null;
}
function json(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed || res.closed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}
async function body(req: IncomingMessage, BoardErrorCtor: typeof import('../db/board.ts').BoardError, maxBytes = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new BoardErrorCtor('TOO_LARGE', `Maximum body size is ${Math.round(maxBytes / 1024)} KiB`);
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new BoardErrorCtor('INVALID_ARGUMENT', 'Expected JSON'); }
}

export async function createSidecarServer(options: {
  port?: number;
  repoRoot?: string;
  restrictRepoRoot?: boolean;
  token?: string;
  catalogOptions?: CatalogOptions;
  lazyBackend?: boolean;
  enableWake?: boolean;
  wakeDir?: string;
} = {}) {
  const env = process.env;
  const port = options.port ?? Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || env.X_SWARM_SIDECAR_PORT || 0);
  const repoRoot = options.repoRoot ?? env.X_SWARM_REPO_ROOT;
  const restrictRepoRoot = Boolean(options.restrictRepoRoot);
  const token = options.token ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const hub = createHub();
  const seenRoots: string[] = [];
  const rememberRoot = (root: string | null | undefined, defaultsMod?: typeof import('../orchestrator/defaults.ts')) => {
    if (!root || restrictRepoRoot) return;
    const idx = seenRoots.indexOf(root);
    if (idx !== -1) seenRoots.splice(idx, 1);
    seenRoots.unshift(root);
    if (seenRoots.length > 12) seenRoots.length = 12;
    defaultsMod?.recordRecentWorkspace(root);
  };
  const resolveRoots = (
    q: URLSearchParams,
    snapshotMod: typeof import('./snapshot.ts'),
    defaultsMod: typeof import('../orchestrator/defaults.ts'),
  ) => {
    const roots = q.has('repo_root') ? [q.get('repo_root')!] : q.getAll('workspace');
    if (!roots.length && repoRoot) roots.push(repoRoot);
    if (!roots.length && !restrictRepoRoot && q.get('fallback') === 'recent') {
      const candidates = [...seenRoots, ...defaultsMod.listRecentWorkspaces()];
      const summaries = snapshotMod.summarizeWorkspaces(candidates);
      if (summaries.length) roots.push(summaries[0].repo_root);
    }
    return roots;
  };
  if (!options.lazyBackend) await loadBackend();
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    let pathname: string;
    let q: URLSearchParams;
    try {
      ({ pathname, searchParams: q } = new URL(req.url!, 'http://127.0.0.1'));
    } catch {
      return json(res, 400, { error: 'Invalid argument' });
    }
    if (req.method === 'GET' && (assets.has(pathname) || pathname === '/preload.js')) {
      try {
        const type = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        const asset = getWebAsset(pathname);
        const accept = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : '';
        const useGz = Boolean(asset.gz && /\bgzip\b/i.test(accept));
        const payload = useGz ? asset.gz! : asset.raw;
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        if (pathname === '/') res.setHeader('Content-Security-Policy', HTML_CSP);
        res.setHeader('Vary', 'Accept-Encoding');
        if (useGz) res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(payload.length));
        return res.end(payload);
      } catch {
        return json(res, 500, { error: 'Board unavailable' });
      }
    }
    const { host, origin } = req.headers;
    const hostNorm = loopbackHost(host);
    const forwardedRaw = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0] : undefined;
    const forwarded = loopbackHost(forwardedRaw);
    const originLower = origin?.toLowerCase();
    const originOk = originLower === undefined || originLower === `http://${hostNorm}`
      || (forwarded !== null && originLower === `http://${forwarded}`) || originLower.startsWith('plugin:');
    if (!hostNorm || !originOk) {
      console.error(`[x-swarm] 403 ${req.method} ${pathname} host=${host ?? ''} origin=${origin ?? ''} xfh=${forwardedRaw?.trim() ?? ''}`);
      return json(res, 403, { error: 'Forbidden origin' });
    }
    // Fast synchronous path for SSE & read views once backend is warm (zero microtask delay).
    if (loadedBackend && req.method === 'GET' && pathname === '/api/swarm/events') {
      try {
        const roots = resolveRoots(q, loadedBackend.snapshot, loadedBackend.defaults);
        const selection = { roots, swarmId: q.get('swarm_id') ?? undefined };
        hub.subscribe(req, res, selection, loadedBackend.snapshot.readView);
        return;
      } catch (e) {
        if (e instanceof loadedBackend.board.BoardError) return json(res, statuses[e.code] ?? 400, { error: e.code, message: e.message });
        return json(res, 500, { error: 'Board unavailable' });
      }
    }
    void (async () => {
      try {
        const { snapshot, catalog, defaults, board } = loadedBackend ?? await loadBackend();
        if (req.method === 'POST') {
          if (token && req.headers['x-sidecar-token'] !== token && q.get('token') !== token) {
            return json(res, 401, { error: 'Invalid sidecar token' });
          }
          if (pathname === '/api/swarm/defaults') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot && payload && typeof payload === 'object' && 'repo_root' in payload) {
              assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            }
            const saved = defaults.writeRoleDefaults(payload);
            return json(res, 200, { defaults: saved, source: 'file', error: null, builtin: defaults.BUILTIN_DEFAULTS });
          }
          if (pathname === '/api/swarm/catalog/refresh') {
            return json(res, 200, await catalog.discoverCatalog({ ...options.catalogOptions, forceRefresh: true }));
          }
          if (pathname === '/api/swarm/board/post') {
            const payload = await body(req, board.BoardError, 73728);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = snapshot.postBoardMessage(payload, r => hub.notify(r, 'mention_wake'));
            hub.notify(root, 'board_posted');
            return json(res, 200, result);
          }
          if (pathname === '/api/swarm/coordinator/run') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = snapshot.triggerCoordinatorTurn(payload, r => hub.notify(r, 'coordinator_run'));
            hub.notify(root, 'coordinator_run');
            return json(res, 202, result);
          }
          if (pathname === '/api/swarm/doctor/fix') {
            const payload = await body(req, board.BoardError);
            const fixId = typeof payload?.fix_id === 'string' ? payload.fix_id : '';
            if (payload && typeof payload === 'object' && 'repo_root' in payload && restrictRepoRoot) {
              assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            }
            const targetRepo = typeof payload?.repo_root === 'string' ? payload.repo_root : repoRoot;
            const { applyDoctorFix } = await import('../orchestrator/doctor.ts');
            const out = await applyDoctorFix(fixId, { repoRoot: targetRepo, catalogOptions: options.catalogOptions, wakeDir: options.wakeDir });
            if (targetRepo) hub.notify(targetRepo, 'doctor_fix');
            return json(res, 200, out);
          }
          if (pathname === '/api/swarm/worktree/preflight') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { result } = await snapshot.preflightSwarmWorktree(payload);
            return json(res, 200, result);
          }
          if (pathname === '/api/swarm/worktree/merge') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = await snapshot.mergeSwarmWorktree(payload);
            hub.notify(root, 'worktree_merged');
            return json(res, result.outcome === 'merged' ? 200 : 409, result);
          }
          if (pathname === '/api/swarm/worktree/gc') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = await snapshot.gcSwarmWorktrees(payload);
            hub.notify(root, 'worktree_gc');
            return json(res, 200, result);
          }
          if (pathname === '/api/swarm/archive') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = snapshot.archiveRepoSwarm(payload);
            hub.notify(root, 'swarm_archived');
            return json(res, 200, result);
          }
          if (pathname === '/api/swarm/cleanup') {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = await snapshot.cleanupRepoSwarms(payload);
            hub.notify(root, 'swarm_cleaned');
            return json(res, 200, result);
          }
          const action = pathname === '/api/swarm/member' ? { fn: snapshot.switchSwarmMember, reason: 'member_switched' }
            : pathname === '/api/swarm/member/add' ? { fn: snapshot.addSwarmMember, reason: 'member_added' }
            : pathname === '/api/swarm/member/remove' ? { fn: snapshot.removeSwarmMember, reason: 'member_removed' } : null;
          if (action) {
            const payload = await body(req, board.BoardError);
            if (restrictRepoRoot) assertAllowedRepoRoot(payload, repoRoot, board.BoardError);
            const { root, result } = action.fn(payload);
            hub.notify(root, action.reason);
            return json(res, 200, result);
          }
        }
        if (req.method === 'GET') {
          if (pathname === '/api/swarm/defaults') return json(res, 200, { ...defaults.readRoleDefaults(), builtin: defaults.BUILTIN_DEFAULTS });
          if (pathname === '/api/swarm/catalog') {
            const waitForRefresh = q.get('wait') === '1';
            return json(res, 200, await catalog.discoverCatalog({ ...options.catalogOptions, waitForRefresh }));
          }
          if (pathname === '/api/swarm/workspaces') {
            const candidates = restrictRepoRoot
              ? (repoRoot ? [repoRoot] : [])
              : [...(repoRoot ? [repoRoot] : []), ...seenRoots, ...defaults.listRecentWorkspaces()];
            return json(res, 200, { workspaces: snapshot.summarizeWorkspaces(candidates) });
          }
          const roots = resolveRoots(q, snapshot, defaults);
          const selection = { roots, swarmId: q.get('swarm_id') ?? undefined };
          if (pathname === '/api/swarm/events') { hub.subscribe(req, res, selection, snapshot.readView); return; }
          if (pathname === '/api/swarm/diffs') return json(res, 200, await snapshot.readDiffs(selection, q));
          if (pathname === '/api/swarm/transcript') return json(res, 200, snapshot.readTranscriptView(selection, q));
          if (pathname === '/api/swarm/list') return json(res, 200, snapshot.listRepoSwarms(selection, q.get('include_archived') === '1'));
          if (pathname === '/api/swarm/doctor') {
            if (restrictRepoRoot && q.has('repo_root')) {
              assertAllowedRepoRoot({ repo_root: q.get('repo_root') }, repoRoot, board.BoardError);
            }
            const { runSwarmDoctor } = await import('../orchestrator/doctor.ts');
            return json(res, 200, await runSwarmDoctor({
              repoRoot: restrictRepoRoot ? (repoRoot ?? null) : (roots[0] ?? repoRoot ?? null),
              catalogOptions: options.catalogOptions,
              wakeDir: options.wakeDir,
            }));
          }
          const view = routes.get(pathname);
          if (view) {
            const data = snapshot.readView(selection, view, q);
            if (!data.empty && data.repo_root) rememberRoot(data.repo_root, defaults);
            return json(res, 200, data);
          }
        }
        json(res, 404, { error: 'Not found' });
      } catch (e) {
        const b = loadedBackend ?? (backendPromise ? await backendPromise.catch(() => null) : null);
        if (b && e instanceof b.board.BoardError) return json(res, statuses[e.code] ?? 400, { error: e.code, message: e.message });
        if (b && e instanceof b.zod.ZodError) {
          const message = e.issues[0]?.message || 'Invalid argument';
          return json(res, 400, { error: 'Invalid argument', message });
        }
        if ((e as NodeJS.ErrnoException).code === 'ERR_INVALID_URL') return json(res, 400, { error: 'Invalid argument' });
        json(res, 500, { error: 'Board unavailable' });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  // Warm up SQLite/snapshot modules asynchronously right after TCP port is accepting connections.
  if (options.lazyBackend) void loadBackend().catch(() => {});
  const shouldWake = options.enableWake ?? Boolean(env.ANTIGRAVITY_LS_ADDRESS || env.X_SWARM_WAKE_ENABLED === '1');
  let wakeConsumer: ReturnType<typeof import('./wake.ts').createWakeConsumer> | null = null;
  if (shouldWake) {
    try {
      const { createWakeConsumer } = await import('./wake.ts');
      wakeConsumer = createWakeConsumer({ wakeDir: options.wakeDir });
      wakeConsumer.start();
    } catch {
      wakeConsumer = null;
    }
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP address');
  async function close() {
    hub.close();
    if (wakeConsumer) await wakeConsumer.stop().catch(() => undefined);
    if (loadedBackend) await loadedBackend.snapshot.shutdownBackgroundTasks(1200);
    return new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  return { server, hub, url: `http://127.0.0.1:${address.port}`, close };
}

if (import.meta.main) {
  for (const pipe of [process.stdout, process.stderr]) pipe.on('error', err => { if (err.code !== 'EPIPE') throw err; });
  const { values } = parseArgs({ options: { port: { type: 'string' }, 'repo-root': { type: 'string' } } });
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.X_SWARM_SIDECAR_PORT || values.port || 0);
  const envToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim() || undefined;
  const standaloneToken = envToken ? undefined : randomBytes(24).toString('hex');
  const cliRepoRoot = values['repo-root'];
  const app = await createSidecarServer({
    port,
    repoRoot: cliRepoRoot,
    restrictRepoRoot: cliRepoRoot !== undefined,
    token: envToken ?? standaloneToken,
    lazyBackend: true,
  });
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await app.close(); process.exitCode = 0; };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const listenUrl = standaloneToken ? `${app.url}/?token=${standaloneToken}` : app.url;
  console.log(`X-Swarm listening on ${listenUrl}`);
}
