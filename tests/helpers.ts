import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawnCli } from '../src/drivers/spawn.ts';
import { mcpEnv } from '../src/drivers/types.ts';

export async function git(root: string, ...args: string[]) {
  return (await spawnCli('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], root)).rawStdout;
}

export async function initRepo(root: string) {
  await git(root, 'init', '-q');
  writeFileSync(join(root, '.gitignore'), '.x-swarm/\n');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  await git(root, 'add', '.gitignore', 'base.txt');
  await git(root, 'commit', '-qm', 'base');
}

export async function assertClean(root: string) {
  const list = await git(root, 'worktree', 'list', '--porcelain');
  assert.deepEqual(list.match(/^worktree .+$/gm), [`worktree ${root}`]);
  assert.equal(await git(root, 'branch', '--list', 'x-swarm/*'), '');
  assert.equal(await git(root, 'status', '--porcelain'), '');
}

export function trackChildren() {
  const events = channel('child_process');
  const pids: number[] = [];
  const record = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once('spawn', () => {
      if (child.pid) pids.push(['agy', 'claude', 'codex'].includes(child.spawnfile) ? -child.pid : child.pid);
    });
  };
  events.subscribe(record);
  return {
    pids,
    check() {
      events.unsubscribe(record);
      assert.ok(pids.length > 0);
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `Live process/group ${pid}`);
    },
  };
}

export interface TestMcpToolInfo {
  name: string;
  description?: string;
  inputSchema: { required?: string[]; [key: string]: unknown };
}

export interface TestMcpCallResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

export interface TestMcpClientOptions {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export function createMcpClient(options: TestMcpClientOptions) {
  type Backend = {
    pid: () => number | null;
    listTools: () => Promise<{ tools: TestMcpToolInfo[] }>;
    callTool: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<TestMcpCallResult>;
    close: () => Promise<void>;
  };
  let backend: Backend | null = null;
  const transport = {
    get pid(): number | null {
      return backend?.pid() ?? null;
    },
  };

  async function connectNative(): Promise<Backend> {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit').then(() => {});
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: unknown; result?: unknown; error?: { message?: string } };
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (typeof msg.id !== 'number') return;
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || 'MCP error'));
      else waiter.resolve(msg.result);
    });
    child.once('exit', (code, signal) => {
      rl.close();
      for (const { reject } of pending.values()) {
        reject(new Error(`MCP server exited (${code ?? signal}): ${stderr.slice(-300)}`));
      }
      pending.clear();
    });
    let nextId = 1;
    const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: options.name, version: '1' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return {
      pid: () => child.pid ?? null,
      listTools: () => rpc('tools/list') as Promise<{ tools: TestMcpToolInfo[] }>,
      callTool: req => rpc('tools/call', { name: req.name, arguments: req.arguments ?? {} }) as Promise<TestMcpCallResult>,
      async close() {
        rl.close();
        if (!child.stdin.destroyed) child.stdin.end();
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          exited,
          new Promise<void>(resolve => {
            timer = setTimeout(() => {
              if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
              resolve();
            }, 2000);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (child.exitCode === null) await exited;
      },
    };
  }

  const client = {
    async connect(_transport?: typeof transport) {
      try {
        const [{ Client }, { StdioClientTransport }] = await Promise.all([
          import('@modelcontextprotocol/sdk/client/index.js'),
          import('@modelcontextprotocol/sdk/client/stdio.js'),
        ]);
        const sdkClient = new Client({ name: options.name, version: '1' });
        const sdkTransport = new StdioClientTransport({
          command: options.command,
          args: options.args,
          cwd: options.cwd,
          env: options.env,
        });
        await sdkClient.connect(sdkTransport);
        backend = {
          pid: () => sdkTransport.pid,
          listTools: () => sdkClient.listTools() as Promise<{ tools: TestMcpToolInfo[] }>,
          callTool: req => sdkClient.callTool(req) as Promise<TestMcpCallResult>,
          close: () => sdkClient.close(),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        backend = await connectNative();
      }
    },
    listTools() {
      if (!backend) throw new Error('MCP client not connected');
      return backend.listTools();
    },
    callTool(req: { name: string; arguments?: Record<string, unknown> }) {
      if (!backend) throw new Error('MCP client not connected');
      return backend.callTool(req);
    },
    async close() {
      if (!backend) return;
      const active = backend;
      backend = null;
      await active.close();
    },
  };
  return { client, transport };
}

export function peer(repoRoot: string, swarmId: string, memberId: string) {
  const serverScriptPath = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));
  const { client, transport } = createMcpClient({
    name: 'm1-test',
    command: process.execPath,
    args: [serverScriptPath],
    cwd: repoRoot,
    env: mcpEnv({
      swarmId,
      memberId,
      repoRoot,
      serverScriptPath,
      runtimeDir: join(repoRoot, '.x-swarm/runtime', memberId),
      dbPath: join(repoRoot, '.x-swarm/board.db'),
    }),
  });
  return {
    client,
    transport,
    async call(name: string, args: Record<string, unknown> = {}, expectedError?: string) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(Array.isArray(result.content));
      const [block] = result.content;
      assert.equal(block.type, 'text');
      const value = JSON.parse(block.text);
      assert.equal(result.isError === true, !!expectedError, `${name}: ${value.error ?? 'expected rejection'}`);
      if (expectedError) assert.equal(value.code, expectedError);
      return value;
    },
  };
}
