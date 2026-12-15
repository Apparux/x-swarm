import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { parseArgs } from 'node:util';
import { ZodError } from 'zod';
import { BoardError } from '../db/board.ts';
import { readView, switchSwarmMember } from './snapshot.ts';
import { createHub } from './sse.ts';

const assets = new Map([['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js'], ['/graph.js', 'graph.js']]);
const routes = new Map<string, 'snapshot' | 'messages' | 'raw'>([
  ['/api/swarm', 'snapshot'], ['/api/swarm/messages', 'messages'], ['/api/swarm/raw', 'raw'],
]);
function preload() {
  try { return readFileSync(new URL('preload.js', import.meta.resolve('sidecar_sdk'))); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return '// Standalone browser';
    throw e;
  }
}

const statuses: Record<string, number> = { INVALID_ARGUMENT: 400, UNKNOWN_SWARM: 404, UNKNOWN_MEMBER: 404,
  FORBIDDEN_ROLE: 403, MEMBER_BUSY: 409, SWARM_HALTED: 409, SWARM_INACTIVE: 409, TOO_LARGE: 413, DATABASE_BUSY: 503 };
function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}
async function body(req: IncomingMessage) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      req.resume();
      throw new BoardError('TOO_LARGE', 'Maximum body size is 8 KiB');
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new BoardError('INVALID_ARGUMENT', 'Expected JSON'); }
}

export async function createSidecarServer(options: { port?: number; repoRoot?: string; token?: string } = {}) {
  const env = process.env;
  const port = options.port ?? Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || env.X_SWARM_SIDECAR_PORT || 0);
  const repoRoot = options.repoRoot ?? env.X_SWARM_REPO_ROOT;
  const token = options.token ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const hub = createHub();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const { host, origin } = req.headers;
      const { pathname, searchParams: q } = new URL(req.url!, 'http://127.0.0.1');
      if (req.method === 'GET' && (assets.has(pathname) || pathname === '/preload.js')) {
        const type = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        return res.end(pathname === '/preload.js' ? preload() : readFileSync(new URL(`web/${assets.get(pathname)}`, import.meta.url)));
      }
      const local = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
      if (!local.includes(host ?? '') || (origin !== undefined && origin !== `http://${host}` && !origin.startsWith('plugin:'))) {
        return json(res, 403, { error: 'Forbidden origin' });
      }
      if (req.method === 'POST' && pathname === '/api/swarm/member') {
        if (token && req.headers['x-sidecar-token'] !== token && q.get('token') !== token) {
          return json(res, 401, { error: 'Invalid sidecar token' });
        }
        const { root, result } = switchSwarmMember(await body(req));
        hub.notify(root);
        return json(res, 200, result);
      }
      if (req.method === 'GET') {
        const roots = q.has('repo_root') ? [q.get('repo_root')!] : q.getAll('workspace');
        if (!roots.length && repoRoot) roots.push(repoRoot);
        const selection = { roots, swarmId: q.get('swarm_id') ?? undefined };
        if (pathname === '/api/swarm/events') return hub.subscribe(req, res, selection);
        const view = routes.get(pathname);
        if (view) return json(res, 200, readView(selection, view, q));
      }
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof BoardError) return json(res, statuses[e.code] ?? 400, { error: e.code, message: e.message });
      if (e instanceof ZodError || (e as NodeJS.ErrnoException).code === 'ERR_INVALID_URL') return json(res, 400, { error: 'Invalid argument' });
      json(res, 500, { error: 'Board unavailable' });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP address');
  function close() {
    hub.close();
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
  const app = await createSidecarServer({ port, repoRoot: values['repo-root'] });
  const stop = async () => { await app.close(); process.exitCode = 0; };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log(`X-Swarm listening on ${app.url}`);
}
