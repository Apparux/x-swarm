import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BoardError } from '../db/board.ts';
import { discoverCatalog, type CatalogOptions } from '../drivers/catalog.ts';
import { detectCodexSandboxCapability, type CodexSandboxCapability } from '../drivers/codex.ts';
import { countStaleRecentWorkspaces, pruneRecentWorkspaces } from './defaults.ts';
import { readWakeHealth } from './wake-queue.ts';
import { gcStaleWorktrees } from './worktree.ts';

export type DoctorSeverity = 'ok' | 'warn' | 'error';
export type DoctorFixActionId = 'refresh_catalog' | 'gc_orphan_worktrees' | 'prune_recent_workspaces';

export type DoctorCheckItem = {
  id: string;
  category: string;
  title: string;
  status: DoctorSeverity;
  summary: string;
  details: Record<string, unknown>;
  fix_action?: { id: DoctorFixActionId; label: string };
};

export type DoctorReport = {
  checked_at: string;
  duration_ms: number;
  overall: DoctorSeverity;
  plugin_version: string | null;
  checks: DoctorCheckItem[];
};

export type DoctorOptions = {
  repoRoot?: string | null;
  pluginRoot?: string;
  catalogOptions?: CatalogOptions;
  wakeDir?: string;
  recentWorkspacesPath?: string;
  detectCodexFn?: () => Promise<CodexSandboxCapability>;
  now?: () => number;
};

const ALLOWLISTED_FIXES = new Set<DoctorFixActionId>([
  'refresh_catalog',
  'gc_orphan_worktrees',
  'prune_recent_workspaces',
]);

function readJsonSafe(path: string): { ok: true; data: Record<string, any> } | { ok: false; error: string } {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return { ok: false, error: '文件不存在' };
    if (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) return { ok: false, error: '非安全常规文件或超过大小限制' };
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'JSON 根节点须为对象' };
    return { ok: true, data: parsed as Record<string, any> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function runCmd(cmd: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      resolvePromise({ ok: !err, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() });
    });
  });
}

function countOrphanWorktreeHints(repoRoot: string): { wtCount: number; branchCount: number } {
  let wtCount = 0;
  let branchCount = 0;
  const wtParent = join(repoRoot, '.x-swarm', 'wt');
  if (existsSync(wtParent)) {
    try {
      for (const entry of readdirSync(wtParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const inner = join(wtParent, entry.name);
        if (existsSync(join(inner, '.git'))) wtCount++;
        else {
          for (const sub of readdirSync(inner, { withFileTypes: true })) {
            if (sub.isDirectory()) wtCount++;
          }
        }
      }
    } catch { /* ignore */ }
  }
  return { wtCount, branchCount };
}

export async function runSwarmDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const nowFn = options.now ?? (() => Date.now());
  const startedAt = nowFn();
  const pluginRoot = resolve(options.pluginRoot ?? fileURLToPath(new URL('../../', import.meta.url)));
  const checks: DoctorCheckItem[] = [];

  // 1. Runtime env (Node, node:sqlite, git, git merge-tree --write-tree)
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10);
  const hasSqlite = typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') === 'object';
  const gitVer = await runCmd('git', ['--version']);
  const gitMergeHelp = gitVer.ok ? await runCmd('git', ['merge-tree', '-h']) : { ok: false, stdout: '', stderr: '' };
  const mergeTreeText = `${gitMergeHelp.stdout}\n${gitMergeHelp.stderr}`;
  const supportsMergeTreeWrite = /--write-tree/.test(mergeTreeText);
  const envOk = nodeMajor >= 24 && hasSqlite && gitVer.ok;
  const envStatus: DoctorSeverity = !envOk ? 'error' : supportsMergeTreeWrite ? 'ok' : 'warn';
  checks.push({
    id: 'runtime_env',
    category: 'runtime',
    title: 'Node.js 与 Git 运行环境',
    status: envStatus,
    summary: !envOk
      ? `环境不满足最低要求（Node ${nodeVersion}, sqlite=${hasSqlite}, git=${gitVer.ok ? gitVer.stdout : 'missing'}）`
      : supportsMergeTreeWrite
        ? `Node ${nodeVersion} · node:sqlite 可用 · ${gitVer.stdout}（支持非破坏性 merge-tree 预检）`
        : `Node ${nodeVersion} · ${gitVer.stdout}（不支持 git merge-tree --write-tree，建议升级 Git 2.38+）`,
    details: {
      node_version: nodeVersion,
      node_major: nodeMajor,
      has_node_sqlite: hasSqlite,
      git_version: gitVer.ok ? gitVer.stdout : null,
      supports_merge_tree_write: supportsMergeTreeWrite,
    },
  });

  // 2. Plugin manifest & config consistency
  const pkgRes = readJsonSafe(join(pluginRoot, 'package.json'));
  const pluginRes = readJsonSafe(join(pluginRoot, 'plugin.json'));
  const hooksRes = readJsonSafe(join(pluginRoot, 'hooks.json'));
  const mcpRes = readJsonSafe(join(pluginRoot, 'mcp_config.json'));
  const sidecarRes = readJsonSafe(join(pluginRoot, 'sidecars/xswarm_panel/sidecar.json'));
  const pluginVersion = pluginRes.ok && typeof pluginRes.data.version === 'string' ? pluginRes.data.version : null;
  const pkgVersion = pkgRes.ok && typeof pkgRes.data.version === 'string' ? pkgRes.data.version : null;
  const manifestIssues: string[] = [];
  if (!pluginRes.ok) manifestIssues.push(`plugin.json: ${pluginRes.error}`);
  if (!hooksRes.ok) manifestIssues.push(`hooks.json: ${hooksRes.error}`);
  if (!mcpRes.ok) manifestIssues.push(`mcp_config.json: ${mcpRes.error}`);
  if (!sidecarRes.ok) manifestIssues.push(`sidecar.json: ${sidecarRes.error}`);
  if (pluginVersion && pkgVersion && pluginVersion !== pkgVersion) {
    manifestIssues.push(`版本不一致 plugin.json=${pluginVersion}, package.json=${pkgVersion}`);
  }
  checks.push({
    id: 'plugin_consistency',
    category: 'plugin',
    title: '插件清单与配置一致性',
    status: manifestIssues.length === 0 ? 'ok' : (pluginRes.ok && mcpRes.ok ? 'warn' : 'error'),
    summary: manifestIssues.length === 0
      ? `插件版本 v${pluginVersion ?? 'unknown'}，hooks / mcp / sidecar 清单校验通过`
      : manifestIssues.join('；'),
    details: {
      plugin_root: pluginRoot,
      plugin_version: pluginVersion,
      package_version: pkgVersion,
      hooks_count: hooksRes.ok ? Object.keys(hooksRes.data).length : 0,
      issues: manifestIssues,
    },
  });

  // 3. Drivers & Codex sandbox capability
  const catalog = await discoverCatalog(options.catalogOptions ?? {});
  const driverNames = ['agy', 'claude', 'codex'] as const;
  const installedDrivers = driverNames.filter(d => catalog.drivers[d].installed);
  let codexCap: CodexSandboxCapability | null = null;
  if (catalog.drivers.codex.installed || options.detectCodexFn) {
    try {
      codexCap = await (options.detectCodexFn ? options.detectCodexFn() : detectCodexSandboxCapability());
    } catch {
      codexCap = { compat: 'legacy', enableNetworkProxyFlag: false };
    }
  }
  const driverWarnings: string[] = [];
  for (const d of driverNames) {
    if (catalog.drivers[d].error) driverWarnings.push(`${d}: ${catalog.drivers[d].error}`);
  }
  if (codexCap && codexCap.compat === 'legacy') {
    driverWarnings.push('Codex 当前处于 legacy 沙箱模式（无生效 network_proxy，依赖本地回环的 V2 verify 建议路由至 claude/agy）');
  }
  const driverStatus: DoctorSeverity = installedDrivers.length === 0 ? 'error' : driverWarnings.length > 0 ? 'warn' : 'ok';
  checks.push({
    id: 'drivers_and_sandbox',
    category: 'drivers',
    title: 'CLI 驱动与沙箱能力',
    status: driverStatus,
    summary: installedDrivers.length === 0
      ? '未检测到任何已安装的 agy / claude / codex CLI'
      : `已检测到 ${installedDrivers.join('、')}${codexCap ? ` · Codex 沙箱=${codexCap.compat}` : ''}${driverWarnings.length ? `（${driverWarnings.join('；')}）` : ''}`,
    details: {
      installed: installedDrivers,
      codex_sandbox: codexCap,
      drivers: Object.fromEntries(driverNames.map(d => [d, {
        installed: catalog.drivers[d].installed,
        default_model: catalog.drivers[d].default_model,
        default_effort: catalog.drivers[d].default_effort,
        model_count: catalog.drivers[d].models.length,
        error: catalog.drivers[d].error,
      }])),
    },
    fix_action: { id: 'refresh_catalog', label: '刷新本机模型缓存' },
  });

  // 4. Board DB & SQLite WAL quick check (read-only, zero side-file creation on closed WAL)
  const repoRoot = options.repoRoot && existsSync(options.repoRoot) ? realpathSync(options.repoRoot) : null;
  let activeSwarmId: string | null = null;
  if (repoRoot) {
    const dbPath = join(repoRoot, '.x-swarm', 'board.db');
    const planPath = join(repoRoot, '.x-swarm', 'plan.json');
    const dbInfo = lstatSync(dbPath, { throwIfNoEntry: false });
    if (!dbInfo) {
      checks.push({
        id: 'board_and_sqlite',
        category: 'database',
        title: '消息板数据库与 SQLite 状态',
        status: 'ok',
        summary: '当前仓库尚未初始化 Swarm（调用 /xswarm 后自动创建 board.db）',
        details: { repo_root: repoRoot, has_board: false },
      });
    } else if (!dbInfo.isFile() || dbInfo.nlink !== 1) {
      checks.push({
        id: 'board_and_sqlite',
        category: 'database',
        title: '消息板数据库与 SQLite 状态',
        status: 'error',
        summary: 'board.db 不是安全的常规单链接文件',
        details: { repo_root: repoRoot, has_board: true },
      });
    } else {
      const wal = existsSync(`${dbPath}-wal`);
      const shm = existsSync(`${dbPath}-shm`);
      if (wal && !shm) {
        checks.push({
          id: 'board_and_sqlite',
          category: 'database',
          title: '消息板数据库与 SQLite 状态',
          status: 'warn',
          summary: '检测到活跃 -wal 暂缺 -shm 索引文件，请稍后重试只读体检',
          details: { repo_root: repoRoot, has_wal: true, has_shm: false },
        });
      } else {
        const uri = wal ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
        const db = new DatabaseSync(uri, { readOnly: true });
        try {
          db.exec('PRAGMA busy_timeout = 500; BEGIN');
          const qc = db.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
          const ok = String(qc?.quick_check ?? '') === 'ok';
          const statusCounts: Record<string, number> = {};
          for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM swarms GROUP BY status').all()) {
            statusCounts[String(row.status)] = Number(row.n ?? 0);
          }
          const latestActive = db.prepare(`SELECT id FROM swarms WHERE status = 'ACTIVE' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get();
          activeSwarmId = latestActive ? String(latestActive.id) : null;
          let planIssue: string | null = null;
          if (existsSync(planPath)) {
            const planRes = readJsonSafe(planPath);
            if (!planRes.ok) planIssue = `plan.json 无法解析：${planRes.error}`;
          }
          checks.push({
            id: 'board_and_sqlite',
            category: 'database',
            title: '消息板数据库与 SQLite 状态',
            status: !ok ? 'error' : planIssue ? 'warn' : 'ok',
            summary: !ok
              ? `SQLite quick_check 异常：${String(qc?.quick_check ?? 'unknown')}`
              : `SQLite quick_check 正常 · ACTIVE=${statusCounts.ACTIVE ?? 0} / HALTED=${statusCounts.HALTED ?? 0} / COMPLETED=${statusCounts.COMPLETED ?? 0}${planIssue ? ` · ${planIssue}` : ''}`,
            details: {
              repo_root: repoRoot,
              quick_check: String(qc?.quick_check ?? 'unknown'),
              wal_present: wal,
              status_counts: statusCounts,
              active_swarm_id: activeSwarmId,
              plan_issue: planIssue,
            },
          });
        } catch (err) {
          checks.push({
            id: 'board_and_sqlite',
            category: 'database',
            title: '消息板数据库与 SQLite 状态',
            status: 'error',
            summary: `读取 board.db 失败：${err instanceof Error ? err.message : String(err)}`,
            details: { repo_root: repoRoot },
          });
        } finally {
          db.close();
        }
      }
    }

    // 5. Worktree hygiene
    const branchRes = await runCmd('git', ['-C', repoRoot, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/x-swarm/']);
    const branches = branchRes.ok && branchRes.stdout ? branchRes.stdout.split('\n').filter(Boolean) : [];
    const hints = countOrphanWorktreeHints(repoRoot);
    const totalResidue = hints.wtCount + branches.length;
    checks.push({
      id: 'worktree_hygiene',
      category: 'worktree',
      title: 'Worktree 与临时分支卫生',
      status: totalResidue > 0 ? 'warn' : 'ok',
      summary: totalResidue === 0
        ? '无残留 .x-swarm/wt 目录或 x-swarm/* 临时分支'
        : `检测到 ${hints.wtCount} 个 Worktree 目录与 ${branches.length} 个 x-swarm/* 分支（可运行安全 GC 清理已合入的干净残留）`,
      details: { worktree_dirs: hints.wtCount, branches },
      ...(totalResidue > 0 ? { fix_action: { id: 'gc_orphan_worktrees', label: '安全清理已合入残留 Worktree' } } : {}),
    });
  }

  // 6. Wake channel
  const wakeHealth = readWakeHealth({ repoRoot, swarmId: activeSwarmId, wakeDir: options.wakeDir, nowMs: nowFn() });
  checks.push({
    id: 'wake_channel',
    category: 'wake',
    title: 'agentapi 主控自动唤醒通道',
    status: wakeHealth.ready ? 'ok' : (wakeHealth.enabled ? 'warn' : 'ok'),
    summary: wakeHealth.ready
      ? `已就绪（已投递 ${wakeHealth.delivered_count} · 积压 ${wakeHealth.backlog}）`
      : wakeHealth.enabled
        ? `当前未完全就绪（${wakeHealth.reason}），自动回退 swarm_wait 分段等待`
        : '未启用可选 agentapi 自动唤醒（默认使用 swarm_wait 分段等待）',
    details: wakeHealth,
  });

  // 7. Recent workspaces registry
  const recentStats = countStaleRecentWorkspaces(options.recentWorkspacesPath);
  checks.push({
    id: 'recent_workspaces',
    category: 'config',
    title: '最近工作区注册表',
    status: recentStats.stale > 0 ? 'warn' : 'ok',
    summary: recentStats.stale > 0
      ? `共有 ${recentStats.total} 条记录，其中 ${recentStats.stale} 条已失效或不存在`
      : `共有 ${recentStats.total} 条有效工作区记录`,
    details: recentStats,
    ...(recentStats.stale > 0 ? { fix_action: { id: 'prune_recent_workspaces', label: '清理失效工作区记录' } } : {}),
  });

  const overall: DoctorSeverity = checks.some(c => c.status === 'error')
    ? 'error'
    : checks.some(c => c.status === 'warn')
      ? 'warn'
      : 'ok';

  return {
    checked_at: new Date(nowFn()).toISOString(),
    duration_ms: Math.max(0, nowFn() - startedAt),
    overall,
    plugin_version: pluginVersion,
    checks,
  };
}

export async function applyDoctorFix(fixId: string, options: DoctorOptions = {}) {
  if (!ALLOWLISTED_FIXES.has(fixId as DoctorFixActionId)) {
    throw new BoardError('INVALID_ARGUMENT', `Unsupported doctor fix action: ${fixId}`);
  }
  const action = fixId as DoctorFixActionId;
  let message = '';
  let details: Record<string, unknown> = {};

  if (action === 'refresh_catalog') {
    const snap = await discoverCatalog({ ...options.catalogOptions, forceRefresh: true });
    message = '已刷新本机 agy / claude / codex 模型与思考强度缓存。';
    details = { generated_at: snap.generated_at };
  } else if (action === 'gc_orphan_worktrees') {
    if (!options.repoRoot) throw new BoardError('INVALID_ARGUMENT', 'repo_root is required for gc_orphan_worktrees');
    const gc = await gcStaleWorktrees(options.repoRoot);
    message = `安全 GC 完成：清理 ${gc.removed.length} 个残留，保留 ${gc.skipped.length} 个活跃/未合入/脏目录。`;
    details = gc;
  } else if (action === 'prune_recent_workspaces') {
    const res = pruneRecentWorkspaces(options.recentWorkspacesPath);
    message = `已清理 ${res.removed} 条失效工作区记录（保留 ${res.kept} 条）。`;
    details = res;
  }

  const report = await runSwarmDoctor(options);
  return { fixed: true, action, message, details, report };
}
