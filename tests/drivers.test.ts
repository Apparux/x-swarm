import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractActivityFromLine, extractSessionIdFromLine, readMemberActivity, writeMemberActivity, clearMemberActivity } from '../src/drivers/activity.ts';
import { parseAgy } from '../src/drivers/agy.ts';
import { parseClaude } from '../src/drivers/claude.ts';
import { parseCodex } from '../src/drivers/codex.ts';
import { getDriver } from '../src/drivers/index.ts';
import { runAgent, spawnCli } from '../src/drivers/spawn.ts';
import { DriverError, X_SWARM_TOOLS, type DriverName } from '../src/drivers/types.ts';

test('exact fresh and resume matrix in both permission modes, including isolated MCP bindings', t => {
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-"cli space-'));
  t.after(() => rmSync(root, { recursive: true }));
  const runtimeDir = join(root, '.x-swarm/runtime/worker-a');
  const serverScriptPath = join(root, 'src/mcp/server.ts');
  const dbPath = join(root, '.x-swarm/board.db');
  const mcp = { runtimeDir, serverScriptPath, dbPath, repoRoot: root, memberId: 'worker-a', swarmId: 's' };
  const env = { X_SWARM_DB_PATH: dbPath, X_SWARM_SWARM_ID: 's', X_SWARM_MEMBER_ID: 'worker-a', X_SWARM_REPO_ROOT: root };
  const binding = { command: 'node', args: [serverScriptPath], env };
  const config = join(runtimeDir, 'mcp.json');
  const prompt = '- flag-like markdown\n"$(not a shell)"';
  assert.deepEqual(X_SWARM_TOOLS, ['board_read', 'board_post', 'blind_submit', 'blind_reveal', 'cast_verdict', 'get_worktree_diff', 'switch_member']);
  for (const mode of ['write', 'readonly'] as const) for (const resumeSessionId of [null, 'sid']) {
    const write = mode === 'write';
    const targetDir = write ? join(root, '.x-swarm/wt/worker-a') : root;
    const req = { prompt, mode, targetDir, mcp, model: 'model', effort: 'high' as const, resumeSessionId };
    const suffix = ['--model', 'model', '--effort', 'high'];
    const claude = getDriver('claude').buildArgs(req);
    assert.deepEqual(claude, { spawnCwd: targetDir, args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode',
      ...write ? ['bypassPermissions'] : ['dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*'],
      '--mcp-config', config, '--strict-mcp-config', ...suffix,
      ...resumeSessionId ? ['--resume', 'sid'] : [], '--', prompt,
    ] });
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { mcpServers: { x_swarm: binding } });
    const codex = getDriver('codex').buildArgs(req);
    const sandbox = write ? 'workspace-write' : 'read-only';
    assert.deepEqual(codex, { spawnCwd: targetDir, args: [
      ...resumeSessionId ? ['exec', 'resume', '--json', '-c', `sandbox_mode="${sandbox}"`] : ['exec', '--json', '-s', sandbox, '-C', targetDir],
      '-c', 'approval_policy="never"',
      '-m', 'model', '-c', 'model_reasoning_effort="high"', '-c', 'mcp_servers.x_swarm.command="node"',
      '-c', `mcp_servers.x_swarm.args=[${JSON.stringify(serverScriptPath)}]`,
      '-c', `mcp_servers.x_swarm.env={X_SWARM_DB_PATH=${JSON.stringify(dbPath)},X_SWARM_SWARM_ID="s",X_SWARM_MEMBER_ID="worker-a",X_SWARM_REPO_ROOT=${JSON.stringify(root)}}`,
      ...X_SWARM_TOOLS.flatMap(tool => ['-c', `mcp_servers.x_swarm.tools.${tool}.approval_mode="approve"`]),
      '--', ...resumeSessionId ? ['sid'] : [], prompt,
    ] });
    const agy = getDriver('agy').buildArgs(req);
    assert.deepEqual(agy, { spawnCwd: runtimeDir, args: [
      '-p', prompt, '--output-format', 'stream-json', '--mode',
      ...write ? ['auto', '--dangerously-skip-permissions', '--add-dir', targetDir] :
        ['plan', '--add-dir', targetDir, '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","command(*)"]}}'],
      ...suffix, ...resumeSessionId ? ['--conversation', 'sid'] : [],
    ] });
    const tools: Record<string, { eager: boolean }> = Object.fromEntries(X_SWARM_TOOLS.map(key => [key, { eager: true }]));
    assert.deepEqual(JSON.parse(readFileSync(join(runtimeDir, '.agents/mcp_config.json'), 'utf8')),
      { mcpServers: { x_swarm: { ...binding, tools } } });
    for (const flag of ['--bare', '--continue', '--no-session-persistence', '--worktree', '--last', '--ephemeral',
      '--dangerously-bypass-approvals-and-sandbox', '--disable-slash-commands']) {
      assert.ok(![...claude.args, ...agy.args, ...codex.args].includes(flag));
    }
    assert.ok(!claude.args.includes('-c') && !agy.args.includes('-c'));
    if (resumeSessionId) assert.ok(!codex.args.includes('-C') && !codex.args.includes('-s'));
  }
});

test('Claude and agy require successful JSON with a non-empty session', () => {
  const claude = { subtype: 'success', session_id: 'c', result: 'ok\n' };
  const agy = { status: 'SUCCESS', conversation_id: 'a', response: 'ok\n' };
  assert.deepEqual(parseClaude(JSON.stringify(claude)), { sessionId: 'c', text: 'ok\n' });
  assert.deepEqual(parseAgy(JSON.stringify(agy)), { sessionId: 'a', text: 'ok' });
  for (const raw of [{ ...claude, is_error: true }, { ...claude, subtype: 'failure' }, { subtype: 'success' }]) {
    assert.throws(() => parseClaude(JSON.stringify(raw)));
  }
  assert.throws(() => parseAgy(JSON.stringify({ ...agy, status: 'ERROR', error: 'bad' })), /bad/);
  assert.throws(() => parseAgy('{"status":"SUCCESS","conversation_id":" "}'), /session/);
  for (const parse of [parseAgy, parseClaude, parseCodex]) assert.throws(() => parse('not JSON'));

  // NDJSON stream-json parsing for Claude and agy
  const claudeStream = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs-1' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/src/db/board.ts' } }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cs-1', result: 'done' }),
  ].join('\n');
  assert.deepEqual(parseClaude(claudeStream), { sessionId: 'cs-1', text: 'done' });

  const agyStream = [
    JSON.stringify({ event: 'init', conversation_id: 'ag-1', init: { cwd: '/repo' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'ag-1', status: 'SUCCESS', response: 'ok\n' } }),
  ].join('\n');
  assert.deepEqual(parseAgy(agyStream), { sessionId: 'ag-1', text: 'ok' });
});

test('live activity extractors parse agy, claude, codex NDJSON and stream callbacks fire before exit', async t => {
  const agyTool = extractActivityFromLine('agy', JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/a/b/src/app.ts' } } },
  }));
  assert.equal(agyTool?.text, 'Editing …/src/app.ts');
  assert.equal(agyTool?.kind, 'tool');

  const claudeThink = extractActivityFromLine('claude', JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: '**检查锁竞争边界**\n更多细节' }] },
  }));
  assert.equal(claudeThink?.text, '检查锁竞争边界');
  assert.equal(claudeThink?.kind, 'thinking');

  const claudeMcp = extractActivityFromLine('claude', JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'mcp__x_swarm__board_post', input: {} }] },
  }));
  assert.equal(claudeMcp?.text, 'Calling board_post');

  const codexCmd = extractActivityFromLine('codex', JSON.stringify({
    type: 'item.started',
    item: { type: 'command_execution', command: 'node --test tests/board.test.ts' },
  }));
  assert.equal(codexCmd?.text, 'Running node --test tests/board.test.ts');

  assert.equal(extractSessionIdFromLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 'th-1' })), 'th-1');
  assert.equal(extractSessionIdFromLine('claude', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1' })), 'cl-1');
  assert.equal(extractSessionIdFromLine('agy', JSON.stringify({ event: 'init', conversation_id: 'ag-1' })), 'ag-1');
  assert.equal(extractSessionIdFromLine('codex', 'not-json'), null);

  // Verify live stdout line streaming & activity file persistence
  const root = realpathSync(mkdtempSync('/tmp/x-swarm-act-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtimeDir = join(root, '.x-swarm/runtime/worker_a');
  const seen: string[] = [];
  const fakeScript = [
    `console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'/repo/src/index.ts'}}]}}));`,
    `console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'s-live',result:'ok'}));`,
  ].join('');
  await spawnCli(process.execPath, ['-e', fakeScript], root, 5000, process.env, true, line => {
    const act = extractActivityFromLine('claude', line);
    if (act) { seen.push(act.text); writeMemberActivity(runtimeDir, 'sw-1', act); }
  });
  assert.deepEqual(seen, ['Reading …/src/index.ts']);
  assert.equal(readMemberActivity(root, 'sw-1', 'worker_a')?.text, 'Reading …/src/index.ts');
  assert.equal(readMemberActivity(root, 'other-swarm', 'worker_a'), null);
  clearMemberActivity(runtimeDir);
  assert.equal(readMemberActivity(root, 'sw-1', 'worker_a'), null);
});

test('Codex first thread, last final answer, fallback and explicit event failures', () => {
  const begin = '{"type":"thread.started","thread_id":"first"}\n\n';
  const message = (text: string, phase?: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text, phase } }) + '\n';
  const events = begin + begin.replace('first', 'second') + message('a') + message('b');
  assert.deepEqual(parseCodex(events), { sessionId: 'first', text: 'b' });
  assert.equal(parseCodex(events + message('c', 'final_answer') + message('d', 'final_answer') + message('e')).text, 'd');
  for (const line of ['bad', '{"type":"error"}', '{"type":"turn.failed"}', '{"item":{"type":"mcp_tool_call","status":"failed"}}']) {
    assert.throws(() => parseCodex(events + line));
  }
  assert.throws(() => parseCodex(message('no thread')), /session/);
  assert.throws(() => parseCodex('{"type":"thread.started"}\n' + begin), /session/);
});

test('spawn separates diagnostics, preserves exit code and redacts positional data', async () => {
  const cwd = process.cwd();
  const code = 'console.log("out");console.error("first\\nsecond")';
  const output = await spawnCli(process.execPath, ['-e', code], cwd);
  assert.equal(output.rawStdout, 'out\n');
  assert.equal(output.rawStderr, 'first\nsecond\n');
  await assert.rejects(spawnCli(process.execPath, ['-e', code + ';process.exitCode=9', '--', '--secret'], cwd), err => {
    assert.ok(err instanceof DriverError);
    assert.equal(err.exitCode, 9);
    assert.equal(err.timedOut, false);
    assert.equal(err.stderr, output.rawStderr);
    assert.equal(err.stdoutSnippet, output.rawStdout);
    assert.match(err.message, /exit=9 cwd=.* args=.* stderr=first second/);
    assert.doesNotMatch(err.message, /[\n\r]|secret/);
    return true;
  });
});

test('resume rejects a new session from a successful CLI process', async () => {
  const root = process.cwd();
  const driver = {
    ...getDriver('claude'), name: process.execPath as DriverName,
    buildArgs: () => ({ spawnCwd: root, args: ['-e', `console.log('{"subtype":"success","session_id":"new"}')`] }),
  };
  await assert.rejects(runAgent(driver, {
    prompt: 'continue', targetDir: root, mode: 'readonly', resumeSessionId: 'old',
    mcp: { serverScriptPath: '', dbPath: '', repoRoot: root, runtimeDir: root, memberId: 'a', swarmId: 's' },
  }, parseClaude), { name: 'DriverError', exitCode: 0, message: /Resume session mismatch: expected old, got new/ });
});

test('diagnostics retain subcommands, permissions and resume ID but not prompts or MCP values', () => {
  const message = (driver: string, ...args: string[]) => {
    const { message } = new DriverError(driver, args, '/repo', 1, false, 'failed', '');
    assert.doesNotMatch(message, /private prompt|private config/);
    return message;
  };
  assert.match(message('git', '-C', '/repo', 'worktree', 'add', '-b', 'branch'), /"worktree","add","-b","branch"/);
  assert.match(message('codex', 'exec', 'resume', '-c', 'sandbox_mode="read-only"', '-c',
    'mcp_servers.x_swarm.env=private config', '--', 'session', 'private prompt'), /"exec","resume".*read-only.*"session","<redacted>"/);
  assert.match(message('codex', 'exec', '-s', 'workspace-write', '--', 'private prompt'), /"-s","workspace-write"/);
  assert.match(message('claude', '-p', '--permission-mode', 'dontAsk', '--', 'private prompt'), /"--permission-mode","dontAsk"/);
  assert.match(message('agy', '-p', 'private prompt', '--mode', 'plan'), /"-p","<redacted>","--mode","plan"/);
});

test('timeout sends TERM then KILL after the three-second grace, including the inherited leaf process', async () => {
  const cwd = process.cwd();
  const args = ['--input-type=module', '-e', `
    import { spawnCli } from './src/drivers/spawn.ts';
    import { channel } from 'node:diagnostics_channel';
    process.on('SIGTERM', () => console.error('TERM'));
    console.log(process.pid);
    channel('child_process').subscribe(({ process: child }) => child.once('spawn', () => console.log(child.pid)));
    setInterval(() => {}, 1000);
    const leaf = ['-e', 'setTimeout(() => {}, 6000)'];
    await spawnCli(process.execPath, leaf, process.cwd(), 10000, process.env, false)
      .catch(error => console.error(error.cause.message));
  `];
  const start = Date.now();
  await assert.rejects(spawnCli(process.execPath, args, cwd, 500), error => {
    assert.ok(error instanceof DriverError);
    assert.equal(error.driver, process.execPath);
    assert.deepEqual(error.args, args);
    assert.equal(error.cwd, cwd);
    assert.equal(error.timedOut, true);
    assert.equal(error.exitCode, null);
    assert.match(error.message, /exit=TIMEOUT .*stderr=TERM .*SIGKILL/);
    assert.ok(Date.now() - start >= 3450);
    const [pid, leafPid] = error.stdoutSnippet.trim().split('\n').map(Number);
    assert.ok(pid > 0 && leafPid > 0);
    assert.throws(() => process.kill(leafPid, 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    return true;
  });
});
