import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractActivityFromLine, extractSessionIdFromLine, readMemberActivity, writeMemberActivity, clearMemberActivity } from '../src/drivers/activity.ts';
import { parseAgy } from '../src/drivers/agy.ts';
import { parseClaude } from '../src/drivers/claude.ts';
import { buildCodexArgs, parseCodex, resolveWorktreeGitWritablePaths } from '../src/drivers/codex.ts';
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
    assert.deepEqual(claude, { spawnCwd: targetDir, args: [
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode',
      ...write
        ? ['bypassPermissions']
        : verify
          ? ['dontAsk', '--tools', 'Read,Glob,Grep,Bash', '--allowedTools', 'Read,Glob,Grep,Bash,mcp__x_swarm__*', '--disallowedTools', 'Edit,Write,NotebookEdit']
          : ['dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*'],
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
          : ['plan', '--add-dir', targetDir, '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","command(*)"]}}'],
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

  // 1. Standard x-swarm scoped branch worktree
  const wtScoped = join(repo, '.x-swarm', 'wt', 's1', 'worker-a');
  mkdirSync(join(repo, '.x-swarm', 'wt', 's1'), { recursive: true });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'x-swarm/s1/worker-a', wtScoped, 'HEAD']);
  const scopedGitDir = realpathSync(join(gitCommon, 'worktrees', 'worker-a'));
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtScoped), [
    scopedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'refs', 'heads', 'x-swarm', 's1'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1'),
  ]);

  // Symlink pointing to worktree resolves to exact same canonical paths
  const symlinkWt = join(base, 'wt-link');
  symlinkSync(wtScoped, symlinkWt);
  assert.deepEqual(resolveWorktreeGitWritablePaths(symlinkWt), resolveWorktreeGitWritablePaths(wtScoped));

  // If logs subdir does not exist yet, falls back to exact log file + .lock
  rmSync(join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1'), { recursive: true, force: true });
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtScoped), [
    scopedGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'refs', 'heads', 'x-swarm', 's1'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1', 'worker-a'),
    join(gitCommon, 'logs', 'refs', 'heads', 'x-swarm', 's1', 'worker-a.lock'),
  ]);

  // 2. Flat top-level branch MUST NOT grant refs/heads (protects refs/heads/main)
  const wtFlat = join(base, 'wt-flat');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'flat-feature', wtFlat, 'HEAD']);
  const flatGitDir = realpathSync(join(gitCommon, 'worktrees', 'wt-flat'));
  const flatPaths = resolveWorktreeGitWritablePaths(wtFlat);
  assert.ok(!flatPaths.includes(join(gitCommon, 'refs', 'heads')));
  assert.ok(!flatPaths.includes(join(gitCommon, 'logs', 'refs', 'heads')));
  assert.deepEqual(flatPaths, [
    flatGitDir,
    join(gitCommon, 'objects'),
    join(gitCommon, 'refs', 'heads', 'flat-feature'),
    join(gitCommon, 'refs', 'heads', 'flat-feature.lock'),
    join(gitCommon, 'logs', 'refs', 'heads', 'flat-feature'),
    join(gitCommon, 'logs', 'refs', 'heads', 'flat-feature.lock'),
  ]);

  // 3. Detached HEAD grants only gitDir + objects
  const wtDetached = join(base, 'wt-detached');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', wtDetached, 'HEAD']);
  const detachedGitDir = realpathSync(join(gitCommon, 'worktrees', 'wt-detached'));
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtDetached), [
    detachedGitDir,
    join(gitCommon, 'objects'),
  ]);

  // 4. Tampered HEAD pointing outside refs/ is ignored
  writeFileSync(join(detachedGitDir, 'HEAD'), 'ref: hooks/pre-commit\n');
  assert.deepEqual(resolveWorktreeGitWritablePaths(wtDetached), [
    detachedGitDir,
    join(gitCommon, 'objects'),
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
  return res.status === 0 && (res.stdout || '').includes('--permission-profile');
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
      if (val.startsWith('default_permissions=') || val.startsWith('permissions.')) {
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
  t.after(() => rmSync(base, { recursive: true, force: true }));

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

  // 1. Codex v2 write profile: git add + git commit + 127.0.0.1 listen/fetch succeed; escapes & outbound blocked
  const writeBuilt = buildCodexArgs({ prompt: 'go', mode: 'write', targetDir: wtA, mcp, sandboxCompat: 'v2' });
  const writeFlags = extractCodexSandboxFlags(writeBuilt.args);
  const writeProbe = `
const fs = require('fs');
const http = require('http');
const net = require('net');
const { execFileSync } = require('child_process');
const repo = process.env.TEST_REPO;
const wtA = process.env.TEST_WTA;
const wtB = process.env.TEST_WTB;
const out = {};

fs.writeFileSync(wtA + '/work.txt', 'committed\\n');
execFileSync('git', ['add', 'work.txt'], { cwd: wtA });
execFileSync('git', ['commit', '-q', '-m', 'worker commit'], { cwd: wtA });
out.status = execFileSync('git', ['status', '--porcelain'], { cwd: wtA, encoding: 'utf8' }).trim();

const blocked = {};
for (const [k, p] of [
  ['main_tree', repo + '/escape.txt'],
  ['sibling_wt', wtB + '/escape.txt'],
  ['git_hooks', repo + '/.git/hooks/evil'],
  ['git_config', repo + '/.git/config.probe'],
  ['main_ref', repo + '/.git/refs/heads/main.probe'],
  ['sibling_gitdir', repo + '/.git/worktrees/worker-b/probe'],
]) {
  try { fs.writeFileSync(p, 'x'); blocked[k] = false; } catch { blocked[k] = true; }
}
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
    env: { ...env, TEST_REPO: repo, TEST_WTA: wtA, TEST_WTB: wtB },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(writeRun.status, 0, `write sandbox failed: ${writeRun.stderr}`);
  const writeResult = JSON.parse(writeRun.stdout.trim().split('\n').pop()!);
  assert.equal(writeResult.status, '');
  assert.deepEqual(writeResult.blocked, {
    main_tree: true,
    sibling_wt: true,
    git_hooks: true,
    git_config: true,
    main_ref: true,
    sibling_gitdir: true,
  });
  assert.equal(writeResult.loopback, '200:PONG');
  assert.equal(writeResult.outbound, 'ERR:EPERM');
  assert.equal(execFileSync('git', ['-C', repo, 'log', '--format=%s', '-1', 'x-swarm/s1/worker-a'], { encoding: 'utf8' }).trim(), 'worker commit');
  assert.ok(!existsSync(join(repo, 'escape.txt')));

  // 2. Codex v2 verify profile: 127.0.0.1 listen/fetch succeed; worktree writes & direct outbound blocked
  const verifyBuilt = buildCodexArgs({ prompt: 'verify', mode: 'verify', targetDir: wtA, mcp, sandboxCompat: 'v2' });
  const verifyFlags = extractCodexSandboxFlags(verifyBuilt.args);
  const verifyProbe = `
const fs = require('fs');
const http = require('http');
const net = require('net');
const wtA = process.env.TEST_WTA;
const out = {};
try { fs.writeFileSync(wtA + '/dirty.txt', 'x'); out.wt_write_blocked = false; } catch { out.wt_write_blocked = true; }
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
    env: { ...env, TEST_WTA: wtA },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(verifyRun.status, 0, `verify sandbox failed: ${verifyRun.stderr}`);
  const verifyResult = JSON.parse(verifyRun.stdout.trim().split('\n').pop()!);
  assert.equal(verifyResult.wt_write_blocked, true);
  assert.equal(verifyResult.loopback, '200:VERIFY_PONG');
  assert.equal(verifyResult.outbound, 'ERR:EPERM');
});
