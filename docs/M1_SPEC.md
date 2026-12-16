# x-swarm M1 工程规格说明书（最小可运行内核 · 已同步 v0.4.0+ 演进）

> **状态**：`v0.1.0-m1` 历史交付基线（已归档）· **已于 2026-12-16 同步 `v0.4.0+` 当前生效基线**
> **原始本机实测基线**（2026-12-13）：
> - `node`: `v25.9.0`（内置 `node:sqlite` `DatabaseSync` 零告警、原生 TS 类型剥离、内置 `node:test`）
> - `npm`: `11.21.1`
> - `git`: `2.54.0 (Apple Git-157)`
> - `claude`: `2.1.346`（现 `2.1.348`）、`codex`: `0.177.4`（现 `0.178.0`）、`agy`: `1.5.30`（现 `1.5.31`）

---

## 0. v0.4.0+ 演进同步说明（当前生效基线）

下文 §1–§8 保留 `v0.1.0-m1` 初始设计记录；自 `v0.4.0`（及零依赖打包）起，内核已完成以下**有意演进**，后续审查与迭代请以本节为准，**切勿拿旧 M1 预算或早期约束倒退删减功能**：

### 已被 v0.4.0+ 演进取代的早期条款（不再作为违规或剪枝依据）
1. **零运行期 `node_modules`**：运行时 `zod` / `yaml` 已内联至 `src/vendor/`，自研轻量 `src/mcp/stdio.ts` 取代运行期 `@modelcontextprotocol/sdk`（`package.json` 0 `dependencies`，仅保留 `devDependencies` 用于类型检查与 SDK 互操作单测）。
2. **流式活动追踪**：`claude`（`--output-format stream-json --verbose`）与 `agy`（`--output-format stream-json`）已升级为 NDJSON 实时流输出，并新增 `src/drivers/activity.ts` 将实时工具/思考摘要写入 `.x-swarm/runtime/<id>/activity.json`。
3. **双模验证器与按厂商分档推理强度**：`DriverMode` 扩展为 `'write' | 'readonly' | 'verify'`（`verifier` 允许 `readonly` 静态证伪与 `verify` 测试回归，但显式 `opts.readonly = true` 与盲思回合仍强制收窄为 `'readonly'`）；`EffortLevel` 扩展支持 `minimal` / `ultra` / `persistent`，由 `DRIVER_CLI_EFFORTS` 按厂商校验。
4. **动态编队、独立主控与本机配置探测**：新增 `src/drivers/catalog.ts`、`src/orchestrator/defaults.ts`、`src/orchestrator/coordinator.ts`；`board.ts` 新增 `addMember` / `removeMember` / `extractMentions`；`worktree.ts` 补充 `snapshotWorktreeState` / `listWorktreeCommits`；`runner.ts` 补充 `dispatchCoordinator` / `wakeMentionedMembers`。
5. **M1 阶段性规模预算已归档**：原“10–14 文件 / 800–1,500 行 / 2,000 行硬上限 / ≤3 层调用”仅用于 `v0.1.0-m1` 封板验收；当前非 Sidecar 内核共 17 个 TS 文件（~2,974 行），不以旧行数红线衡量 v0.4.0+。

### 持续生效的永久硬约束（严禁违背）
- SQLite WAL + `busy_timeout=5000` + `foreign_keys=ON` + `synchronous=NORMAL` + `BEGIN IMMEDIATE` 同步写事务（无 ORM）。
- 双线盲思 SQL 物理隔离（HC1）与 `opts.readonly = true` 禁 Shell 契约。
- 三家 CLI 参数数组 `shell: false`、stdout/stderr 分离、`--` 位置边界、全部禁用参数红线（§7 #7）、超时及 `SIGTERM`/`SIGINT` 退出时子进程组回收。
- 携带原话精准续聊（HC2）、Git Worktree 隔离与禁自动 rebase/stash（HC3）、四态裁决与 3 轮自动 `HALTED` 熔断（HC4）。
- 驱动映射直接 `switch (driver)`，严禁引入 Factory/Registry/BaseClass 继承树或多余运行期第三方依赖。

---

## 1. 目标与架构边界

`x-swarm` 1:1 复刻原生 `/swarm` 协作架构（Coordinator 主控领队 + 共享追加式消息板 + 多并行 Worker 独立 Git Worktree 隔离 + 对抗式只读 Verifier + 零 Token 空闲唤醒），并将全部角色的底层执行驱动彻底解耦为可热切换的三种官方 CLI：`agy`、`claude`、`codex`。

M1 阶段仅交付**最小可运行内核**：
- 本地 SQLite 共享状态与追加式消息板（`.x-swarm/board.db`）
- 三家官方 CLI 的统一无壳子进程驱动层（`agy` / `claude` / `codex`）
- 标准 stdio `x_swarm` MCP Server（暴露 7 个核心工具）
- Git Worktree 4 原子隔离层与编排器最小闭环（盲思 -> 并行写 -> 原话续聊 -> 热切换 -> 对抗裁决与 3 轮熔断）

---

## 2. 本机 CLI 契约表（基于实测验证）

### 2.1 通用进程与安全硬约束

1. **禁止 shell 拼接**：三家驱动与全部 `git` 命令一律通过 `child_process.spawn(cmd, args, { shell: false, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })` 参数数组调用。
2. **严格分离 `stdout` 与 `stderr`**：严禁将 `stderr` 合并入 `stdout`（实测 `claude 2.1.346` 即使 exit 0 也会在 `stderr` 输出诊断行，合并将破坏 JSON 解析）。
3. **Prompt 位置参数边界**：对接收位置参数 `prompt` 的 `claude` 与 `codex`，必须在 `prompt`（或 `session_id` + `prompt`）前加 `--`，防止以 `-` 开头的 Markdown 提示词被误解析为 CLI 选项（已实测验证）。
4. **超时与终止**：子进程超时先发 `SIGTERM`，宽限 3000ms 后仍未退出则发 `SIGKILL`，禁止静默吞错；非 0 退出或超时必须抛出携带 `driver`、`args`、`cwd`、`exitCode`、`timedOut`、`stderr`、`stdoutSnippet` 的 `DriverError`。
5. **不污染用户全局配置**：M1 严禁修改 `~/.claude.json`、`~/.codex/config.toml` 或 `~/.gemini/config/mcp_config.json`，所有 MCP 配置均按成员隔离临时生成在 `.x-swarm/runtime/<member_id>/` 下。

### 2.2 临时 MCP 绑定约定

每个被调起的子进程都挂载一个绑定了该成员只读身份的 `x_swarm` MCP Server 实例，通过环境变量注入不可伪造的身份上下文：
- `X_SWARM_DB_PATH`: `<repoRoot>/.x-swarm/board.db`
- `X_SWARM_SWARM_ID`: `<swarm_id>`
- `X_SWARM_MEMBER_ID`: `<member_id>`
- `X_SWARM_REPO_ROOT`: `<repoRoot>`

MCP Server 启动命令：`node <xSwarmPackageRoot>/src/mcp/server.ts`（Node v25.9.0 原生执行 `.ts`）。

7 个固定工具名常量 `X_SWARM_TOOLS`：
`['board_read', 'board_post', 'blind_submit', 'blind_reveal', 'cast_verdict', 'get_worktree_diff', 'switch_member']`

### 2.3 三家驱动精确参数矩阵

| 维度 | `claude` (`2.1.346`) | `codex` (`0.177.4`) | `agy` (`1.5.30`) |
| --- | --- | --- | --- |
| **可执行文件** | `claude` | `codex` | `agy` |
| **临时 MCP 注入方式** | 写入 `.x-swarm/runtime/<member_id>/mcp.json`，通过 `--mcp-config <path> --strict-mcp-config` 传入 | 通过 `-c mcp_servers.x_swarm.*` 内联覆盖，并对全部 7 个工具逐一追加 `-c mcp_servers.x_swarm.tools.<tool>.approval_mode="approve"` | 写入独立目录 `.x-swarm/runtime/<member_id>/.agents/mcp_config.json`（为全部 7 个工具配置 `"eager": true`），以该目录作 `cwd`，并通过 `--add-dir <targetDir>` 挂载仓库或 Worktree |
| **`spawn` 的 `cwd`** | `<worktreePath>`（Write）或 `<repoRoot>`（Readonly） | `<worktreePath>`（Write）或 `<repoRoot>`（Readonly） | `<repoRoot>/.x-swarm/runtime/<member_id>`（避免多成员并发覆盖 `.agents/mcp_config.json` 及污染 Git Worktree） |
| **Write 模式参数数组** | `['-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions', '--mcp-config', mcpJsonPath, '--strict-mcp-config', ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--', prompt]` | `['exec', '--json', '-s', 'workspace-write', '-C', worktreePath, ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), ...codexMcpConfigArgs, '--', prompt]` | `['-p', prompt, '--output-format', 'json', '--mode', 'auto', '--dangerously-skip-permissions', '--add-dir', worktreePath, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]` |
| **Readonly 模式参数数组** | `['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep,mcp__x_swarm__*', '--mcp-config', mcpJsonPath, '--strict-mcp-config', ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--', prompt]` | `['exec', '--json', '-s', 'read-only', '-C', repoRoot, ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), ...codexMcpConfigArgs, '--', prompt]` | `['-p', prompt, '--output-format', 'json', '--mode', 'plan', '--add-dir', repoRoot, '--settings', '{"permissions":{"allow":["mcp(x_swarm/*)"],"deny":["write_file(*)","command(*)"]}}', ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]` |
| **Resume 模式参数数组** | 在上述 Write/Readonly 参数数组内加入 `'--resume', sessionId`，**必须完整重新透传** `--mcp-config`、`--strict-mcp-config`、`--model`、`--effort`、`--output-format json` 与全部权限/工具参数（`--permission-mode` / `--tools` / `--allowedTools`） | `['exec', 'resume', '--json', '-c', `sandbox_mode="${mode === 'write' ? 'workspace-write' : 'read-only'}"`, ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), ...codexMcpConfigArgs, '--', sessionId, prompt]`（**注意**：`codex exec resume` 不接受 `-s` 与 `-C`，依赖 `spawn({ cwd })` 与 `-c sandbox_mode=...`） | 在上述 Write/Readonly 参数数组内加入 `'--conversation', sessionId`，**完整重新透传** `--mode`、`--add-dir`、`--settings`（或 `--dangerously-skip-permissions`）、`--model`、`--effort`、`--output-format json` |
| **明确禁止参数** | `--bare`（跳过 OAuth/keychain）、`-c`/`--continue`、`--no-session-persistence`、`--worktree`、**禁止只读验证器用 `--permission-mode plan`**（实测拦截 MCP 工具调用） | `--last`、`--ephemeral`、`--worktree`、`--dangerously-bypass-approvals-and-sandbox`、**禁止向 `exec resume` 传 `-s`/`-C`** | `-c`/`--continue`、**禁止把 `--disable-slash-commands` 与 `--mode plan` 同时传入**（实测导致 `--mode plan` 静默失效） |

> **说明（`codexMcpConfigArgs` 构造细则）**：
> 以 TOML 字面量构造每个 `-c` 参数（通过 `JSON.stringify` 转义字符串，确保路径中空格/特殊字符安全）：
> - `-c`, `mcp_servers.x_swarm.command="node"`
> - `-c`, `mcp_servers.x_swarm.args=["<absPathToServerTs>"]`
> - `-c`, `mcp_servers.x_swarm.env={X_SWARM_DB_PATH="...",X_SWARM_SWARM_ID="...",X_SWARM_MEMBER_ID="...",X_SWARM_REPO_ROOT="..."}`
> - 对 `X_SWARM_TOOLS` 中每个 `<tool>`：`-c`, `mcp_servers.x_swarm.tools.<tool>.approval_mode="approve"`

### 2.4 JSON 输出格式与 `session_id` 提取规则（实测样本）

1. **`claude`（`--output-format json`，单条 JSON 对象）**：
   - 实测结构：`{"type":"result","subtype":"success","is_error":false,"result":"OK","session_id":"<uuid>","num_turns":1,"permission_denials":[],"usage":{...}}`
   - 提取规则：
     - `sessionId = parsed.session_id`（必须为非空字符串，否则抛 `DriverError`）
     - `text = typeof parsed.result === 'string' ? parsed.result : ''`
     - 失败判定：`exitCode !== 0 || parsed.is_error === true || parsed.subtype !== 'success'`

2. **`codex`（`--json`，多行 JSONL 事件流）**：
   - 实测结构：
     ```jsonl
     {"type":"thread.started","thread_id":"<uuidv7>"}
     {"type":"turn.started"}
     {"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK","phase":"final_answer"}}
     {"type":"turn.completed","usage":{...}}
     ```
   - 提取规则（逐行 `JSON.parse`，跳过空行，非合法 JSON 行直接报错不静默忽略）：
     - `sessionId`：首个 `ev.type === 'thread.started'` 的 `ev.thread_id`（必须非空）
     - `text`：最后一个 `ev.type === 'item.completed' && ev.item?.type === 'agent_message'` 的 `ev.item.text`（若存在多条优先取 `phase === 'final_answer'` 的最后一条，否则取最后一条 `agent_message`）
     - 失败判定：`exitCode !== 0` 或出现 `ev.type === 'error'` / `ev.type === 'turn.failed'` 或 `ev.item?.type === 'mcp_tool_call' && ev.item.status === 'failed'`（记录并上报错误明细）

3. **`agy`（`--output-format json`，单条 JSON 对象）**：
   - 实测结构：`{"conversation_id":"<uuid>","status":"SUCCESS","response":"OK\n","duration_seconds":4.9,"num_turns":1,"usage":{...}}`
   - 提取规则：
     - `sessionId = parsed.conversation_id`（必须为非空字符串）
     - `text = typeof parsed.response === 'string' ? parsed.response.trimEnd() : ''`
     - 失败判定：`exitCode !== 0 || parsed.status !== 'SUCCESS'`（报错透传 `parsed.error`）

---

## 3. 目录与文件清单

严格遵循复杂度预算：**核心业务源码 12 个 TS 文件**（目标 10~14 个）、预估 **1100~1450 行**（目标 800~1500 行，硬上限 2000 行）、核心调用链跳转 **≤ 3 层**。

```text
x-swarm/
├── package.json                 # ESM ("type":"module")，依赖仅 @modelcontextprotocol/sdk、zod、yaml；devDependencies 仅 typescript、@types/node
├── tsconfig.json                # strict: true, noEmit: true, erasableSyntaxOnly: true, moduleResolution: "NodeNext"
├── docs/
│   └── M1_SPEC.md               # 本规格文档
├── presets/
│   └── default.yaml             # 默认跨厂商编队模板（Coordinator: agy, Worker-A: claude, Worker-B: codex, Verifier: agy）
├── src/
│   ├── db/
│   │   ├── schema.sql           # 4 张表完整幂等 DDL（不计入核心 TS 行数预算）
│   │   └── board.ts             # [核心 1] SQLite WAL 打开、幂等建表、4 张表同步 CRUD、盲思 SQL 过滤与 3 轮熔断事务
│   ├── drivers/
│   │   ├── types.ts             # [核心 2] AgentDriver 统一接口、DriverName、DriverError 定义
│   │   ├── spawn.ts             # [核心 3] child_process.spawn 参数数组封装、stdout/stderr 分离、SIGTERM->SIGKILL 超时控制
│   │   ├── claude.ts            # [核心 4] Claude Code CLI 驱动（Write/Readonly/Resume + JSON 解析）
│   │   ├── codex.ts             # [核心 5] Codex CLI 驱动（exec/exec resume + -c MCP 注入 + JSONL 解析）
│   │   ├── agy.ts               # [核心 6] Antigravity CLI 驱动（隔离 runtime/.agents/mcp_config.json + --add-dir + JSON 解析）
│   │   └── index.ts             # [核心 7] 直接 switch (driver) 映射 getDriver()，严禁 Factory/Registry/BaseClass
│   ├── mcp/
│   │   ├── tools.ts             # [核心 8] 7 个 MCP 工具的 Zod Schema 与纯业务处理函数
│   │   └── server.ts            # [核心 9] x_swarm stdio MCP Server 入口（从环境变量绑定调用方身份）
│   └── orchestrator/
│       ├── preset.ts            # [核心 10] YAML Preset 读取与校验
│       ├── worktree.ts          # [核心 11] Git Worktree 4 个原子操作（创建、cwd 透传约定、相对基线 diff、强清理）
│       └── runner.ts            # [核心 12] 最小编排闭环（initSwarm、dispatchMember、dispatchBlindRound、resumeWithUserFeedback）
├── scripts/
│   └── smoke-test.ts            # 真实临时 Git 仓库 + 真实本地 SQLite + 真实三家 CLI 端到端冒烟验证脚本
└── tests/
    ├── board.test.ts            # SQLite 盲思隔离、3 轮熔断、switch_member 单元测试
    ├── worktree.test.ts         # 真实临时 Git 仓库并发 Worktree 隔离、diff、清理单元测试
    ├── drivers.test.ts          # 三家驱动参数矩阵、禁用项、JSON/JSONL 解析、超时强杀单元测试
    └── mcp-tools.test.ts        # 真实 stdio 子进程 MCP 7 工具端到端协议测试
```

> **调用链深度核查（全部 ≤ 3 层）**：
> - 派单链路：`runner.ts` -> `drivers/<cli>.ts` -> `drivers/spawn.ts`（3 层）
> - MCP 调用链路：`mcp/server.ts` -> `mcp/tools.ts` -> `db/board.ts` 或 `orchestrator/worktree.ts`（3 层）
> - Worktree 链路：`runner.ts` -> `orchestrator/worktree.ts` -> `drivers/spawn.ts`（3 层）

### 3.1 `presets/default.yaml` 契约示例

```yaml
name: default-cross-vendor
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    effort: medium
    mode: readonly
  - member_id: worker-a
    role: worker
    driver: claude
    effort: low
    mode: write
  - member_id: worker-b
    role: worker
    driver: codex
    effort: low
    mode: write
  - member_id: verifier
    role: verifier
    driver: agy
    effort: medium
    mode: readonly
```

校验规则：`member_id` 必须匹配 `/^[a-z0-9][a-z0-9_-]{0,31}$/` 且在编队内唯一；必须至少包含 1 个 `coordinator`；`role === 'verifier'` 强制要求 `mode === 'readonly'`。

---

## 4. SQLite 表结构（DDL）

- **数据目录**：`<repoRoot>/.x-swarm/`
- **数据库路径**：`<repoRoot>/.x-swarm/board.db`
- **连接初始化 PRAGMA**（每次 `openBoardDb()` 必执行）：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;
  ```
- **驱动**：直接使用 Node v25.9.0 内置 `node:sqlite`（`DatabaseSync`），同步执行幂等 `src/db/schema.sql`，禁止 ORM 与 Migration Runner。

### 4.1 完整 `src/db/schema.sql`

```sql
CREATE TABLE IF NOT EXISTS swarms (
  id             TEXT PRIMARY KEY,
  goal           TEXT NOT NULL,
  preset_name    TEXT NOT NULL,
  repo_root      TEXT NOT NULL,
  base_commit    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ACTIVE'
                 CHECK (status IN ('ACTIVE', 'COMPLETED', 'HALTED', 'FAILED')),
  halted_reason  TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS members (
  swarm_id       TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  member_id      TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'verifier')),
  driver         TEXT NOT NULL CHECK (driver IN ('agy', 'claude', 'codex')),
  model          TEXT,
  effort         TEXT CHECK (effort IS NULL OR effort IN ('none', 'low', 'medium', 'high', 'xhigh', 'max')),
  mode           TEXT NOT NULL CHECK (mode IN ('write', 'readonly')),
  status         TEXT NOT NULL DEFAULT 'waiting'
                 CHECK (status IN ('waiting', 'working', 'stopped', 'error')),
  session_id     TEXT,
  worktree_path  TEXT,
  branch_name    TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (swarm_id, member_id)
);

CREATE TABLE IF NOT EXISTS board_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id       TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  sender_id      TEXT NOT NULL,
  target_id      TEXT,
  event_type     TEXT NOT NULL CHECK (event_type IN (
                   'message',
                   'blind_draft',
                   'blind_revealed',
                   'user_feedback',
                   'verdict_cast',
                   'member_switched',
                   'swarm_halted'
                 )),
  stage          TEXT NOT NULL DEFAULT 'default',
  round          INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  blind_group    TEXT,
  blind_locked   INTEGER NOT NULL DEFAULT 0 CHECK (blind_locked IN (0, 1)),
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (event_type != 'blind_draft' OR blind_group IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS audit_verdicts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id         TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  stage            TEXT NOT NULL,
  round            INTEGER NOT NULL CHECK (round >= 1),
  reviewer_id      TEXT NOT NULL,
  target_member_id TEXT NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('ACCEPT_FIX', 'REJECT_OVERENGINEERING', 'APPROVE')),
  reason           TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  finding_ref      TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_board_events_swarm_seq
  ON board_events (swarm_id, id);

CREATE INDEX IF NOT EXISTS idx_board_events_blind_group
  ON board_events (swarm_id, blind_group, blind_locked);

CREATE UNIQUE INDEX IF NOT EXISTS uq_blind_draft_member
  ON board_events (swarm_id, blind_group, sender_id)
  WHERE event_type = 'blind_draft';

CREATE INDEX IF NOT EXISTS idx_audit_verdicts_stage_round
  ON audit_verdicts (swarm_id, stage, round);
```

---

## 5. 核心接口契约

### 5.1 统一 `AgentDriver` 接口（`src/drivers/types.ts`）

```ts
export type DriverName = 'agy' | 'claude' | 'codex';
export type DriverMode = 'write' | 'readonly';
export type EffortLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface McpBinding {
  serverScriptPath: string; // 绝对路径，指向 src/mcp/server.ts
  dbPath: string;           // <repoRoot>/.x-swarm/board.db
  swarmId: string;
  memberId: string;
  repoRoot: string;
  runtimeDir: string;       // <repoRoot>/.x-swarm/runtime/<member_id>
}

export interface AgentRunRequest {
  prompt: string;
  mode: DriverMode;
  targetDir: string;        // Write 为 worktreePath，Readonly 为 repoRoot
  model?: string | null;
  effort?: EffortLevel | null;
  resumeSessionId?: string | null;
  timeoutMs?: number;       // 默认 180_000 ms
  mcp: McpBinding;
}

export interface AgentRunResult {
  driver: DriverName;
  sessionId: string;        // claude: session_id; codex: thread_id; agy: conversation_id
  text: string;             // 最终回复纯文本
  rawStdout: string;
  rawStderr: string;
  exitCode: number;
  durationMs: number;
}

export interface AgentDriver {
  readonly name: DriverName;
  buildArgs(req: AgentRunRequest): { args: string[]; spawnCwd: string };
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}
```

- **驱动映射（`src/drivers/index.ts`）**：仅导出一个函数 `getDriver(name: DriverName): AgentDriver`，内部直接 `switch (name)` 返回 `claudeDriver` / `codexDriver` / `agyDriver` 常量对象，严禁继承树、注册表或工厂类。
- **排错诊断（`DriverError`）**：所有非 0 退出、超时或 JSON/JSONL 解析失败均抛出 `DriverError`，`message` 必须在一行内清晰标出 `[x-swarm:<driver>] exit=<code|TIMEOUT> cwd=<cwd> args=<redactedArgs> stderr=<tail>`，确保开发者一眼定位故障驱动与命令。

### 5.2 `src/orchestrator/worktree.ts` 行为规范

严格锁死为 **4 个原子操作**（严禁自动 `rebase`、冲突解决或 `git stash`）：

| 函数签名 | 原子职责与边界 |
| --- | --- |
| `createWorktree(repoRoot, swarmId, memberId, baseCommit)` | 校验 `memberId` 合法正则 `/^[a-z0-9][a-z0-9_-]{0,31}$/`；创建目录 `<repoRoot>/.x-swarm/wt/`；执行 `git -C <repoRoot> worktree add -b x-swarm/<swarmId>/<memberId> <wtPath> <baseCommit>`；返回 `{ worktreePath, branchName, baseCommit }`。 |
| `resolveMemberTargetDir(member, repoRoot)` | Write 模式 Worker 必须返回其隔离 `member.worktree_path`（缺失直接抛错）；Readonly 角色返回 `repoRoot`。由驱动作为 `cwd`（`claude`/`codex`）或 `--add-dir`（`agy`）透传。 |
| `getWorktreeDiff(worktreePath, baseCommit, maxBytes = 65536)` | 1) 执行 `git -C <worktreePath> diff <baseCommit>` 捕获相对基线的全部已提交与未提交变更；2) 执行 `git -C <worktreePath> status --porcelain --untracked-files=all` 提取未跟踪文件列表（不修改索引）；3) 超出 `maxBytes` 时按 UTF-8 字节安全截断并标记 `truncated: true`。返回 `{ diff, untrackedFiles, truncated, totalBytes }`。 |
| `cleanupWorktree(repoRoot, worktreePath, branchName)` | 异常安全强清理（需置于调用方 `try/finally`）：1) 若目录已注册为 worktree 则执行 `git -C <repoRoot> worktree remove --force <worktreePath>`；2) 执行 `git -C <repoRoot> worktree prune`；3) 若分支存在则执行 `git -C <repoRoot> branch -D <branchName>`；4) 若残留物理目录则 `rmSync(worktreePath, { recursive: true, force: true })`。 |

### 5.3 `x_swarm` MCP Server 7 个核心工具 Schema

> **身份强绑定**：所有工具调用方身份 `(swarm_id, caller_id)` 一律取自 MCP Server 进程启动时绑定的环境变量 `X_SWARM_SWARM_ID` / `X_SWARM_MEMBER_ID`（单测直调 `tools.ts` 时由 `ToolContext` 注入），**绝不信任模型在工具入参中自报身份**。
> 所有工具成功时返回 `{ content: [{ type: 'text', text: JSON.stringify(result) }] }`；权限/业务/熔断拒绝时返回 `{ isError: true, content: [{ type: 'text', text: JSON.stringify({ error, code, details }) }] }`。

| # | 工具名 | 入参 Schema（Zod） | 返回值 JSON Schema | 权限与状态守卫 |
| --- | --- | --- | --- | --- |
| 1 | `board_read` | `{ after_id?: int >= 0 (default 0), limit?: int 1..200 (default 50), stage?: string, event_type?: string }` | `{ swarm_id: string, swarm_status: string, caller_id: string, events: BoardEvent[], next_after_id: number }` | 任何已登记成员可读（即使 `HALTED` 也允许只读复盘）；SQL 层强过滤 `blind_locked = 0 OR sender_id = caller_id`。 |
| 2 | `board_post` | `{ content: string (min 1), target_id?: string, stage?: string (default 'default'), round?: int >= 1 (default 1), metadata?: object }` | `{ event_id: number, swarm_id: string, sender_id: string, target_id: string \| null, stage: string, round: number, created_at: string }` | `swarms.status === 'HALTED'` 时拒绝（`code: 'SWARM_HALTED'`）。 |
| 3 | `blind_submit` | `{ blind_group: string (min 1), content: string (min 1), stage?: string (default 'blind'), round?: int >= 1 (default 1), metadata?: object }` | `{ event_id: number, blind_group: string, sender_id: string, blind_locked: 1, created_at: string }` | `swarms.status === 'HALTED'` 时拒绝；写入 `event_type='blind_draft', blind_locked=1`；同 `(swarm_id, blind_group, caller_id)` 重复提交由唯一索引拒绝（`code: 'BLIND_DUPLICATE'`）。 |
| 4 | `blind_reveal` | `{ blind_group: string (min 1), expected_members: string[] (min 1, unique) }` | 成功：`{ revealed: true, blind_group: string, unlocked_count: number, revealed_events: BoardEvent[] }`；未交齐（`isError: true`）：`{ error: string, code: 'BLIND_INCOMPLETE', details: { blind_group, missing_members: string[] } }` | **仅 `role === 'coordinator'` 可调**（`code: 'FORBIDDEN_ROLE'`）；`HALTED` 时拒绝；在 `BEGIN IMMEDIATE` 事务内校验 `expected_members` 全部已交齐后才原子置 `blind_locked = 0` 并追加 `blind_revealed` 事件。 |
| 5 | `cast_verdict` | `{ stage: string (min 1), round: int >= 1, target_member_id: string (min 1), verdict: 'ACCEPT_FIX' \| 'REJECT_OVERENGINEERING' \| 'APPROVE', reason: string (trim min 1), finding_ref?: string }` | `{ verdict_id: number, stage: string, round: number, verdict: string, reason: string, unconverged_rounds: number, swarm_status: 'ACTIVE' \| 'HALTED', halted: boolean, halted_reason: string \| null }` | **仅 `role IN ('verifier', 'coordinator')` 可调**；`HALTED` 时拒绝；在 `BEGIN IMMEDIATE` 事务内落库 `audit_verdicts` + 追加 `verdict_cast` 事件；若 `verdict === 'ACCEPT_FIX'` 且该 `(swarm_id, stage)` 不重复 `ACCEPT_FIX` 轮次 `>= 3`，原子将 `swarms.status` 置为 `'HALTED'` 并追加 `swarm_halted` 事件。 |
| 6 | `get_worktree_diff` | `{ member_id: string (min 1), max_bytes?: int 1024..262144 (default 65536) }` | `{ member_id: string, branch_name: string, base_commit: string, diff: string, untracked_files: string[], truncated: boolean, total_bytes: number }` | 校验 `member_id` 属于当前 `swarm_id` 且已绑定 `worktree_path`（无 worktree 报错 `code: 'NO_WORKTREE'`）；`HALTED` 时仍允许只读查看 diff。 |
| 7 | `switch_member` | `{ member_id: string (min 1), driver: 'agy' \| 'claude' \| 'codex', model?: string \| null, effort?: EffortLevel \| null }` | `{ member_id: string, previous_driver: DriverName, driver: DriverName, model: string \| null, effort: EffortLevel \| null, session_cleared: boolean, updated_at: string }` | **仅 `role === 'coordinator'` 可调**；`HALTED` 时拒绝；若目标成员当前 `status === 'working'` 拒绝（`code: 'MEMBER_BUSY'`）；跨厂商切换（`driver` 变更）必须清空 `session_id = NULL`（`session_cleared: true`），同厂商仅改 `model`/`effort` 保留 `session_id`；追加 `member_switched` 事件。 |

---

## 6. 4 条代码级硬约束

### 硬约束 1：双线盲思 SQL 级物理隔离

- **写入锁定**：`blind_submit` 强制写入 `event_type = 'blind_draft'` 与 `blind_locked = 1`，且由部分唯一索引 `uq_blind_draft_member` 保证同一成员在同组内不可重复提交以伪造“交齐”。
- **查询物理过滤**：`board_read` 的核心 SQL 必须写死过滤条件：
  ```sql
  SELECT id, swarm_id, sender_id, target_id, event_type, stage, round,
         blind_group, blind_locked, payload_json, created_at
  FROM board_events
  WHERE swarm_id = ?
    AND id > ?
    AND (blind_locked = 0 OR sender_id = ?)
    /* 可选 stage / event_type 附加条件 */
  ORDER BY id ASC
  LIMIT ?
  ```
  未解锁前，除提交者本人外（含其他盲思成员乃至 Coordinator），SQLite 查询层根本不会返回其他人的 `blind_draft` 记录。
- **原子开牌**：仅 Coordinator 可在所有 `expected_members` 均已提交后，经 `BEGIN IMMEDIATE` 事务一次性把该 `blind_group` 的 `blind_locked` 翻转为 `0` 并写入 `blind_revealed` 事件；若缺少任一成员则整体回滚且返回 `BLIND_INCOMPLETE`。

### 硬约束 2：携带原话精准续聊

- 编排器提供 `resumeWithUserFeedback(db, swarmId, memberIds, summary, userVerbatim, opts)`：
  1. 先向 `board_events` 追加 `event_type = 'user_feedback'`、`sender_id = 'user'` 事件，完整记录 `{ summary, user_verbatim: userVerbatim, target_members: memberIds }`。
  2. 对每个目标 `member_id` 读取 `members.session_id`：若为 `NULL`（或空串）直接抛错，**禁止静默降级为新会话、禁止使用 `--continue` 或 `--last`**。
  3. 构造标准续聊提示词，严格保留用户原话字面内容（禁止改写/摘要替换）：
     ```text
     【上轮汇总结论】
     <summary>

     【用户原话（请逐字核对响应）】
     <userVerbatim>
     ```
  4. 调用当前驱动的 `run({ ..., resumeSessionId: member.session_id, prompt })`，确保 `claude --resume` 重新透传全量配置与权限参数、`codex exec resume` 重新透传 `-c sandbox_mode=...` 与全部 `-c mcp_servers.x_swarm.*` 参数、`agy --conversation` 重新透传 `--mode`/`--add-dir`/`--settings`。
  5. 仅当通过 `switch_member` 切换了不同厂商驱动时清空旧 `session_id`（后续由新驱动基于 `board_read` 冷启动），防止跨厂商无效 `session_id` 污染。

### 硬约束 3：跨厂商 Git Worktree 并发隔离

- 所有 `mode === 'write'` 的 Worker 在首次派单前必须由 `worktree.ts` 在 `<repoRoot>/.x-swarm/wt/<member_id>` 上从 `swarms.base_commit` 签出独立分支 `x-swarm/<swarm_id>/<member_id>`。
- 不同厂商（如 `claude` 与 `codex`，或 `agy`）并行写代码时，各自仅操作自己的隔离 Worktree，主工作区保持零脏文件。
- 无论 Worker 正常完成、非 0 退出还是超时强杀，编排器与测试脚本都必须在 `finally` 路径调用 `cleanupWorktree`，保证退出后 `git worktree list` 与 `git branch --list 'x-swarm/*'` 零残留。

### 硬约束 4：防过度设计裁决与 3 轮熔断

- 每次审查裁决必须经 `cast_verdict` 落盘，显式标注 `ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `APPROVE` 并强制携带非空 `reason`（Zod + SQLite `CHECK (length(trim(reason)) > 0)` 双重校验）。
- `REJECT_OVERENGINEERING` 用于显式驳回过度防御/越界建议，不计入未收敛轮次。
- 在单个 `BEGIN IMMEDIATE` 事务中，当同一 `(swarm_id, stage)` 的 `ACCEPT_FIX` 不同轮次数（`COUNT(DISTINCT round)`）达到 **3** 时：
  1. 自动更新 `swarms.status = 'HALTED'` 并写入 `halted_reason`；
  2. 追加 `event_type = 'swarm_halted'` 事件；
  3. 此后 `runner.ts` 中所有派单入口（`dispatchMember`、`dispatchBlindRound`、`resumeWithUserFeedback`）以及 `board_post` / `blind_submit` / `blind_reveal` / `cast_verdict` / `switch_member` 均在任何子进程启动前**立即阻断**（抛 `SwarmHaltedError` / 返回 `SWARM_HALTED`），真正实现零 Token 停单。

---

## 7. Explicit Non-Goals（防过度设计红线）

> **同步说明（v0.4.0+）**：下表第 **1** 条（仅限 M1 阶段范围，M2/M3/v0.4.0 已正式落地）与第 **6** 条（M1 阶段性 10–14 文件 / 2,000 行预算）为历史阶段门槛，已由顶部 **§0** 演进基线取代；第 **2、3、4、5、7** 条作为内核永久工程纪律持续生效。

以下 7 条为 M1 阶段原始红线：

1. **严禁越界到 M2 / M3**：不做 HTTP/WS/SSE、Sidecar Web 看板、TUI 仪表盘；不写 `plugin.json`、`sidecar.json`、`SKILL.md`、`hooks/`、`rules/`，也不改用户全局 `~/.claude.json`、`~/.codex/config.toml` 或 `~/.gemini/config/mcp_config.json`（M1 仅生成临时 MCP 配置文件供测试传入）。
2. **严禁空抽象**：不写 DI 容器、插件注册表、事件总线继承树；3 个驱动直接用 `switch (driver)` 映射，禁止 `DriverFactory + DriverRegistry + BaseAbstractDriver` 三层继承；不引入 ORM / Migration Runner / `StorageAdapter`，直接执行幂等 `schema.sql` + 同步 SQL 函数。
3. **严禁进程与容错过度防御**：不写指数退避重试、断路器、常驻 Daemon、进程池或凭证托管；子进程只需 `spawn` + 超时 `SIGTERM`（兜底 `SIGKILL`）+ `stderr` 透传；不引入 `chokidar` 文件监听，热切换只靠 `switch_member` 改 SQLite。
4. **严禁过度设计 Git Worktree**：不做自动 `rebase`、冲突修复或 `git stash`；职责锁死为新建隔离 worktree、传入 `cwd`（及 `agy` 的 `--add-dir`）、提取相对基线 `git diff`、清理 worktree 与临时分支 4 个原子操作。
5. **零多余依赖与零造假**：除 MCP SDK（含其必需的 `zod`）、SQLite 驱动（优先用 Node v25 原生 `node:sqlite`，零 C++ 编译依赖）、YAML 解析及必要测试工具（Node 原生 `node:test` + `typescript`/`@types/node`）外不引额外库；禁止 `try/catch` 静默吞错；单元测试和 `smoke-test.ts` 必须使用真实本地 SQLite 与真实临时 Git 仓库。
6. **定量复杂度预算**：核心业务源码（不含测试与 `schema.sql`）控制在 **10~14 个文件**、目标 **800~1500 行**（超 2000 行必剪枝）；单条核心调用链跳转不超过 **3 层**。
7. **严禁踩中本机三家 CLI 实测陷阱（探测补充红线）**：
   - `claude 2.1.346`：严禁 `--bare`、严禁对需要调用 MCP 的只读角色用 `--permission-mode plan`（实测拦截 MCP 工具）、严禁 `-c/--continue` / `--no-session-persistence` / `--worktree`、严禁将 `stderr` 混入 `stdout`。
   - `codex 0.177.4`：严禁 `--last`、`--ephemeral`、`--worktree`、`--dangerously-bypass-approvals-and-sandbox`；严禁给 `codex exec resume` 传 `-s`/`-C`；严禁漏传全部 7 个工具的 `-c mcp_servers.x_swarm.tools.<tool>.approval_mode="approve"`。
   - `agy 1.5.30`：严禁 `-c/--continue`；严禁把 `--disable-slash-commands` 与 `--mode plan` 同时传入；严禁把临时 `.agents/mcp_config.json` 直接写进用户 Git 仓库或 Worker Worktree 根目录（必须写进 `.x-swarm/runtime/<member_id>/.agents/mcp_config.json` + `--add-dir`）。

---

## 8. M1 验收用例

所有测试严禁 Mock SQLite 或 Git 操作，均在真实临时目录与真实本地 SQLite 中执行，并在结束时断言无残留 Worktree、无残留 `x-swarm/*` 分支、无残留孤儿进程。

### 8.1 单元测试清单（`node --test tests/*.test.ts`）

| 测试文件 | 必测用例 | 验证目标 |
| --- | --- | --- |
| `tests/board.test.ts` | 1. 幂等初始化 + `PRAGMA journal_mode` 为 `wal`、`busy_timeout = 5000`、`foreign_keys = 1`<br>2. 盲思 SQL 物理隔离：A/B 提交 `blind_draft` 后，A 读不到 B、B 读不到 A、Coordinator 也读不到；A 重复提交被唯一索引拒绝；缺少 B 时 `blind_reveal` 失败回滚且 `blind_locked` 仍为 1；非 Coordinator 调 `blind_reveal` 被拒；交齐后 Coordinator `blind_reveal` 原子解锁并写入 `blind_revealed`<br>3. `cast_verdict` 校验：空 `reason` 被拒；非 verifier/coordinator 被拒；`REJECT_OVERENGINEERING` 多次不触发熔断；同一 `stage` 第 1/2 轮 `ACCEPT_FIX` 保持 `ACTIVE`，第 3 轮 `ACCEPT_FIX` 原子置 `HALTED` 并写入 `swarm_halted`；`HALTED` 后再调 `board_post` / `blind_submit` / `cast_verdict` / `switch_member` 全部拒绝，但 `board_read` 仍可读；不同 `stage` 轮次独立计数<br>4. `switch_member`：同驱动换 `model`/`effort` 保留 `session_id`；跨驱动切换自动清空 `session_id`；目标成员 `status='working'` 时拒绝切换 | 数据库契约 + 硬约束 #1、#4 |
| `tests/worktree.test.ts` | 1. 在真实临时 Git 仓库中并发创建 `worker-a` 与 `worker-b` 两个隔离 Worktree，验证分支名 `x-swarm/<swarm>/<member>` 与基线 `base_commit` 一致<br>2. 分别在两个 Worktree 修改/新增不同文件（含已提交变更、未提交变更、未跟踪文件），验证两 Worktree 互不可见且主仓库 `git status --porcelain` 为空<br>3. 验证 `getWorktreeDiff` 准确返回相对 `base_commit` 的 diff、`untracked_files` 及 `max_bytes` 字节截断标志<br>4. 验证含脏文件的 Worktree 调用 `cleanupWorktree` 后目录、worktree 注册记录与分支全部清除；非法 `member_id`（如 `../escape`）被拒绝 | 硬约束 #3 |
| `tests/drivers.test.ts` | 1. 参数矩阵断言：`claude` / `codex` / `agy` 在 Write / Readonly / Resume 三模式下的参数数组 100% 匹配第 2.3 节契约，且断言所有禁用参数绝不出现；断言 `-` 开头 prompt 前存在 `--`<br>2. `claude` / `agy` JSON 解析与 `codex` JSONL 解析（含正常、多条 `agent_message`、缺失 `session_id`、`is_error: true`、`status: 'ERROR'`、非合法 JSON、非 0 退出码）<br>3. `spawn.ts` 实测超时强杀：拉起忽略 `SIGTERM` 的真实 Node 子进程，验证超时后先发 `SIGTERM` 并在宽限后经 `SIGKILL` 杀净，抛出带完整排错信息的 `DriverError` | 第 2 节 CLI 契约 + 进程安全 |
| `tests/mcp-tools.test.ts` | 使用 `@modelcontextprotocol/sdk` 客户端通过真实 `StdioClientTransport` 同时拉起 3 个 `src/mcp/server.ts` 进程（分别绑定 `coordinator`、`worker-a`、`worker-b` 环境变量），共用同一本地 WAL SQLite 文件，端到端调通全部 7 个工具并验证跨进程并发盲思物理隔离、热切换、`get_worktree_diff` 与 3 轮熔断 | MCP 协议契约 + WAL 并发隔离 |

### 8.2 端到端冒烟验证（`node scripts/smoke-test.ts`）

在真实临时 Git 仓库（`mkdtempSync('/tmp/x-swarm-smoke-')`）+ 真实 `.x-swarm/board.db` + 真实本机 `agy` / `claude` / `codex` CLI 中依次执行以下 7 步（全程包裹 `try/finally` 确保清理）：

1. **环境初始化**：在临时目录执行 `git init` 与初始 commit，调用 `initSwarm` 加载 `presets/default.yaml`（`coordinator: agy`、`worker-a: claude`、`worker-b: codex`、`verifier: agy`）。
2. **双线盲思 + SQL 物理隔离实跑**：并行调起 `worker-a`（`claude` Readonly）与 `worker-b`（`codex` Readonly）通过真实 `x_swarm` MCP 调用 `blind_submit` 写入各自方案（含各自唯一秘钥词）并紧接调用 `board_read`；验证未开牌前双方均读不到对方秘钥词，随后由 Coordinator 执行 `blind_reveal` 解锁并验证双方草稿全部可见。
3. **跨厂商 Git Worktree 并行隔离实跑**：并行在 `.x-swarm/wt/worker-a` 调起 `claude`（Write）创建 `alpha.txt`，在 `.x-swarm/wt/worker-b` 调起 `codex`（Write）创建 `beta.txt`；调用 `get_worktree_diff` 校验两个 Worktree 各自仅含自己的文件，且主仓库工作区完全干净。
4. **热切换 `switch_member` 实跑**：通过 `switch_member` 将 `worker-b` 从 `codex` 热切换为 `agy`，校验 SQLite 中 `driver='agy'` 且 `session_id IS NULL`，再次派单验证由 `agy` 接管执行并生成新 `conversation_id`。
5. **携带原话精准续聊实跑**：记录 `worker-a`（`claude`）首轮 `session_id`，调用 `resumeWithUserFeedback` 写入 `user_feedback` 并传入含唯一验证码的用户原话；验证 `claude --resume` 复用同一 `session_id`、MCP 仍可正常调用且回复体现对上轮上下文与用户原话的承接。
6. **防过度设计裁决与 3 轮熔断实跑**：由 `verifier` 依次对 `stage='m1-review'` 投出 `REJECT_OVERENGINEERING`（断言未熔断）及第 1/2/3 轮 `ACCEPT_FIX`（断言第 3 轮后 `swarms.status === 'HALTED'`）；继续尝试 `dispatchMember` 断言直接抛出 `SwarmHaltedError` 且不拉起任何外部 CLI。
7. **干净收尾断言**：执行 `cleanupSwarmWorktrees` 并清理 `.x-swarm/runtime/`，断言 `git worktree list --porcelain` 仅剩主仓库、`git branch --list 'x-swarm/*'` 为空，最后删除临时测试仓库目录。

### 8.3 类型检查命令

- `npx tsc --noEmit`：0 错误。
- `node --test tests/*.test.ts`：全部通过，0 skip。
- `node scripts/smoke-test.ts`：7 步端到端全部通过，退出码 0，零残留。
