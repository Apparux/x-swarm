import { createInterface } from 'node:readline';

export interface McpToolRequest {
  params: { name: string; arguments?: Record<string, unknown> };
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface StdioMcpServerOptions {
  name: string;
  version: string;
  listTools: () => Promise<{ tools: McpToolDefinition[] }> | { tools: McpToolDefinition[] };
  callTool: (req: McpToolRequest) => Promise<McpToolResult> | McpToolResult;
  onSignal?: () => Promise<void> | void;
  onClose?: () => void;
}

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export function startStdioMcpServer(options: StdioMcpServerOptions) {
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    try { options.onClose?.(); } catch { /* ignore cleanup error */ }
  };

  const write = (payload: Record<string, unknown>) => {
    if (closed || process.stdout.destroyed) return;
    process.stdout.write(JSON.stringify(payload) + '\n');
  };

  const sendResult = (id: unknown, result: unknown) => {
    write({ jsonrpc: '2.0', id, result });
  };

  const sendError = (id: unknown, code: number, message: string) => {
    write({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const handleMessage = async (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendError(null, -32600, 'Invalid Request');
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = msg.id;
    const method = typeof msg.method === 'string' ? msg.method : '';

    // Notifications (no id) never receive a JSON-RPC response.
    if (!hasId) return;
    if (!method) {
      sendError(id, -32600, 'Invalid Request');
      return;
    }

    const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params))
      ? msg.params as Record<string, unknown>
      : {};

    try {
      if (method === 'initialize') {
        const requested = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: options.name, version: options.version },
        });
        return;
      }
      if (method === 'ping') {
        sendResult(id, {});
        return;
      }
      if (method === 'tools/list') {
        sendResult(id, await options.listTools());
        return;
      }
      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
          ? params.arguments as Record<string, unknown>
          : {};
        sendResult(id, await options.callTool({ params: { name, arguments: args } }));
        return;
      }
      sendError(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendError(id, -32603, message);
    }
  };

  const inFlight = new Set<Promise<void>>();
  let stdinEnded = false;
  let shuttingDown = false;
  const maybeFinishOnEof = () => {
    if (stdinEnded && !shuttingDown && inFlight.size === 0) finish();
  };

  process.stdout.on('error', err => {
    if ((err as NodeJS.ErrnoException).code === 'EPIPE') finish();
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const task = handleMessage(line).finally(() => {
      inFlight.delete(task);
      maybeFinishOnEof();
    });
    inFlight.add(task);
  });
  const onEof = () => {
    stdinEnded = true;
    maybeFinishOnEof();
  };
  rl.once('close', onEof);
  process.stdin.once('end', onEof);
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
    try { await options.onSignal?.(); } catch { /* ignore cleanup error */ }
    if (inFlight.size) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    finish();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
}
