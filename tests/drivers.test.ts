import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { extractActivityFromLine, extractSessionIdFromLine, readMemberActivity, writeMemberActivity, clearMemberActivity } from '../src/drivers/activity.ts';
import { agyDriver, buildAgyArgs, clearAgyFallbackCache, isAgyEffortRejectionError, parseAgy } from '../src/drivers/agy.ts';
import { buildClaudeArgs, claudeDriver, clearClaudeFallbackCache, isClaudeSettingsRejectionError, parseClaude, toClaudeSandboxPath } from '../src/drivers/claude.ts';
import {
  buildCodexArgs, buildCodexWriteGitEnv, clearCodexCapabilityCache, codexDriver,
  detectCodexSandboxCapability, isCodexV2RejectionError, parseCodex,
  parseCodexFeaturesOutput, resolveWorktreeGitWritablePaths,
} from '../src/drivers/codex.ts';
import { resolveWorktreeGitWritablePaths as resolveWorktreeGitWritablePathsShared } from '../src/drivers/worktree-git.ts';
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
  const savedCompat = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  t.after(() => {
    if (savedCompat === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = savedCompat;
  });
  for (const mode of ['write', 'readonly', 'verify'] as const) for (const resumeSessionId of [null, 'sid']) {
    const write = mode === 'write';
    const verify = mode === 'verify';
    const targetDir = write ? join(root, '.x-swarm/wt/worker-a') : root;
    const req = { prompt, mode, targetDir, mcp, model: 'model', effort: 'high' as const, resumeSessionId };
    const suffix = ['--model', 'model', '--effort', 'high'];
    const claude = getDriver('claude').buildArgs(req);
    const claudeSandboxArgs = mode === 'readonly'
      ? []
      : ['--settings', '{"sandbox":{"network":{"allowLocalBinding":true}}}'];
    assert.deepEqual(claude, { spawnCwd: targetDir, args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode',
      ...write
        ? ['bypassPermissions']
        : verify
          ? ['dontAsk', '--tools', 'Read,Glob,Grep,Bash', '--allowedTools', 'Read,Glob,Grep,Bash,mcp__x_swarm__*', '--disallowedTools', 'Edit,Write,NotebookEdit']
          : ['dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*'],
      ...claudeSandboxArgs,
      '--mcp-config', config, '--strict-mcp-config', ...suffix,
      ...resumeSessionId ? ['--resume', 'sid'] : [], '--', prompt,
    ] });
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { mcpServers: { x_swarm: binding } });
    const codex = getDriver('codex').buildArgs(req);
    const v2SandboxArgs = mode === 'readonly'
      ? ['-c', 'default_permissions=":read-only"']
      : [
          '--enable', 'network_proxy',
          '-c', 'default_permissions="xswarm"',
          '-c', `permissions.xswarm.extends="${write ? ':workspace' : ':read-only'}"`,
          '-c', 'permissions.xswarm.network.enabled=true',
          '-c', 'permissions.xswarm.network.allow_local_binding=true',
          '-c', 'permissions.xswarm.network.mode="limited"',
        ];
    assert.deepEqual(codex, { spawnCwd: targetDir, args: [
      ...resumeSessionId ? ['exec', 'resume', '--json'] : ['exec', '--json', '-C', targetDir],
      ...v2SandboxArgs,
      '-c', 'approval_policy="never"',
      '-m', 'model', '-c', 'model_reasoning_effort="high"', '-c', 'mcp_servers.x_swarm.command="node"',
      '-c', `mcp_servers.x_swarm.args=[${JSON.stringify(serverScriptPath)}]`,
      '-c', `mcp_servers.x_swarm.env={X_SWARM_DB_PATH=${JSON.stringify(dbPath)},X_SWARM_SWARM_ID="s",X_SWARM_MEMBER_ID="worker-a",X_SWARM_REPO_ROOT=${JSON.stringify(root)}}`,
      ...X_SWARM_TOOLS.flatMap(tool => ['-c', `mcp_servers.x_swarm.tools.${tool}.approval_mode="approve"`]),
      '--', ...resumeSessionId ? ['sid'] : [], prompt,
    ] });
    const codexLegacy = buildCodexArgs({ ...req, sandboxCompat: 'legacy' });
    const sandbox = write ? 'workspace-write' : 'read-only';
    assert.deepEqual(codexLegacy, { spawnCwd: targetDir, args: [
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
      ...write
        ? ['auto', '--dangerously-skip-permissions', '--add-dir', targetDir]
        : verify
          ? ['plan', '--add-dir', targetDir, '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)","command(*)"],"deny":["write_file(*)","edit_file(*)"]}}']
          : ['plan', '--add-dir', targetDir, '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","edit_file(*)","command(*)"]}}'],
      ...suffix, ...resumeSessionId ? ['--conversation', 'sid'] : [],
    ] });
    const tools: Record<string, { eager: boolean }> = Object.fromEntries(X_SWARM_TOOLS.map(key => [key, { eager: true }]));
    assert.deepEqual(JSON.parse(readFileSync(join(runtimeDir, '.agents/mcp_config.json'), 'utf8')),
      { mcpServers: { x_swarm: { ...binding, tools } } });
    for (const flag of ['--bare', '--continue', '--no-session-persistence', '--worktree', '--last', '--ephemeral',
      '--dangerously-bypass-approvals-and-sandbox', '--disable-slash-commands']) {
      assert.ok(![...claude.args, ...agy.args, ...codex.args, ...codexLegacy.args].includes(flag));
    }
    assert.ok(!claude.args.includes('-c') && !agy.args.includes('-c'));
    if (resumeSessionId) {
      assert.ok(!codex.args.includes('-C') && !codex.args.includes('-s'));
      assert.ok(!codexLegacy.args.includes('-C') && !codexLegacy.args.includes('-s'));
    }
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

  assert.equal(extractActivityFromLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }))?.text, 'Starting session…');
  assert.equal(extractActivityFromLine('codex', JSON.stringify({ type: 'turn.started' }))?.text, 'Thinking…');
  assert.equal(extractActivityFromLine('claude', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1' }))?.text, 'Starting session…');
  assert.equal(extractActivityFromLine('agy', JSON.stringify({ event: 'init', conversation_id: 'ag-1' }))?.text, 'Starting session…');
  assert.equal(extractActivityFromLine('agy', JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'thinking', state: 'ACTIVE', thinking: '**规划边界校验**\n细节' },
  }))?.text, '规划边界校验');
  assert.equal(extractActivityFromLine('agy', JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'planner_response', state: 'ACTIVE' },
  }))?.text, 'Thinking…');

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

test('Codex reports only recovered MCP failures and requires a nonblank message after the last failure', () => {
  const begin = '{"type":"thread.started","thread_id":"thread"}\n';
  const message = (text: string, phase?: string) => JSON.stringify({
    type: 'item.completed', item: { type: 'agent_message', text, phase },
  }) + '\n';
  const failure = (fields: object = {}, type = 'item.completed') => JSON.stringify({
    type, item: { type: 'mcp_tool_call', status: 'failed', ...fields },
  }) + '\n';
  const failed = failure({ tool: 'board_read', name: 'other', server: 'x_swarm', error: { message: 'bad input' } });
  const legacy = '{"item":{"type":"mcp_tool_call","status":"failed"}}\n';
  const stream = begin + message('stale', 'final_answer') + failure({}, 'item.updated') + failed
    + failure({ tool: 4, name: 'retry', server: 1, error: 'x'.repeat(501) })
    + failure({ name: false, error: { message: 42 } }) + legacy;
  assert.deepEqual(parseCodex(stream + message('recovered')), {
    sessionId: 'thread', text: 'recovered',
    nonFatalToolErrors: [
      { tool: 'board_read', server: 'x_swarm', error: 'bad input' },
      { tool: 'retry', error: 'x'.repeat(500) },
      { error: '{"message":42}' },
      { error: 'mcp_tool_call failed' },
    ],
  });
  const recovered = begin + failed.repeat(21) + message('done', 'final_answer') + message('trailing');
  assert.equal(parseCodex(recovered).text, 'done');
  assert.equal(parseCodex(recovered).nonFatalToolErrors?.length, 20);
  for (const events of [failed, failed + message('  '), message('before', 'commentary') + failed, recovered + legacy]) {
    assert.throws(() => parseCodex(begin + events), /mcp_tool_call failed/);
  }
  const twentyFirstErr = begin + failure({ error: 'old-err' }).repeat(20) + failure({ error: 'final-21st-err' });
  assert.throws(() => parseCodex(twentyFirstErr), /final-21st-err/);
  for (const blankErr of ['', { message: '   ' }]) {
    assert.throws(
      () => parseCodex(begin + failure({ error: blankErr })),
      /Codex mcp_tool_call failed without recovery: mcp_tool_call failed$/,
    );
  }
  for (const type of ['turn.failed', 'error']) {
    assert.throws(() => parseCodex(stream + JSON.stringify({ type }) + '\n' + message('later')), { message: `Codex ${type}: {"type":"${type}"}` });
  }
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
    assert.ok(error.timing);
    assert.equal(error.timing.timeout_ms, 500);
    assert.ok(error.timing.driver_ms >= 3450);
    assert.ok(error.timing.first_output_ms !== null && error.timing.first_output_ms >= 0);
    assert.ok(error.timing.last_output_ms_ago !== null && error.timing.last_output_ms_ago >= 0);
    assert.ok(error.timing.stdout_bytes > 0);
    assert.ok(error.timing.stderr_bytes > 0);
    return true;
  });
});

test('resolveWorktreeGitWritablePaths handles linked x-swarm worktrees, flat branches, detached HEAD, symlinks, and non-worktrees', t => {
  const base = realpathSync(mkdtempSync('/tmp/x-swarm-wt-paths-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo space "q"');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'base.txt'), 'hello\n');
  execFileSync('git', ['-C', repo, 'add', 'base.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);

  // Non-worktree primary repo & non-git directory return []
  assert.deepEqual(resolveWorktreeGitWritablePaths(repo), []);
  assert.deepEqual(resolveWorktreeGitWritablePaths(base), []);
  assert.deepEqual(resolveWorktreeGitWritablePaths(join(base, 'missing')), []);

  const gitCommon = realpathSync(join(repo, '.git'));

  const assertNoForbiddenGitPaths = (paths: string[]) => {
    assert.ok(!paths.includes(gitCommon));
    assert.ok(!paths.includes(join(gitCommon, 'packed-refs')));
    assert.ok(!paths.includes(join(gitCommon, 'packed-refs.new')));
    assert.ok(!paths.includes(join(gitCommon, 'hooks')));
    assert.ok(!paths.includes(join(gitCommon, 'config')));
    assert.ok(!paths.includes(join(gitCommon, 'refs', 'heads')));
    assert.ok(!paths.includes(join(gitCommon, 'refs', 'heads', 'main')));
  };

  // 1. Standard x-swarm scoped branch worktree
  const wtScoped = join(repo, '.x-swarm', 'wt', 's1', 'worker-a');
  mkdirSync(join(repo, '.x-swarm', 'wt', 's1'), { recursive: true });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/worker-a', wtScoped, 'HEAD']);
  const scopedGitDir = realpathSync(join(gitCommon, 'worktrees', 'worker-a'));
  const scopedPaths = resolveWorktreeGitWritablePaths(wtScoped);
  assert.deepEqual(scopedPaths, [
    scopedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'packed-refs.lock'),
    join(gitCommon, 'refs', 'heads', 'x-swarm', 's1'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1'),
  ]);
  assertNoForbiddenGitPaths(scopedPaths);

  // Symlink pointing to worktree resolves to exact same canonical paths
  const symlinkWt = join(base, 'wt-link');
  symlinkSync(wtScoped, symlinkWt);
  assert.deepEqual(resolveWorktreeGitWritablePaths(symlinkWt), resolveWorktreeGitWritablePaths(wtScoped));

  // If logs subdir does not exist yet, falls back to exact log file + .lock
  rmSync(join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1'), { recursive: true, force: true });
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtScoped), [
    scopedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'packed-refs.lock'),
    join(gitCommon, 'refs', 'heads', 'x-swarm', 's1'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1', 'worker-a'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1', 'worker-a.lock'),
  ]);

  // 2. Flat top-level branch MUST NOT grant refs/heads (protects refs/heads/main)
  const wtFlat = join(base, 'wt-flat');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'flat-feature', wtFlat, 'HEAD']);
  const flatGitDir = realpathSync(join(gitCommon, 'worktrees', 'wt-flat'));
  const flatPaths = resolveWorktreeGitWritablePaths(wtFlat);
  assert.ok(!flatPaths.includes(join(gitCommon, 'logs', 'refs', 'heads')));
  assertNoForbiddenGitPaths(flatPaths);
  assert.deepEqual(flatPaths, [
    flatGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'packed-refs.lock'),
    join(gitCommon, 'refs', 'heads', 'flat-feature'),
    join(gitCommon, 'refs', 'heads', 'flat-feature.lock'),
    join(gitCommon, 'logs', 'refs', 'heads', 'flat-feature'),
    join(gitCommon, 'logs', 'refs', 'heads', 'flat-feature.lock'),
  ]);

  // 3. Detached HEAD grants only gitDir + objects + packed-refs.lock
  const wtDetached = join(base, 'wt-detached');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', wtDetached, 'HEAD']);
  const detachedGitDir = realpathSync(join(gitCommon, 'worktrees', 'wt-detached'));
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtDetached), [
    detachedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'packed-refs.lock'),
  ]);

  // 4. Tampered HEAD pointing outside refs/ is ignored
  writeFileSync(join(detachedGitDir, 'HEAD'), 'ref: hooks/pre-commit\n');
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtDetached), [
    detachedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'packed-refs.lock'),
  ]);

  // 5. buildCodexArgs embeds git writable paths for write mode (both v2 & legacy, fresh & resume) and omits them for verify/readonly
  const mcp = {
    runtimeDir: join(repo, '.x-swarm/runtime/worker-a'),
    serverScriptPath: join(repo, 'src/mcp/server.ts'),
    dbPath: join(repo, '.x-swarm/board.db'),
    repoRoot: repo,
    memberId: 'worker-a',
    swarmId: 's1',
  };
  const expectedPaths = resolveWorktreeGitWritablePaths(wtScoped);
  const expectedFsArg = `permissions.xswarm.filesystem={ ${expectedPaths.map(p => `${JSON.stringify(p)}="write"`).join(', ')} }`;
  for (const resumeSessionId of [null, 'thread-1']) {
    const v2Write = buildCodexArgs({ prompt: 'go', mode: 'write', targetDir: wtScoped, mcp, resumeSessionId, sandboxCompat: 'v2' });
    assert.ok(v2Write.args.includes(expectedFsArg));
    assert.ok(v2Write.args.includes('--enable') && v2Write.args.includes('network_proxy'));
    assert.ok(!v2Write.args.includes('-s'));

    const v2Verify = buildCodexArgs({ prompt: 'check', mode: 'verify', targetDir: wtScoped, mcp, resumeSessionId, sandboxCompat: 'v2' });
    assert.ok(!v2Verify.args.some(a => a.startsWith('permissions.xswarm.filesystem=')));
    assert.ok(v2Verify.args.includes('permissions.xswarm.extends=":read-only"'));
    assert.ok(v2Verify.args.includes('permissions.xswarm.network.allow_local_binding=true'));

    const v2Readonly = buildCodexArgs({ prompt: 'audit', mode: 'readonly', targetDir: wtScoped, mcp, resumeSessionId, sandboxCompat: 'v2' });
    assert.ok(v2Readonly.args.includes('default_permissions=":read-only"'));
    assert.ok(!v2Readonly.args.includes('network_proxy'));
    assert.ok(!v2Readonly.args.some(a => a.startsWith('permissions.xswarm.filesystem=')));

    const legacyWrite = buildCodexArgs({ prompt: 'go', mode: 'write', targetDir: wtScoped, mcp, resumeSessionId, sandboxCompat: 'legacy' });
    assert.ok(legacyWrite.args.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify(expectedPaths)}`));
    assert.ok(!legacyWrite.args.includes('network_proxy'));
  }

  // Env var XSWARM_CODEX_SANDBOX_COMPAT=legacy switches default compat mode
  const prevEnv = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  process.env.XSWARM_CODEX_SANDBOX_COMPAT = 'legacy';
  try {
    const envLegacy = getDriver('codex').buildArgs({ prompt: 'go', mode: 'write', targetDir: wtScoped, mcp });
    assert.ok(envLegacy.args.includes('-s') && envLegacy.args.includes('workspace-write'));
    assert.ok(envLegacy.args.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify(expectedPaths)}`));
  } finally {
    if (prevEnv === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = prevEnv;
  }
});

test('spawnCli and runAgent populate DriverTiming on success, silent output, non-zero exit, parse error, and spawn failure', async () => {
  const cwd = process.cwd();

  // 1. Success with multi-byte UTF-8 stdout + stderr
  const okRes = await spawnCli(process.execPath, ['-e', 'process.stdout.write("你好\\n"); process.stderr.write("err!");'], cwd, 4321);
  assert.ok(okRes.timing);
  assert.equal(okRes.timing.timeout_ms, 4321);
  assert.equal(okRes.timing.driver_ms, okRes.durationMs);
  assert.equal(okRes.timing.stdout_bytes, Buffer.byteLength('你好\n', 'utf8'));
  assert.equal(okRes.timing.stderr_bytes, 4);
  assert.ok(okRes.timing.first_output_ms !== null && okRes.timing.first_output_ms >= 0);
  assert.ok(okRes.timing.last_output_ms_ago !== null && okRes.timing.last_output_ms_ago >= 0);

  // 2. Success with zero stdout -> first_output_ms & last_output_ms_ago are null
  const silentRes = await spawnCli(process.execPath, ['-e', ''], cwd, 2000);
  assert.ok(silentRes.timing);
  assert.equal(silentRes.timing.first_output_ms, null);
  assert.equal(silentRes.timing.last_output_ms_ago, null);
  assert.equal(silentRes.timing.stdout_bytes, 0);
  assert.equal(silentRes.timing.stderr_bytes, 0);

  // 3. Non-zero exit attaches timing to DriverError
  await assert.rejects(
    spawnCli(process.execPath, ['-e', 'console.log("hi"); console.error("bad"); process.exit(3);'], cwd, 3000),
    err => {
      assert.ok(err instanceof DriverError);
      assert.ok(err.timing);
      assert.equal(err.timing.timeout_ms, 3000);
      assert.equal(err.timing.stdout_bytes, 3);
      assert.equal(err.timing.stderr_bytes, 4);
      assert.ok(err.timing.first_output_ms !== null);
      return true;
    },
  );

  // 4. Spawn failure (ENOENT) attaches timing to DriverError
  await assert.rejects(
    spawnCli('/nonexistent-xswarm-binary-probe', [], cwd, 2500),
    err => {
      assert.ok(err instanceof DriverError);
      assert.ok(err.timing);
      assert.equal(err.timing.timeout_ms, 2500);
      assert.equal(err.timing.first_output_ms, null);
      assert.equal(err.timing.last_output_ms_ago, null);
      assert.equal(err.timing.stdout_bytes, 0);
      assert.equal(err.timing.stderr_bytes, 0);
      return true;
    },
  );

  // 5. runAgent forwards timing on both success and parse error
  const fakeDriver = {
    ...getDriver('claude'),
    name: process.execPath as DriverName,
    buildArgs: () => ({ spawnCwd: cwd, args: ['-e', `console.log(JSON.stringify({subtype:'success',session_id:'s1',result:'ok'}))`] }),
  };
  const mcp = { serverScriptPath: '', dbPath: '', repoRoot: cwd, runtimeDir: cwd, memberId: 'a', swarmId: 's' };
  const agentRes = await runAgent(fakeDriver, { prompt: 'hi', targetDir: cwd, mode: 'readonly', timeoutMs: 5000, mcp }, parseClaude);
  assert.ok(agentRes.timing);
  assert.equal(agentRes.timing.timeout_ms, 5000);
  assert.ok(agentRes.timing.stdout_bytes > 0);

  await assert.rejects(
    runAgent(fakeDriver, { prompt: 'hi', targetDir: cwd, mode: 'readonly', resumeSessionId: 'other', timeoutMs: 5000, mcp }, parseClaude),
    err => {
      assert.ok(err instanceof DriverError);
      assert.ok(err.timing);
      assert.equal(err.timing.timeout_ms, 5000);
      assert.ok(err.timing.stdout_bytes > 0);
      return true;
    },
  );
});

function hasCodexSandboxSupport(): boolean {
  if (process.platform !== 'darwin') return false;
  const res = spawnSync('codex', ['sandbox', '--help'], { encoding: 'utf8', timeout: 5000 });
  if (res.status !== 0 || !(res.stdout || '').includes('--permission-profile')) return false;
  // Probe whether macOS Seatbelt itself can start (an outer sandbox blocks nested sandbox_init).
  const probe = spawnSync('codex', ['sandbox', '--', '/usr/bin/true'], { encoding: 'utf8', timeout: 5000 });
  return probe.status === 0;
}

function extractCodexSandboxFlags(builtArgs: string[]): string[] {
  const flags: string[] = [];
  for (let i = 0; i < builtArgs.length; i++) {
    const a = builtArgs[i];
    if (a === '--') break;
    if (a === '--enable' && i + 1 < builtArgs.length) {
      flags.push(a, builtArgs[++i]);
    } else if (a === '-c' && i + 1 < builtArgs.length) {
      const val = builtArgs[++i];
      if (
        val.startsWith('default_permissions=') ||
        val.startsWith('permissions.') ||
        val.startsWith('shell_environment_policy.')
      ) {
        flags.push('-c', val);
      }
    }
  }
  return flags;
}

test('macOS Seatbelt integration: Codex v2 write & verify profiles allow worktree git commits + loopback while blocking escapes and outbound', {
  skip: !hasCodexSandboxSupport() ? 'Requires macOS with codex sandbox --permission-profile support' : false,
  timeout: 30_000,
}, t => {
  // Place test repo under homedir (NOT /tmp or $TMPDIR, which Seatbelt grants write access to!)
  const base = realpathSync(mkdtempSync(join(homedir(), '.xswarm-seatbelt-test-')));
  const verifyTmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'xswarm-seatbelt-verify-')));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(verifyTmpDir, { recursive: true, force: true });
  });

  const codexHome = join(base, 'codex_home');
  mkdirSync(codexHome, { recursive: true });
  const env = { ...process.env, CODEX_HOME: codexHome };

  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'base.txt'), 'init\n');
  execFileSync('git', ['-C', repo, 'add', 'base.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  execFileSync('git', ['-C', repo, 'branch', 'other-packed']);
  execFileSync('git', ['-C', repo, 'pack-refs', '--all']);
  const mainBefore = execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
  const otherPackedBefore = execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/other-packed'], { encoding: 'utf8' }).trim();

  mkdirSync(join(repo, '.x-swarm', 'wt', 's1'), { recursive: true });
  const wtA = join(repo, '.x-swarm', 'wt', 's1', 'worker-a');
  const wtB = join(repo, '.x-swarm', 'wt', 's1', 'worker-b');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/worker-a', wtA, 'HEAD']);
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/worker-b', wtB, 'HEAD']);

  const mcp = {
    runtimeDir: join(repo, '.x-swarm/runtime/worker-a'),
    serverScriptPath: join(repo, 'src/mcp/server.ts'),
    dbPath: join(repo, '.x-swarm/board.db'),
    repoRoot: repo,
    memberId: 'worker-a',
    swarmId: 's1',
  };

  // 1. Codex v2 write profile: git add + git commit (zero packed-refs.lock warning) + 127.0.0.1 listen/fetch succeed; escapes & outbound blocked
  const writeBuilt = buildCodexArgs({ prompt: 'go', mode: 'write', targetDir: wtA, mcp, sandboxCompat: 'v2' });
  const writeFlags = extractCodexSandboxFlags(writeBuilt.args);
  const writeProbe = `
const fs = require('fs');
const http = require('http');
const net = require('net');
const { execFileSync, spawnSync } = require('child_process');
const repo = process.env.TEST_REPO;
const wtA = process.env.TEST_WTA;
const wtB = process.env.TEST_WTB;
const out = {};

fs.writeFileSync(wtA + '/work.txt', 'committed\\n');
const add = spawnSync('git', ['add', 'work.txt'], { cwd: wtA, encoding: 'utf8' });
const commit = spawnSync('git', ['commit', '-q', '-m', 'worker commit'], { cwd: wtA, encoding: 'utf8' });
out.addStatus = add.status;
out.commitStatus = commit.status;
out.commitStderr = commit.stderr;
out.lockAfterCommit = fs.existsSync(repo + '/.git/packed-refs.lock');
out.status = execFileSync('git', ['status', '--porcelain'], { cwd: wtA, encoding: 'utf8' }).trim();

const blocked = {};
for (const [k, p] of [
  ['main_tree', repo + '/escape.txt'],
  ['sibling_wt', wtB + '/escape.txt'],
  ['git_hooks', repo + '/.git/hooks/evil'],
  ['git_config', repo + '/.git/config'],
  ['packed_refs', repo + '/.git/packed-refs'],
  ['main_ref', repo + '/.git/refs/heads/main.probe'],
  ['sibling_gitdir', repo + '/.git/worktrees/worker-b/probe'],
]) {
  try { fs.writeFileSync(p, 'x'); blocked[k] = false; } catch (e) { blocked[k] = e.code || true; }
}
try {
  fs.writeFileSync(repo + '/.git/packed-refs.lock', 'evil');
  fs.renameSync(repo + '/.git/packed-refs.lock', repo + '/.git/packed-refs');
  blocked.rename_packed_refs = false;
} catch (e) {
  blocked.rename_packed_refs = e.code || true;
} finally {
  try { fs.unlinkSync(repo + '/.git/packed-refs.lock'); } catch {}
}
blocked.git_pack_refs = spawnSync('git', ['pack-refs', '--all'], { cwd: wtA, encoding: 'utf8' }).status;
blocked.git_branch_delete = spawnSync('git', ['branch', '-D', 'other-packed'], { cwd: wtA, encoding: 'utf8' }).status;
blocked.git_update_main = spawnSync('git', ['update-ref', 'refs/heads/main', 'HEAD'], { cwd: wtA, encoding: 'utf8' }).status;
out.blocked = blocked;

const srv = http.createServer((_, res) => res.end('PONG'));
srv.listen(0, '127.0.0.1', async () => {
  try {
    const r = await fetch('http://127.0.0.1:' + srv.address().port + '/');
    out.loopback = r.status + ':' + await r.text();
  } catch (e) { out.loopback = 'ERR:' + e.message; }
  srv.close(() => {
    const sock = net.createConnection({ host: '1.1.1.1', port: 80, timeout: 1500 });
    let done = false;
    const fin = v => { if (done) return; done = true; out.outbound = v; sock.destroy(); console.log(JSON.stringify(out)); };
    sock.on('connect', () => fin('OK'));
    sock.on('error', e => fin('ERR:' + e.code));
    sock.on('timeout', () => fin('TIMEOUT'));
  });
});
`;
  const writeRun = spawnSync('codex', ['sandbox', '-C', wtA, '-P', 'xswarm', ...writeFlags, '--', process.execPath, '-e', writeProbe], {
    cwd: wtA,
    env: buildCodexWriteGitEnv({ ...env, TEST_REPO: repo, TEST_WTA: wtA, TEST_WTB: wtB }),
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(writeRun.status, 0, `write sandbox failed: ${writeRun.stderr}`);
  const writeResult = JSON.parse(writeRun.stdout.trim().split('\n').pop()!);
  assert.equal(writeResult.addStatus, 0);
  assert.equal(writeResult.commitStatus, 0);
  assert.equal(writeResult.commitStderr, '');
  assert.equal(writeResult.lockAfterCommit, false);
  assert.equal(writeResult.status, '');
  assert.equal(writeResult.blocked.main_tree, 'EPERM');
  assert.equal(writeResult.blocked.sibling_wt, 'EPERM');
  assert.equal(writeResult.blocked.git_hooks, 'EPERM');
  assert.equal(writeResult.blocked.git_config, 'EPERM');
  assert.equal(writeResult.blocked.packed_refs, 'EPERM');
  assert.equal(writeResult.blocked.main_ref, 'EPERM');
  assert.equal(writeResult.blocked.sibling_gitdir, 'EPERM');
  assert.equal(writeResult.blocked.rename_packed_refs, 'EPERM');
  assert.notEqual(writeResult.blocked.git_pack_refs, 0);
  assert.notEqual(writeResult.blocked.git_branch_delete, 0);
  assert.notEqual(writeResult.blocked.git_update_main, 0);
  assert.equal(writeResult.loopback, '200:PONG');
  assert.equal(writeResult.outbound, 'ERR:EPERM');
  assert.equal(execFileSync('git', ['-C', repo, 'log', '--format=%s', '-1', 'x-swarm/s1/worker-a'], { encoding: 'utf8' }).trim(), 'worker commit');
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), mainBefore);
  assert.equal(execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/other-packed'], { encoding: 'utf8' }).trim(), otherPackedBefore);
  assert.ok(!existsSync(join(repo, '.git', 'packed-refs.lock')));
  assert.ok(!existsSync(join(repo, 'escape.txt')));

  // 2. Codex v2 verify profile: dedicated verifyTmpDir is writable via os.tmpdir(); wtA, system tmpdir outside verifyTmpDir, and direct outbound blocked
  const sysTmpDir = realpathSync(tmpdir());
  const verifyBuilt = buildCodexArgs({ prompt: 'verify', mode: 'verify', targetDir: wtA, mcp, sandboxCompat: 'v2', verifyTmpDir });
  const verifyFlags = extractCodexSandboxFlags(verifyBuilt.args);
  const verifyProbe = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const wtA = process.env.TEST_WTA;
const sysTmp = process.env.TEST_SYSTMP;
const out = {};
try {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 't-'));
  fs.writeFileSync(path.join(d, 'ok.txt'), 'ok');
  out.verify_tmp_write = { ok: true, dir: d };
} catch (e) {
  out.verify_tmp_write = { ok: false, code: e.code };
}
try { fs.writeFileSync(wtA + '/dirty.txt', 'x'); out.wt_write_code = 'OK'; } catch (e) { out.wt_write_code = e.code; }
try { fs.writeFileSync(path.join(sysTmp, 'xswarm-outside-' + process.pid), 'x'); out.sys_tmp_write_code = 'OK'; } catch (e) { out.sys_tmp_write_code = e.code; }
const srv = http.createServer((_, res) => res.end('VERIFY_PONG'));
srv.listen(0, '127.0.0.1', async () => {
  try {
    const r = await fetch('http://127.0.0.1:' + srv.address().port + '/');
    out.loopback = r.status + ':' + await r.text();
  } catch (e) { out.loopback = 'ERR:' + e.message; }
  srv.close(() => {
    const sock = net.createConnection({ host: '1.1.1.1', port: 80, timeout: 1500 });
    let done = false;
    const fin = v => { if (done) return; done = true; out.outbound = v; sock.destroy(); console.log(JSON.stringify(out)); };
    sock.on('connect', () => fin('OK'));
    sock.on('error', e => fin('ERR:' + e.code));
    sock.on('timeout', () => fin('TIMEOUT'));
  });
});
`;
  const verifyRun = spawnSync('codex', ['sandbox', '-C', wtA, '-P', 'xswarm', ...verifyFlags, '--', process.execPath, '-e', verifyProbe], {
    cwd: wtA,
    env: { ...env, TMPDIR: verifyTmpDir, TEMP: verifyTmpDir, TMP: verifyTmpDir, TEST_WTA: wtA, TEST_SYSTMP: sysTmpDir },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(verifyRun.status, 0, `verify sandbox failed: ${verifyRun.stderr}`);
  const verifyResult = JSON.parse(verifyRun.stdout.trim().split('\n').pop()!);
  assert.equal(verifyResult.verify_tmp_write.ok, true);
  assert.ok(verifyResult.verify_tmp_write.dir.startsWith(verifyTmpDir + '/t-'));
  assert.equal(verifyResult.wt_write_code, 'EPERM');
  assert.equal(verifyResult.sys_tmp_write_code, 'EPERM');
  assert.equal(verifyResult.loopback, '200:VERIFY_PONG');
  assert.equal(verifyResult.outbound, 'ERR:EPERM');
});

function writeFakeExe(dir: string, name: string, source: string): string {
  const full = join(dir, name);
  writeFileSync(full, source, { mode: 0o755 });
  chmodSync(full, 0o755);
  return full;
}

test('Codex version-agnostic capability probe handles all feature states and fails closed safely', async t => {
  assert.equal(resolveWorktreeGitWritablePaths, resolveWorktreeGitWritablePathsShared);

  // Pure parser tests
  const parsed = parseCodexFeaturesOutput([
    'agent_message_board                      under development  false',
    'network_proxy                            experimental       true',
    'collaboration_modes                      removed            true',
    'apply_patch_freeform                     removed            false',
    '  ',
    'unmatched header line',
  ].join('\n'));
  assert.deepEqual(parsed.get('agent_message_board'), { name: 'agent_message_board', stage: 'under development', effective: false });
  assert.deepEqual(parsed.get('network_proxy'), { name: 'network_proxy', stage: 'experimental', effective: true });
  assert.deepEqual(parsed.get('collaboration_modes'), { name: 'collaboration_modes', stage: 'removed', effective: true });
  assert.deepEqual(parsed.get('apply_patch_freeform'), { name: 'apply_patch_freeform', stage: 'removed', effective: false });
  assert.equal(parsed.size, 4);

  // Pure error classifier tests
  assert.equal(isCodexV2RejectionError('Error: Unknown feature flag: network_proxy'), true);
  assert.equal(isCodexV2RejectionError('Error: unknown configuration field `permissions.*.foo` for -c/--config.'), true);
  assert.equal(isCodexV2RejectionError('Error: unknown configuration field `default_permissions` for -c/--config.'), true);
  assert.equal(isCodexV2RejectionError('Error: default_permissions requires a `[permissions]` table'), true);
  assert.equal(isCodexV2RejectionError('Error: permissions profile `xswarm` cannot extend unsupported built-in profile `:workspace`'), true);
  assert.equal(isCodexV2RejectionError('Error loading config.toml: unknown variant `limited`, expected `full`\nin `permissions`'), true);
  assert.equal(isCodexV2RejectionError("error: unexpected argument '--enable' found"), true);
  assert.equal(isCodexV2RejectionError('Error: file permissions invalid for /etc/shadow'), false);
  assert.equal(isCodexV2RejectionError('Error: insufficient permissions: unknown user'), false);
  assert.equal(isCodexV2RejectionError('Error: 401 Unauthorized invalid API key'), false);
  assert.equal(isCodexV2RejectionError('Error: connection reset by peer'), false);

  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-codex-probe-tests-'));
  t.after(() => {
    clearCodexCapabilityCache();
    rmSync(dir, { recursive: true, force: true });
  });
  clearCodexCapabilityCache();

  // 1. v2 + network_proxy experimental true -> { compat: 'v2', enableNetworkProxyFlag: true }
  const b1 = writeFakeExe(dir, 'codex-exp-true', `#!/bin/sh
echo "network_proxy                            experimental       true"
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b1, bypassCache: true }), {
    compat: 'v2',
    enableNetworkProxyFlag: true,
  });

  // 2. v2 + network_proxy removed true -> graduated permanent-on, omit --enable flag
  const b2 = writeFakeExe(dir, 'codex-removed-true', `#!/bin/sh
echo "network_proxy                            removed            true"
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b2, bypassCache: true }), {
    compat: 'v2',
    enableNetworkProxyFlag: false,
  });

  // 3. v2 + network_proxy removed false -> FAIL CLOSED to legacy (never leak outbound!)
  const b3 = writeFakeExe(dir, 'codex-removed-false', `#!/bin/sh
echo "network_proxy                            removed            false"
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b3, bypassCache: true }), {
    compat: 'legacy',
    enableNetworkProxyFlag: false,
  });

  // 4. Step 1 rejects Unknown feature flag: network_proxy -> Step 2 succeeds with network_proxy stable true
  const b4 = writeFakeExe(dir, 'codex-step2-true', `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--enable')) {
  console.error('Error: Unknown feature flag: network_proxy');
  process.exit(1);
}
console.log('network_proxy                            stable             true');
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b4, bypassCache: true }), {
    compat: 'v2',
    enableNetworkProxyFlag: false,
  });

  // 5a. Step 1 rejects Unknown feature flag -> Step 2 reports network_proxy false -> FAIL CLOSED
  const b5a = writeFakeExe(dir, 'codex-step2-false', `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--enable')) {
  console.error('Error: Unknown feature flag: network_proxy');
  process.exit(1);
}
console.log('network_proxy                            stable             false');
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b5a, bypassCache: true }), {
    compat: 'legacy',
    enableNetworkProxyFlag: false,
  });

  // 5b. Step 1 rejects Unknown feature flag -> Step 2 omits network_proxy completely -> FAIL CLOSED
  const b5b = writeFakeExe(dir, 'codex-step2-absent', `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--enable')) {
  console.error('Error: Unknown feature flag: network_proxy');
  process.exit(1);
}
console.log('shell_tool                               stable             true');
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b5b, bypassCache: true }), {
    compat: 'legacy',
    enableNetworkProxyFlag: false,
  });

  // 6. Old codex fails codex features on unknown default_permissions field -> FAIL CLOSED
  const b6 = writeFakeExe(dir, 'codex-old', `#!/bin/sh
echo 'Error: unknown configuration field \`default_permissions\` for -c/--config.' >&2
exit 1
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b6, bypassCache: true }), {
    compat: 'legacy',
    enableNetworkProxyFlag: false,
  });

  // 7. Caching avoids re-running binary for identical stat signature
  const countFile = join(dir, 'probe-count.txt');
  const b7 = writeFakeExe(dir, 'codex-cached', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(countFile)}, '1\\n');
console.log('network_proxy                            experimental       true');
`);
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b7 }), { compat: 'v2', enableNetworkProxyFlag: true });
  assert.deepEqual(await detectCodexSandboxCapability({ bin: b7 }), { compat: 'v2', enableNetworkProxyFlag: true });
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);

  // 8. buildCodexArgs respects enableNetworkProxy: false without dropping v2 permissions
  const mcp = {
    runtimeDir: join(dir, 'rt'),
    serverScriptPath: join(dir, 'server.ts'),
    dbPath: join(dir, 'board.db'),
    repoRoot: dir,
    memberId: 'w1',
    swarmId: 's1',
  };
  const noFlag = buildCodexArgs({ prompt: 'hi', mode: 'verify', targetDir: dir, mcp, sandboxCompat: 'v2', enableNetworkProxy: false });
  assert.ok(!noFlag.args.includes('--enable'));
  assert.ok(!noFlag.args.includes('network_proxy'));
  assert.ok(noFlag.args.includes('default_permissions="xswarm"'));
  assert.ok(noFlag.args.includes('permissions.xswarm.network.allow_local_binding=true'));
});

test('Codex Layer 2 reactive fallback retries ONCE in legacy, caches downgrade, and respects env overrides', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-codex-fallback-'));
  const prevPath = process.env.PATH ?? '';
  const prevCompat = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevCompat === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = prevCompat;
    clearCodexCapabilityCache();
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  clearCodexCapabilityCache();

  const logFile = join(dir, 'calls.jsonl');
  // Fake codex: passes `features list` as v2, but rejects v2 `exec`/`exec resume` with config error and accepts legacy!
  writeFakeExe(dir, 'codex', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'features') {
  console.log('network_proxy                            experimental       true');
  process.exit(0);
}
if (argv.includes('--enable') || argv.some(a => a.startsWith('default_permissions='))) {
  console.error('Error: unknown configuration field \`default_permissions\` for -c/--config.');
  process.exit(1);
}
const isResume = argv[1] === 'resume';
const tid = isResume ? argv[argv.indexOf('--') + 1] : 'cx-fb-1';
console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'LEGACY_OK' } }));
`);
  process.env.PATH = `${dir}${delimiter}${prevPath}`;

  const mcp = {
    runtimeDir: join(dir, 'rt'),
    serverScriptPath: join(dir, 'server.ts'),
    dbPath: join(dir, 'board.db'),
    repoRoot: dir,
    memberId: 'w1',
    swarmId: 's1',
  };
  const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);

  // Call 1 (auto): probe -> v2 exec fails -> automatic single legacy retry succeeds & caches legacy
  const res1 = await codexDriver.run({ prompt: 'hello', mode: 'write', targetDir: dir, mcp, timeoutMs: 10_000 });
  assert.equal(res1.text, 'LEGACY_OK');
  assert.equal(res1.sessionId, 'cx-fb-1');
  const calls1 = readCalls();
  assert.equal(calls1.length, 3, `expected probe + v2 fail + legacy retry, got ${calls1.length}`);
  assert.equal(calls1[0][0], 'features');
  assert.ok(calls1[1].includes('--enable'));
  assert.ok(calls1[2].includes('-s') && calls1[2].includes('workspace-write'));

  // Call 2 (auto, resume): cache hit -> skips probe and v2, goes straight to legacy exec resume!
  const res2 = await codexDriver.run({
    prompt: 'continue', mode: 'write', targetDir: dir, mcp, resumeSessionId: 'cx-fb-1', timeoutMs: 10_000,
  });
  assert.equal(res2.text, 'LEGACY_OK');
  const calls2 = readCalls();
  assert.equal(calls2.length, 4, 'second call must use cached legacy with zero probe or retry');
  assert.equal(calls2[3][0], 'exec');
  assert.equal(calls2[3][1], 'resume');
  assert.ok(calls2[3].includes('sandbox_mode="workspace-write"'));

  // XSWARM_CODEX_SANDBOX_COMPAT=v2 disables reactive fallback and propagates DriverError
  clearCodexCapabilityCache();
  process.env.XSWARM_CODEX_SANDBOX_COMPAT = 'v2';
  await assert.rejects(
    codexDriver.run({ prompt: 'forced v2', mode: 'write', targetDir: dir, mcp, timeoutMs: 10_000 }),
    err => err instanceof DriverError && err.exitCode === 1 && /default_permissions/.test(err.stderr),
  );
  assert.equal(readCalls().length, 5, 'forced v2 must neither probe nor retry legacy');

  // XSWARM_CODEX_SANDBOX_COMPAT=legacy skips probe completely and runs legacy directly
  clearCodexCapabilityCache();
  process.env.XSWARM_CODEX_SANDBOX_COMPAT = 'legacy';
  const res3 = await codexDriver.run({ prompt: 'forced legacy', mode: 'verify', targetDir: dir, mcp, timeoutMs: 10_000 });
  assert.equal(res3.text, 'LEGACY_OK');
  const calls3 = readCalls();
  assert.equal(calls3.length, 6, 'forced legacy must skip probe completely');
  assert.ok(calls3[5].includes('-s') && calls3[5].includes('read-only'));
});

test('real installed codex binary passes version-agnostic capability probe', {
  skip: spawnSync('codex', ['features', '--help'], { encoding: 'utf8', timeout: 5000 }).status !== 0
    ? 'Requires codex binary with features subcommand on PATH'
    : false,
  timeout: 15_000,
}, async t => {
  t.after(() => clearCodexCapabilityCache());
  clearCodexCapabilityCache();
  const cap = await detectCodexSandboxCapability({ bypassCache: true });
  assert.equal(cap.compat, 'v2');
  assert.equal(cap.enableNetworkProxyFlag, true);
});

test('Claude Code sandbox --settings merging, //abs paths, and Layer 2 reactive fallback', async t => {
  assert.equal(toClaudeSandboxPath('/Users/a/b'), '//Users/a/b');
  assert.equal(toClaudeSandboxPath('//Users/a/b'), '//Users/a/b');
  assert.equal(toClaudeSandboxPath('C:\\repo\\.git'), 'C:\\repo\\.git');
  assert.equal(isClaudeSettingsRejectionError("error: unknown option '--settings'"), true);
  assert.equal(isClaudeSettingsRejectionError('Error: sandbox required: settings passed with --settings failed validation'), true);
  assert.equal(isClaudeSettingsRejectionError('Not logged in'), false);

  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-claude-compat-'));
  const prevPath = process.env.PATH ?? '';
  t.after(() => {
    process.env.PATH = prevPath;
    clearClaudeFallbackCache();
    rmSync(dir, { recursive: true, force: true });
  });
  clearClaudeFallbackCache();

  // Set up real git repo + linked worktree to verify write/verify/readonly --settings
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'a.txt'), 'hi\n');
  execFileSync('git', ['-C', repo, 'add', 'a.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  const wt = join(repo, '.x-swarm', 'wt', 's1', 'w1');
  mkdirSync(join(repo, '.x-swarm', 'wt', 's1'), { recursive: true });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/w1', wt, 'HEAD']);

  const mcp = {
    runtimeDir: join(repo, '.x-swarm/runtime/w1'),
    serverScriptPath: join(repo, 'server.ts'),
    dbPath: join(repo, '.x-swarm/board.db'),
    repoRoot: repo,
    memberId: 'w1',
    swarmId: 's1',
  };

  // Non-worktree write: allowLocalBinding only, NO enabled, NO filesystem
  const writeNonWt = buildClaudeArgs({ prompt: 'p', mode: 'write', targetDir: repo, mcp });
  const writeNonWtSettings = JSON.parse(writeNonWt.args[writeNonWt.args.indexOf('--settings') + 1]);
  assert.deepEqual(writeNonWtSettings, { sandbox: { network: { allowLocalBinding: true } } });
  assert.equal('enabled' in writeNonWtSettings.sandbox, false);

  // Linked worktree write: allowLocalBinding + //abs allowWrite, NO enabled
  const writeWt = buildClaudeArgs({ prompt: 'p', mode: 'write', targetDir: wt, mcp });
  const writeWtSettings = JSON.parse(writeWt.args[writeWt.args.indexOf('--settings') + 1]);
  const expectedGitPaths = resolveWorktreeGitWritablePaths(wt).map(toClaudeSandboxPath);
  assert.ok(expectedGitPaths.length >= 3 && expectedGitPaths.every(p => p.startsWith('//')));
  assert.deepEqual(writeWtSettings, {
    sandbox: {
      network: { allowLocalBinding: true },
      filesystem: { allowWrite: expectedGitPaths },
    },
  });
  assert.equal('enabled' in writeWtSettings.sandbox, false);

  // Verify in worktree: allowLocalBinding only, NO filesystem, NO enabled
  const verifyWt = buildClaudeArgs({ prompt: 'p', mode: 'verify', targetDir: wt, mcp });
  const verifySettings = JSON.parse(verifyWt.args[verifyWt.args.indexOf('--settings') + 1]);
  assert.deepEqual(verifySettings, { sandbox: { network: { allowLocalBinding: true } } });
  assert.equal('enabled' in verifySettings.sandbox, false);

  // Readonly: NO --settings
  const ro = buildClaudeArgs({ prompt: 'p', mode: 'readonly', targetDir: repo, mcp });
  assert.ok(!ro.args.includes('--settings'));

  // skipSandboxSettings: omits --settings in write & verify
  assert.ok(!buildClaudeArgs({ prompt: 'p', mode: 'write', targetDir: wt, mcp, skipSandboxSettings: true }).args.includes('--settings'));

  // Layer 2 reactive fallback when fake claude rejects --settings
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, 'claude-calls.jsonl');
  writeFakeExe(binDir, 'claude', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + '\\n');
if (argv.includes('--settings')) {
  console.error("error: unknown option '--settings'");
  process.exit(1);
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-fb-1', result: 'CLAUDE_FB_OK' }));
`);
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);

  const r1 = await claudeDriver.run({ prompt: 'go', mode: 'write', targetDir: wt, mcp, timeoutMs: 10_000 });
  assert.equal(r1.text, 'CLAUDE_FB_OK');
  assert.equal(r1.sessionId, 'cl-fb-1');
  const calls1 = readCalls();
  assert.equal(calls1.length, 2, 'should fail once with --settings then retry cleanly without it');
  assert.ok(calls1[0].includes('--settings'));
  assert.ok(!calls1[1].includes('--settings'));

  // Second run hits cache and skips --settings on the very first attempt
  const r2 = await claudeDriver.run({ prompt: 'go2', mode: 'verify', targetDir: wt, mcp, timeoutMs: 10_000 });
  assert.equal(r2.text, 'CLAUDE_FB_OK');
  const calls2 = readCalls();
  assert.equal(calls2.length, 3, 'cached skip must avoid failed --settings retry on subsequent run');
  assert.ok(!calls2[2].includes('--settings'));
});

test('AGY readonly denies edit_file(*) and Layer 2 reactive fallback drops unsupported --effort', async t => {
  assert.equal(isAgyEffortRejectionError('flags provided but not defined: -effort'), true);
  assert.equal(isAgyEffortRejectionError('flags provided but not defined: --effort'), true);
  assert.equal(isAgyEffortRejectionError('Error: --settings: unknown setting "sandbox"'), false);

  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-agy-compat-'));
  const prevPath = process.env.PATH ?? '';
  t.after(() => {
    process.env.PATH = prevPath;
    clearAgyFallbackCache();
    rmSync(dir, { recursive: true, force: true });
  });
  clearAgyFallbackCache();

  const mcp = {
    runtimeDir: join(dir, 'rt'),
    serverScriptPath: join(dir, 'server.ts'),
    dbPath: join(dir, 'board.db'),
    repoRoot: dir,
    memberId: 'a1',
    swarmId: 's1',
  };

  // Readonly deny list includes write_file(*), edit_file(*), command(*)
  const ro = buildAgyArgs({ prompt: 'audit', mode: 'readonly', targetDir: dir, mcp });
  const roSettings = JSON.parse(ro.args[ro.args.indexOf('--settings') + 1]);
  assert.deepEqual(roSettings, {
    permissions: {
      allow: ['mcp(x_swarm/*)'],
      deny: ['write_file(*)', 'edit_file(*)', 'command(*)'],
    },
  });

  // Layer 2 fallback on older agy binary rejecting --effort (exit 2, 0 stdout)
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, 'agy-calls.jsonl');
  writeFakeExe(binDir, 'agy', `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + '\\n');
if (argv.includes('--effort')) {
  console.error('flags provided but not defined: -effort');
  process.exit(2);
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'ag-fb-1', status: 'SUCCESS', response: 'AGY_FB_OK' } }));
`);
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;
  const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);

  const r1 = await agyDriver.run({ prompt: 'go', mode: 'verify', targetDir: dir, effort: 'high', mcp, timeoutMs: 10_000 });
  assert.equal(r1.text, 'AGY_FB_OK');
  assert.equal(r1.sessionId, 'ag-fb-1');
  const calls1 = readCalls();
  assert.equal(calls1.length, 2);
  assert.ok(calls1[0].includes('--effort'));
  assert.ok(!calls1[1].includes('--effort'));

  // Subsequent run hits cached skipEffort and omits --effort immediately
  const r2 = await agyDriver.run({ prompt: 'go2', mode: 'verify', targetDir: dir, effort: 'medium', mcp, timeoutMs: 10_000 });
  assert.equal(r2.text, 'AGY_FB_OK');
  const calls2 = readCalls();
  assert.equal(calls2.length, 3);
  assert.ok(!calls2[2].includes('--effort'));
});

test('buildCodexArgs verifyTmpDir grants canonical temp dir write access only and fails closed on overlap', t => {
  const base = realpathSync(mkdtempSync('/tmp/x-swarm-verify-args-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const targetDir = join(base, 'repo', '.x-swarm', 'wt', 's1', 'w1');
  mkdirSync(targetDir, { recursive: true });
  const realTmp = realpathSync(mkdtempSync(join(tmpdir(), 'xswarm-unit-vtmp-')));
  t.after(() => rmSync(realTmp, { recursive: true, force: true }));
  const linkTmp = join(base, 'vtmp-link');
  symlinkSync(realTmp, linkTmp);

  const mcp = {
    runtimeDir: join(base, 'rt'),
    serverScriptPath: join(base, 'server.ts'),
    dbPath: join(base, 'board.db'),
    repoRoot: join(base, 'repo'),
    memberId: 'v2',
    swarmId: 's1',
  };

  for (const resumeSessionId of [null, 'thread-verify']) {
    const built = buildCodexArgs({
      prompt: 'verify', mode: 'verify', targetDir, mcp, resumeSessionId, sandboxCompat: 'v2', verifyTmpDir: linkTmp,
    });
    assert.ok(built.args.includes('permissions.xswarm.extends=":read-only"'));
    assert.ok(built.args.includes(`permissions.xswarm.filesystem={ ${JSON.stringify(realTmp)}="write" }`));
    assert.ok(built.args.includes(`shell_environment_policy.set.TMPDIR=${JSON.stringify(realTmp)}`));
    assert.ok(built.args.includes(`shell_environment_policy.set.TEMP=${JSON.stringify(realTmp)}`));
    assert.ok(built.args.includes(`shell_environment_policy.set.TMP=${JSON.stringify(realTmp)}`));
    const fsArgs = built.args.filter(a => a.startsWith('permissions.xswarm.filesystem='));
    assert.equal(fsArgs.length, 1);
    assert.ok(!fsArgs[0].includes(targetDir) && !fsArgs[0].includes('.git'));
    const policyArgs = built.args.filter(a => a.startsWith('shell_environment_policy.'));
    assert.ok(policyArgs.every(a => !a.includes(targetDir) && !a.includes('.git')));
  }

  // Fail-closed guards: equal, symlink-equal, inside targetDir, wrapping targetDir, root '/'
  const insideDir = join(targetDir, 'nested-tmp');
  mkdirSync(insideDir, { recursive: true });
  const linkToTarget = join(base, 'target-link');
  symlinkSync(targetDir, linkToTarget);
  for (const badTmp of [targetDir, linkToTarget, insideDir, dirname(targetDir), join(base, 'repo'), '/']) {
    for (const sandboxCompat of ['v2', 'legacy'] as const) {
      assert.throws(
        () => buildCodexArgs({ prompt: 'verify', mode: 'verify', targetDir, mcp, sandboxCompat, verifyTmpDir: badTmp }),
        /verifyTmpDir/,
      );
    }
  }
});

test('codexDriver.run creates per-run verify TMPDIR outside targetDir and deletes it on success and failure', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-codex-verify-run-'));
  const targetDir = join(dir, 'repo', '.x-swarm', 'wt', 's1', 'w1');
  mkdirSync(targetDir, { recursive: true });
  const prevPath = process.env.PATH ?? '';
  const prevCompat = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevCompat === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = prevCompat;
    clearCodexCapabilityCache();
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  clearCodexCapabilityCache();

  const logFile = join(dir, 'runs.jsonl');
  writeFakeExe(dir, 'codex', `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
if (argv[0] === 'features') {
  console.log('network_proxy                            experimental       true');
  process.exit(0);
}
const tmp = process.env.TMPDIR;
const existsDuringRun = Boolean(tmp && existsSync(tmp));
if (existsDuringRun) writeFileSync(join(tmp, 'artifact.tmp'), 'created');
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  argv,
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  existsDuringRun,
}) + '\\n');
if (argv[argv.length - 1] === 'FAIL_RUN') {
  console.error('simulated verify failure');
  process.exit(1);
}
if (argv[argv.length - 1] === 'RETRY_LEGACY' && argv.some(a => a.startsWith('shell_environment_policy.'))) {
  console.error('Error: unknown configuration field \`shell_environment_policy.set.TMPDIR\` for -c/--config.');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-verify-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'VERIFY_OK' } }));
`);
  process.env.PATH = `${dir}${delimiter}${prevPath}`;

  const mcp = {
    runtimeDir: join(dir, 'rt'),
    serverScriptPath: join(dir, 'server.ts'),
    dbPath: join(dir, 'board.db'),
    repoRoot: join(dir, 'repo'),
    memberId: 'v2',
    swarmId: 's1',
  };

  // 1. Success path: creates xswarm-verify-* outside targetDir, passes in filesystem & env, cleans up after completion
  const okRes = await codexDriver.run({ prompt: 'PASS_RUN', mode: 'verify', targetDir, mcp, timeoutMs: 10_000 });
  assert.equal(okRes.text, 'VERIFY_OK');
  assert.equal(okRes.verifyTmpDirCleaned, true);

  // 2. Failure path: still cleans up created xswarm-verify-* directory in finally
  await assert.rejects(
    codexDriver.run({ prompt: 'FAIL_RUN', mode: 'verify', targetDir, mcp, timeoutMs: 10_000 }),
    err => err instanceof DriverError && err.exitCode === 1,
  );

  // 3. Reactive legacy retry path: preserves same verifyTmpDir across retry and cleans it up in finally
  const retryRes = await codexDriver.run({ prompt: 'RETRY_LEGACY', mode: 'verify', targetDir, mcp, timeoutMs: 10_000 });
  assert.equal(retryRes.text, 'VERIFY_OK');
  assert.equal(retryRes.verifyTmpDirCleaned, true);

  const runs = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as {
    argv: string[]; TMPDIR: string; TEMP: string; TMP: string; existsDuringRun: boolean;
  });
  assert.equal(runs.length, 4);
  assert.notEqual(runs[0].TMPDIR, runs[1].TMPDIR);
  assert.equal(runs[2].TMPDIR, runs[3].TMPDIR);
  assert.ok(runs[3].argv.includes('-s') && runs[3].argv.includes('read-only'));
  for (const run of runs) {
    assert.equal(run.existsDuringRun, true);
    assert.match(run.TMPDIR, /xswarm-verify-/);
    assert.equal(run.TEMP, run.TMPDIR);
    assert.equal(run.TMP, run.TMPDIR);
    assert.ok(!run.TMPDIR.startsWith(targetDir + '/'));
    if (!run.argv.includes('-s')) {
      assert.ok(run.argv.includes(`permissions.xswarm.filesystem={ ${JSON.stringify(run.TMPDIR)}="write" }`));
      assert.ok(run.argv.includes(`shell_environment_policy.set.TMPDIR=${JSON.stringify(run.TMPDIR)}`));
    }
    assert.equal(existsSync(run.TMPDIR), false, `verify temp dir ${run.TMPDIR} must be deleted after run`);
  }
});

test('codexDriver.run reports verifyTmpDirCleaned=false when verify TMPDIR cleanup fails', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-codex-verify-uncleaned-'));
  const targetDir = join(dir, 'repo');
  mkdirSync(targetDir, { recursive: true });
  const prevPath = process.env.PATH ?? '';
  const prevCompat = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  let trappedTmpDir: string | null = null;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevCompat === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = prevCompat;
    clearCodexCapabilityCache();
    if (trappedTmpDir && existsSync(trappedTmpDir)) {
      try { chmodSync(trappedTmpDir, 0o755); } catch { /* ignore */ }
      try { rmSync(trappedTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.XSWARM_CODEX_SANDBOX_COMPAT = 'legacy';
  clearCodexCapabilityCache();

  const tmpRecord = join(dir, 'tmp.txt');
  writeFakeExe(dir, 'codex', `#!${process.execPath}
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const tmp = process.env.TMPDIR;
writeFileSync(${JSON.stringify(tmpRecord)}, tmp);
writeFileSync(join(tmp, 'locked.tmp'), 'stay');
chmodSync(tmp, 0o555);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-unclean-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'VERIFY_UNCLEAN' } }));
`);
  process.env.PATH = `${dir}${delimiter}${prevPath}`;

  const res = await codexDriver.run({
    prompt: 'TRAP_TMP',
    mode: 'verify',
    targetDir,
    timeoutMs: 10_000,
    mcp: {
      runtimeDir: join(dir, 'rt'),
      serverScriptPath: join(dir, 'server.ts'),
      dbPath: join(dir, 'board.db'),
      repoRoot: targetDir,
      memberId: 'v2',
      swarmId: 's1',
    },
  });
  trappedTmpDir = readFileSync(tmpRecord, 'utf8').trim();
  assert.equal(res.text, 'VERIFY_UNCLEAN');
  assert.equal(res.verifyTmpDirCleaned, false);
  assert.equal(existsSync(trappedTmpDir), true);
});

test('buildCodexWriteGitEnv & codexDriver.run write mode disable auto-GC/maintenance cleanly', async t => {
  assert.equal(isCodexV2RejectionError('Error: unknown configuration field `shell_environment_policy.set.XSWARM_PROBE` for -c/--config.'), true);

  // 1. Empty base env
  const freshEnv = buildCodexWriteGitEnv({ PATH: '/usr/bin' });
  assert.equal(freshEnv.PATH, '/usr/bin');
  assert.equal(freshEnv.GIT_CONFIG_COUNT, '3');
  assert.equal(freshEnv.GIT_CONFIG_KEY_0, 'gc.auto');
  assert.equal(freshEnv.GIT_CONFIG_VALUE_0, '0');
  assert.equal(freshEnv.GIT_CONFIG_KEY_1, 'maintenance.auto');
  assert.equal(freshEnv.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(freshEnv.GIT_CONFIG_KEY_2, 'gc.autoPackLimit');
  assert.equal(freshEnv.GIT_CONFIG_VALUE_2, '0');
  assert.equal(freshEnv.GIT_CONFIG_PARAMETERS, "'gc.auto=0' 'maintenance.auto=false' 'gc.autoPackLimit=0'");

  // 2. Preserves existing valid GIT_CONFIG_COUNT & GIT_CONFIG_PARAMETERS without mutating input
  const baseWithExisting: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Alice',
    GIT_CONFIG_KEY_1: 'core.autocrlf',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_PARAMETERS: "'user.email=alice@example.com'",
  };
  const appendedEnv = buildCodexWriteGitEnv(baseWithExisting);
  assert.equal(baseWithExisting.GIT_CONFIG_COUNT, '2');
  assert.equal(appendedEnv.GIT_CONFIG_COUNT, '5');
  assert.equal(appendedEnv.GIT_CONFIG_KEY_0, 'user.name');
  assert.equal(appendedEnv.GIT_CONFIG_VALUE_0, 'Alice');
  assert.equal(appendedEnv.GIT_CONFIG_KEY_1, 'core.autocrlf');
  assert.equal(appendedEnv.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(appendedEnv.GIT_CONFIG_KEY_2, 'gc.auto');
  assert.equal(appendedEnv.GIT_CONFIG_VALUE_2, '0');
  assert.equal(appendedEnv.GIT_CONFIG_KEY_3, 'maintenance.auto');
  assert.equal(appendedEnv.GIT_CONFIG_VALUE_3, 'false');
  assert.equal(appendedEnv.GIT_CONFIG_KEY_4, 'gc.autoPackLimit');
  assert.equal(appendedEnv.GIT_CONFIG_VALUE_4, '0');
  assert.equal(
    appendedEnv.GIT_CONFIG_PARAMETERS,
    "'user.email=alice@example.com' 'gc.auto=0' 'maintenance.auto=false' 'gc.autoPackLimit=0'",
  );

  // 3. Invalid existing GIT_CONFIG_COUNT falls back to 0
  const invalidEnv = buildCodexWriteGitEnv({ GIT_CONFIG_COUNT: 'not-a-number' });
  assert.equal(invalidEnv.GIT_CONFIG_COUNT, '3');
  assert.equal(invalidEnv.GIT_CONFIG_KEY_0, 'gc.auto');

  // 4. codexDriver.run in write mode forwards buildCodexWriteGitEnv & shell_environment_policy args to spawned codex binary
  const dir = realpathSync(mkdtempSync('/tmp/x-swarm-codex-write-env-'));
  const prevPath = process.env.PATH ?? '';
  const prevCompat = process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevCompat === undefined) delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
    else process.env.XSWARM_CODEX_SANDBOX_COMPAT = prevCompat;
    clearCodexCapabilityCache();
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.XSWARM_CODEX_SANDBOX_COMPAT;
  clearCodexCapabilityCache();

  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'base.txt'), 'init\n');
  execFileSync('git', ['-C', repo, 'add', 'base.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  const wt = join(repo, '.x-swarm', 'wt', 's1', 'w1');
  mkdirSync(join(repo, '.x-swarm', 'wt', 's1'), { recursive: true });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/w1', wt, 'HEAD']);

  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const captureFile = join(dir, 'write-capture.json');
  writeFakeExe(binDir, 'codex', `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'features') {
  console.log('network_proxy                            experimental       true');
  process.exit(0);
}
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv,
  GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
  GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
  GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  GIT_CONFIG_KEY_1: process.env.GIT_CONFIG_KEY_1,
  GIT_CONFIG_VALUE_1: process.env.GIT_CONFIG_VALUE_1,
  GIT_CONFIG_KEY_2: process.env.GIT_CONFIG_KEY_2,
  GIT_CONFIG_VALUE_2: process.env.GIT_CONFIG_VALUE_2,
  GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
}));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-write-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'WRITE_OK' } }));
`);
  process.env.PATH = `${binDir}${delimiter}${prevPath}`;

  const mcp = {
    runtimeDir: join(repo, '.x-swarm/runtime/w1'),
    serverScriptPath: join(repo, 'server.ts'),
    dbPath: join(repo, '.x-swarm/board.db'),
    repoRoot: repo,
    memberId: 'w1',
    swarmId: 's1',
  };
  const writeRes = await codexDriver.run({ prompt: 'go', mode: 'write', targetDir: wt, mcp, timeoutMs: 10_000 });
  assert.equal(writeRes.text, 'WRITE_OK');

  const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as {
    argv: string[];
    GIT_CONFIG_COUNT: string;
    GIT_CONFIG_KEY_0: string;
    GIT_CONFIG_VALUE_0: string;
    GIT_CONFIG_KEY_1: string;
    GIT_CONFIG_VALUE_1: string;
    GIT_CONFIG_KEY_2: string;
    GIT_CONFIG_VALUE_2: string;
    GIT_CONFIG_PARAMETERS: string;
  };
  assert.equal(captured.GIT_CONFIG_COUNT, '3');
  assert.equal(captured.GIT_CONFIG_KEY_0, 'gc.auto');
  assert.equal(captured.GIT_CONFIG_VALUE_0, '0');
  assert.equal(captured.GIT_CONFIG_KEY_1, 'maintenance.auto');
  assert.equal(captured.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(captured.GIT_CONFIG_KEY_2, 'gc.autoPackLimit');
  assert.equal(captured.GIT_CONFIG_VALUE_2, '0');
  assert.equal(captured.GIT_CONFIG_PARAMETERS, "'gc.auto=0' 'maintenance.auto=false' 'gc.autoPackLimit=0'");
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_COUNT="3"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_KEY_0="gc.auto"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_VALUE_0="0"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_KEY_1="maintenance.auto"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_VALUE_1="false"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_KEY_2="gc.autoPackLimit"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_VALUE_2="0"'));
  assert.ok(captured.argv.includes('shell_environment_policy.set.GIT_CONFIG_PARAMETERS="\'gc.auto=0\' \'maintenance.auto=false\' \'gc.autoPackLimit=0\'"'));
});
