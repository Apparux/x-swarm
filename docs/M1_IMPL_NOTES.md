# M1 实现记录

## 1. 文件与行数

`wc -l src/*/*.ts`：核心 **12 个 TS 文件，814 行**（含空行和注释，不含 SQL、脚本、测试）。

- `src/db/board.ts`（183）；DDL：`src/db/schema.sql`。
- `src/drivers/`：`types.ts`（83）、`spawn.ts`（75）、`claude.ts`（26）、`codex.ts`（43）、`agy.ts`（24）、`index.ts`（12）。
- `src/mcp/`：`tools.ts`（80）、`server.ts`（45）。
- `src/orchestrator/`：`preset.ts`（27）、`worktree.ts`（67）、`runner.ts`（149）。
- 配置：`package.json`、`package-lock.json`、`tsconfig.json`、`presets/default.yaml`。验收：`scripts/smoke-test.ts`、`tests/{board,drivers,mcp-tools,worktree}.test.ts`。

## 2. 实跑结果

- `npx tsc --noEmit`：退出 0，无诊断。
- `node --test tests/*.test.ts`：退出 0，11 pass、0 fail、0 skipped。覆盖真实 WAL 数据库、并发 Git Worktree、三个 stdio 服务和忽略 SIGTERM 的真实 Node 进程（约 3.5 秒后强杀）。
- `node scripts/smoke-test.ts`：退出 0，7/7。临时仓库初始化 → Claude/Codex 盲思隔离与开牌 → `alpha.txt` / `beta.txt` 并行隔离 → Codex 切 agy 并读取交接码 → Claude 同会话返回上文码、原话码及新回执 → 第三轮熔断且派单未启动子进程 → 无残留 Worktree、临时分支、受测进程或临时仓库。修正热切换断言为比较切换前最近写入会话后，再跑 7/7。

## 3. 本机环境

Node v25.9.0 原生执行 TypeScript 和 `node:sqlite`；npm 11.21.1，Git 2.54.0，Claude Code 2.1.346、Codex 0.177.4、agy 1.5.30。macOS 上先解析 `/tmp` 实际路径以匹配 Git 注册路径；Node 子进程在 `spawn` 事件取 PID，构造时尚未赋值。MCP 配置仅用成员独立目录或 Codex 内联参数。

## 4. 审查时需注意的取舍

- 单次写派单默认在 `finally` 清理；跨轮查看 diff 和续聊使用 `keepWorktree: true`，由调用方等待并行任务全部结束后在 `finally` 调用 `cleanupSwarmWorktrees`。未跟踪文件只返回路径，不改索引。
- 冒烟中 Worker 由三家真实 CLI 执行；Coordinator 和 Verifier 通过各自身份绑定的真实 stdio MCP 客户端确定性开牌、切换和投票。盲思隔离作用于消息板查询，Worktree 与 CLI 权限模式不是系统级沙箱。
