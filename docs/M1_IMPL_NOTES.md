# M1 实现记录（`v0.1.0-m1` 历史归档）

> **历史快照说明**：本文仅记录 `v0.1.0-m1` 阶段封板时的文件数（12 文件 / 869 行）与实跑数据；当前主干已演进至 `v0.4.0+`（零运行期 `node_modules`、流式活动追踪、动态编队、双模验证器与独立主控），现行基线以 [M1_SPEC.md](./M1_SPEC.md) 顶部 §0 及根目录 [README.md](../README.md) 为准。

## 1. 文件与行数

`wc -l src/*/*.ts`：核心 **12 个 TS 文件，869 行**（第 3 轮相对 `f371a95` 增加 7 行，含空行和注释，不含 SQL、脚本、测试）。

- `src/db/board.ts`（186）；DDL：`src/db/schema.sql`。
- `src/drivers/`：`types.ts`（86）、`spawn.ts`（83）、`claude.ts`（26）、`codex.ts`（43）、`agy.ts`（24）、`index.ts`（12）。
- `src/mcp/`：`tools.ts`（80）、`server.ts`（45）。
- `src/orchestrator/`：`preset.ts`（27）、`worktree.ts`（86）、`runner.ts`（171）。
- 配置：`package.json`、`package-lock.json`、`tsconfig.json`、`presets/default.yaml`。验收：`scripts/smoke-test.ts`、`tests/{board,drivers,mcp-tools,worktree}.test.ts`。

## 2. 第 3 轮实跑结果

- `npx tsc --noEmit`：退出 0，无诊断。
- `node --test tests/*.test.ts`：退出 0，19 pass、0 fail、0 skipped。新增 1 条 CR-13 回归：SQLite 临时触发器拒绝首次绑定时，保留原错，驱动调用 0 次，成员状态为 `error`、路径为 `NULL`，目录、注册项和分支均无残留。移除触发器后，同一成员立即重建并正常清理。
- `node scripts/smoke-test.ts`：退出 0，7/7。临时仓库初始化 → Claude/Codex 盲思隔离与开牌 → `alpha.txt` / `beta.txt` 并行隔离 → Codex 切 agy 并读取交接码 → Claude 同会话返回上文码、原话码及新回执 → 第三轮熔断且派单未启动子进程 → 无残留临时仓库、Worktree、分支或受测进程。

## 3. 本机环境

Node v25.9.0 原生执行 TypeScript 和 `node:sqlite`；Git 2.54.0，Claude Code 2.1.346、Codex 0.177.4、agy 1.5.30。macOS 上解析 `/tmp` 实际路径匹配 Git 注册路径，Node 在 `spawn` 事件取 PID。仅在临时仓库安装失败的 `post-checkout` 钩子，移除后用同一成员重建；使用 Git 工作树锁触发真实清理失败，用 SQLite `setAuthorizer` 禁止交齐前读取正文。

## 4. 返工修复与审查取舍

- **第 3 轮 CR-13**：新建 Worktree 只有在数据库绑定成功后才遵循 `keepWorktree: true`。绑定失败时由 `dispatchMember` 在 `finally` 清理 Git 资源，不再对未绑定的记录执行清空路径的 UPDATE。

- **CR-02 / CR-03**：创建前拒绝既有分支，创建失败补偿清理，双错按原错在前聚合。移除精确分支匹配，允许清理分离 HEAD，仍拒绝其他 swarm 分支并保留残余目录清理。
- **第 2 轮 CR-10 / CR-11**：仅 `getWorktreeDiff` 的 `diff`、`status` 继承父进程组。创建与清理的 Git 命令独立成组，超时连同钩子终止。分支预检后用非递归 `mkdirSync` 原子占位，只有占位成功方可进入创建失败补偿。
- **第 2 轮 CR-12 前半**：按派单、清理、状态写回顺序保留错误，多项失败抛 `AggregateError`。沿用 SQLite 原生 `busy_timeout = 5000`，不加 JS 重试。
- **CR-06 / CR-07**：开牌先查询不同提交者，解锁后再读取正文；续聊 ID 不一致抛 `DriverError`，不覆盖旧会话。
- **CR-08 / 诊断剪枝**：清理失败写 `error`，派单同时失败时保留两项原错。错误消息保留子命令与权限模式，遮蔽提示词和 Codex MCP 配置值。跨轮保留的工作树由调用方在 `finally` 清理。
