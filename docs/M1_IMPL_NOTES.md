# M1 实现记录

## 1. 文件与行数

`wc -l src/*/*.ts`：核心 **12 个 TS 文件，853 行**（相对 `01a9db4` 增加 39 行，含空行和注释，不含 SQL、脚本、测试）。

- `src/db/board.ts`（186）；DDL：`src/db/schema.sql`。
- `src/drivers/`：`types.ts`（86）、`spawn.ts`（83）、`claude.ts`（26）、`codex.ts`（43）、`agy.ts`（24）、`index.ts`（12）。
- `src/mcp/`：`tools.ts`（80）、`server.ts`（45）。
- `src/orchestrator/`：`preset.ts`（27）、`worktree.ts`（81）、`runner.ts`（160）。
- 配置：`package.json`、`package-lock.json`、`tsconfig.json`、`presets/default.yaml`。验收：`scripts/smoke-test.ts`、`tests/{board,drivers,mcp-tools,worktree}.test.ts`。

## 2. 返工后实跑结果

- `npx tsc --noEmit`：退出 0，无诊断。
- `node --test tests/*.test.ts`：退出 0，15 pass、0 fail、0 skipped。真实临时 Git 仓库、SQLite WAL 和三个 stdio MCP 服务；回归覆盖失败钩子、分离 HEAD、进程组、锁定正文读取、续聊 ID、错误诊断及双重失败。
- `node scripts/smoke-test.ts`：退出 0，7/7。临时仓库初始化 → Claude/Codex 盲思隔离与开牌 → `alpha.txt` / `beta.txt` 并行隔离 → Codex 切 agy 并读取交接码 → Claude 同会话返回上文码、原话码及新回执 → 第三轮熔断且派单未启动子进程 → 无残留临时仓库、Worktree、分支或受测进程。

## 3. 本机环境

Node v25.9.0 原生执行 TypeScript 和 `node:sqlite`；Git 2.54.0，Claude Code 2.1.346、Codex 0.177.4、agy 1.5.30。macOS 上解析 `/tmp` 实际路径匹配 Git 注册路径，Node 在 `spawn` 事件取 PID。仅在临时仓库安装失败的 `post-checkout` 钩子，移除后用同一成员重建；使用 Git 工作树锁触发真实清理失败，用 SQLite `setAuthorizer` 禁止交齐前读取正文。

## 4. 返工修复与审查取舍

- **CR-02 / CR-03**：创建前拒绝既有分支，创建失败补偿清理，双错按原错在前聚合。移除精确分支匹配，允许清理分离 HEAD，仍拒绝其他 swarm 分支并保留残余目录清理。
- **CR-04**：Worktree 的 Git 子进程继承父进程组，自身超时只终止自身；组长退出仍立即清扫同组后代。
- **CR-06 / CR-07**：开牌先查询不同提交者，解锁后再读取正文；续聊 ID 不一致抛 `DriverError`，不覆盖旧会话。
- **CR-08 / 诊断剪枝**：清理失败写 `error`，派单同时失败时保留两项原错。错误消息保留子命令与权限模式，遮蔽提示词和 Codex MCP 配置值。跨轮保留的工作树由调用方在 `finally` 清理。
