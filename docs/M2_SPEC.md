# x-swarm M2 工程规格说明书（Antigravity 原生插件封装 + `/xswarm` 强控流程 · 已同步 v0.4.0+ 演进）

> **状态**：`v0.2.0-m2` 历史交付基线（已归档）· **已于 2026-12-16 同步 `v0.4.0+` 当前生效基线**
> **前置基线**：M1 最小可运行内核已合并至 `main`（当时 12 个核心 TS 文件、869 行）
> **原始本机实测基线**（2026-12-13 ~ 2026-12-14）：
> - `agy`: `1.5.30`（现 `1.5.31`），已安装桌面端 `/Applications/Antigravity.app`
> - `node`: `v25.9.0`（原生 TS 类型剥离、内置 `node:sqlite` `DatabaseSync`、内置 `node:test`）
> - `claude`: `2.1.346`（现 `2.1.348`），`codex`: `0.177.4`（现 `0.178.0`），`git`: `2.54.0`

---

## 0. v0.4.0+ 演进同步说明（当前生效基线）

下文 §1–§9 保留 `v0.2.0-m2` 初始设计记录；自 `v0.4.0` 与零依赖打包起，插件层已完成以下**有意演进**，后续迭代与审查请以本节为准：

### 已被 v0.4.0+ 演进取代的早期条款
1. **短命令副本已退场**：新版 Antigravity 已直接把插件内 `skills/xswarm/SKILL.md` 暴露为 `/xswarm`，`scripts/install-plugin.mjs` 不再创建 `~/.gemini/config/skills/xswarm/SKILL.md` 重复副本，仅在安装/卸载时自动清理历史残留托管副本。
2. **官方零依赖一键安装**：支持 `agy plugin install <url>` 直接安装运行（零 `node_modules`），`scripts/install-plugin.mjs` 保留作为本地源码开发同步/软链挂载工具。
3. **主控 MCP 工具集扩展至 16 个**：新增 `add_member`、`remove_member`、`swarm_wake_mentions`；`swarm_init` 支持 `dynamic`/`members` 动态建队；`swarm_dispatch` 支持 `target_member_id`（V2 验证器定向测试）与 `wake_mentions`（`@mention` 唤醒续聊）；`dispatchCoordinator` 支持一次性运行令牌 `X_SWARM_COORDINATOR_RUN_TOKEN`，允许外部主控回合内完成 `swarm_finish` 自收尾。
4. **M2 阶段性增量预算已归档**：原“不改 M1 内核、新增 300–600 行”仅适用于 `v0.2.0-m2` 验收，已随 v0.4.0 架构扩展更新。

### 持续生效的永久硬约束（严禁违背）
- **§1.2 #4 `@mention` 代码块免匹配红线持续严格生效**：`extractMentions` 等任何从正文提取 `@member_id` 的逻辑，必须先剥离围栏代码块与行内反引号。
- **`disable-model-invocation: true` + `rules/gatekeeper.md`（`trigger: model_decision`）** 防普通对话误触发。
- **Stop Hook 零依赖扁平脚本**：退出码恒为 `0`，`stdout` 仅单行 protojson，非目标目录零误拦零写入，无 WAL 闭库走 `?immutable=1`，连续 3 次拦截自动熔断放行。
- **插件清单严格合规**：`agy plugin validate . --strict --json` 0 error / 0 warning / 0 note；安装器绝不触碰用户全局 CLI 配置与内置插件目录。

---

## 1. M1 现有接口盘点与最小补丁边界

### 1.1 M1 现状基线

| 维度 | 现状实测值 | 源文件 |
| --- | --- | --- |
| **MCP 启动命令** | `node <repoRoot>/src/mcp/server.ts`（无构建步骤，Node v25 原生执行 `.ts`，`tsconfig.json` 为 `noEmit: true`） | `package.json`, `src/mcp/server.ts` |
| **构建产物路径** | 无 `dist/` 目录；直接源码执行，依赖仅 `@modelcontextprotocol/sdk`、`yaml`、`zod` | `package.json`, `tsconfig.json` |
| **SQLite 数据文件** | `<repoRoot>/.x-swarm/board.db`（WAL 模式，`busy_timeout=5000`，`foreign_keys=ON`） | `src/db/board.ts` |
| **4 张表真实结构** | `swarms`（`status IN ('ACTIVE','COMPLETED','HALTED','FAILED')`）、`members`（`role IN ('coordinator','worker','verifier')`、`driver IN ('agy','claude','codex')`、`mode IN ('write','readonly')`）、`board_events`（`blind_locked IN (0,1)`）、`audit_verdicts`（`verdict IN ('ACCEPT_FIX','REJECT_OVERENGINEERING','APPROVE')`） | `src/db/schema.sql` |
| **现有 7 个 MCP 工具** | `board_read`、`board_post`、`blind_submit`、`blind_reveal`、`cast_verdict`、`get_worktree_diff`、`switch_member` | `src/mcp/tools.ts` |
| **现有预设文件** | `presets/default.yaml`（`coordinator`/`worker-a`/`worker-b`/`verifier`） | `presets/default.yaml` |
| **子进程身份绑定** | `src/mcp/server.ts` 启动时强校验 4 个环境变量（`X_SWARM_DB_PATH`、`X_SWARM_SWARM_ID`、`X_SWARM_MEMBER_ID`、`X_SWARM_REPO_ROOT`），缺失直接抛错退出 | `src/mcp/server.ts` |

### 1.2 M2 挂载所需的 M1 最小接口补充清单（严守 Non-Goal #4）

M2 **不重构** `src/db`、`src/drivers`、`src/orchestrator` 既有逻辑，仅列出 4 项经盘点确认的最小、向后兼容改动与核查结论：

1. **`src/mcp/server.ts` 增加 `--coordinator` 无状态启动模式（约 +100 行）**：
   - **原因**：实测 Antigravity 插件启动 `mcp_config.json` 中的 stdio 服务时处于全局会话初始化期，既没有 `X_SWARM_SWARM_ID` 也没有业务仓库 `cwd`（进程 `cwd` 为插件目录）。若直接挂载 M1 默认模式，`server.ts` 会因缺少 4 个环境变量立即崩溃。
   - **最小改动**：不传 `--coordinator` 时 100% 走 M1 原有环境变量强绑定路径（Worker/Verifier 子进程身份不可伪造边界零改动）；传入 `--coordinator` 时以固定 `callerId = 'coordinator'` 暴露主控工具（每次调用显式接收 `repo_root` 与可选 `swarm_id`），直接复用 `src/mcp/tools.ts` 与 `src/orchestrator/runner.ts`。
2. **`audit_verdicts.verdict` 增加 `'DEFER'` 枚举值（3 处各改 1 行）**：
   - **原因**：M1 `schema.sql`、`board.ts`、`tools.ts` 当前仅允许 `'ACCEPT_FIX' | 'REJECT_OVERENGINEERING' | 'APPROVE'`；Gatekeeper 裁决需要记录 `'DEFER'`（确认属实但延后至后续迭代处理，不计入 3 轮未收敛熔断计数，仍强制非空 `reason`）。
   - **最小改动**：仅在 `src/db/schema.sql`（CHECK 约束）、`src/db/board.ts`（TS 类型）、`src/mcp/tools.ts`（`z.enum`）各追加 `'DEFER'`，不改表结构列名，零迁移。
3. **`board_read` / `board_post` 防撑爆上下文兜底（约 +20 行，完全向后兼容）**：
   - **现状核查**：M1 `board_read` 默认 `limit=50`（上限 `200`）且无总字节截断；`board_post` / `blind_submit` 的 `content` 无长度上限。
   - **最小补丁**（仅改 `src/mcp/tools.ts` 与 `src/db/board.ts`）：
     - `board_read`：默认 `limit` 调整为 `20`（仍接受显式 `1..200`，与 M1 全量测试兼容）；新增可选参数 `max_bytes?: int`（默认 `32768`，范围 `1024..262144`）。按事件顺序累计 UTF-8 字节预算，超出时在事件边界停止并附加 `truncated: true`（未超限时 `truncated: false`）与精确续读游标 `next_after_id`（若单条事件自身已超 `max_bytes`，至少返回该条并截断其 `payload_json` 预览以避免死锁）。
     - `board_post` / `blind_submit`：校验 `Buffer.byteLength(content, 'utf8') <= 65536`（64 KiB），超限时返回 `INVALID_ARGUMENT`，提示写入工作区文件后在消息板贴路径与摘要。
4. **`@mention` 解析跳过代码区核查结论（无需改 M1）**：
   - **现状核查**：已全仓检索 `src/`，M1 **不存在**基于自由文本 `@mention` 的解析/唤醒逻辑，所有定向通信均依赖结构化字段 `board_post.target_id` 与显式 `dispatchMember(memberId)`，**天然免疫代码 Diff、TS/Python 装饰器与 JSDoc 中的 `@xxx` 误唤醒**。
   - **防回归约定**：M2 继续坚持结构化 `target_id` 路由；若后续任何脚本/辅助函数需要从 Markdown 正文提取 `@member_id`，必须先用 5~10 行纯函数剥离围栏代码块（`` ```[\s\S]*?``` ``）与行内反引号（`` `[^`]*` ``）后再匹配，禁止对原文直接正则扫描。

---

## 2. 本机 Antigravity 插件与 Hook 协议实测报告

以下全部结论均来自对本机 `agy 1.5.30`、`<HOME>/.gemini/` 目录、`agy plugin validate --strict --json` 以及 `/tmp` 隔离工作区真实 `agy -p` 运行日志的只读实测（未修改任何内置文件或用户全局配置）。

### 2.1 真实目录路径与发现优先级（已脱敏）

| 位置（脱敏路径） | 用途与现状 |
| --- | --- |
| `<HOME>/.local/bin/agy` | `agy 1.5.30` CLI 可执行文件 |
| `<HOME>/.gemini/config/` | CLI 与 Antigravity 桌面端共享的全局配置根（含 `plugins/`、`hooks.json`、`mcp_config.json`、`config.json`） |
| `<HOME>/.gemini/config/plugins/<dir>/` | 用户全局插件目录（已实测存在 `agy-capsule`、`chrome-devtools-plugin`、`gemini-api`） |
| `<WORKSPACE>/.agents/plugins/<dir>/` | 项目级插件目录（同时支持 `.agent/`、`_agents/`、`_agent/`；优先级高于全局） |
| `<HOME>/.gemini/antigravity-cli/builtin/plugins/swarm/` | 内置 `/swarm` 插件目录（仅含 `plugin.json`、`README.md`、`sidecars/swarm_board`、`assets/logo.svg`） |
| `<HOME>/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md` | 内置 `/swarm` 核心编排指令（frontmatter 含 `name: swarm` 与 `disable-model-invocation: true`） |
| `<HOME>/.agents/` | 仅存历史 `.skill-lock.json` 与独立 `skills/`；本机**不存在** `<HOME>/.antigravity/` |

### 2.2 `plugin.json` 实测 Schema 与组件发现规则

经 `agy plugin validate --strict --json` 实测，Antigravity 原生插件清单支持且仅识别以下顶层字段（JSONC 格式）：

```json
{
  "name": "x-swarm",
  "displayName": "X-Swarm",
  "version": "0.2.0",
  "description": "Cross-vendor multi-agent swarm orchestration plugin with blind design, adversarial audit, and stop-hook gatekeeping.",
  "author": { "name": "x-swarm" }
}
```

| 实测项 | 真实行为（`agy 1.5.30`） |
| --- | --- |
| **已知顶层字段** | `name`、`displayName`、`version`（缺失在 `--strict` 下报 warning）、`description`、`logo`（缺失仅 note）、`suggestedPrompts`（最多 3 条）、`author`、`homepage`、`repository`、`disabled` |
| **未知字段** | **静默忽略**并报 warning！实测在 `plugin.json` 中写 `"mcpServers"` 或 `"hooks"` 会报 `unknown field "..." is ignored` |
| **组件发现约定** | 不在 `plugin.json` 内声明路径，而是按插件根目录固定文件自动发现：`mcp_config.json`、`hooks.json`、`skills/<name>/SKILL.md`、`rules/*.md` |
| **`hooks.json` 路径陷阱** | 原生插件（含 `plugin.json`）**严格只读取插件根目录的 `hooks.json`**；放在 `hooks/hooks.json` 时 `validate` 报 warning `never loaded: plugin hooks are read only from hooks.json at the plugin root` 且加载数为 `0` |

### 2.3 MCP 注册（`mcp_config.json`）与变量展开实测

```json
{
  "mcpServers": {
    "control": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/src/mcp/server.ts", "--coordinator"],
      "env": {
        "X_SWARM_PLUGIN_ROOT": "${PLUGIN_ROOT}"
      },
      "tools": {
        "swarm_init": { "eager": true },
        "swarm_status": { "eager": true },
        "switch_member": { "eager": true }
      }
    }
  }
}
```

- **支持的内置变量**：仅 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`（实测 0 warning）；`${WORKSPACE}`、`${workspaceFolder}`、`${WORKSPACE_ROOT}`、`${HOME}`、`${CLAUDE_PLUGIN_ROOT}` 均**非内置变量**（`--strict` 报 warning 并原样透传）。
- **运行时进程上下文（真机日志实测）**：
  - MCP 子进程 `process.cwd()` 为 **`<plugin_dir>`**（并非用户打开的业务仓库目录！），因此所有主控工具必须以入参 `repo_root` 定位 `<repo_root>/.x-swarm/board.db`。
  - 服务名自动按 `<plugin_name>_<server_name>` 命名空间化（实测日志 `xprobe_xprobe-srv`）。
  - 支持 `"tools": { "<tool>": { "eager": true } }` 控制工具预加载。

### 2.4 Skill / Slash Command 与 Rules 加载实测

1. **Skill 与 Slash Command（`skills/xswarm/SKILL.md`）**：
   - Frontmatter 必填 `name`（小写连字符/字母数字）与 `description`。
   - **`disable-model-invocation: true` 本机实测完全支持**：设置后，该技能不会进入普通对话的模型自动触发列表（与原生 `native_swarm/SKILL.md` 机制一致），仅在用户显式输入斜杠命令时展开。
   - **命名空间实测差异（重要！）**：
     - 位于插件内 `plugins/<plugin>/skills/<skill>/SKILL.md` 的技能，实测在 `agy 1.5.30` 中以 **`/<plugin>:<skill>`**（即 `/x-swarm:xswarm`）作为斜杠命令展开；直接敲 `/xprobe`（无插件前缀）未展开，敲 `/xprobe:xprobe` 成功展开！
     - 位于全局顶层 `<HOME>/.gemini/config/skills/<skill>/SKILL.md`（或内置 `builtin/skills/`）的技能则以无前缀 **`/<skill>`** 直接展开。
     - **M2 适配方案**：插件本体携带 `skills/xswarm/SKILL.md`（原生支持 `/x-swarm:xswarm`），同时由本地安装脚本在 `<HOME>/.gemini/config/skills/xswarm/SKILL.md` 同步一份带 `disable-model-invocation: true` 的直达入口（卸载时一并清理），从而同时原生支持 `/xswarm` 短命令与 `/x-swarm:xswarm` 插件全名。
2. **Rules 加载（`rules/gatekeeper.md`）**：
   - **实测关键差异**：`rules/AGENTS.md`（或 `rules/GEMINI.md`）可省略 frontmatter 默认 `always_on`；而**非 `AGENTS.md` 命名的文件（如 `rules/gatekeeper.md`）必须带有 YAML frontmatter 的 `trigger` 字段**（合法值：`always_on`、`model_decision`、`glob`、`manual`），否则 `agy plugin validate` 直接报 `error: no valid trigger in the frontmatter, so the rule never applies` 且 `rules: 0` 被完全跳过！
   - **M2 选型**：`rules/gatekeeper.md` 声明 `trigger: model_decision` + 精准 `description`（仅在活跃 Swarm 编排/审查时适用），并由 `skills/xswarm/SKILL.md` 启动时显式要求读取并遵守——既通过 `--strict` 校验（实测 `rules: 1`、0 error/0 warning），又避免 `always_on` 把“主控禁写业务代码”的规则污染到用户的普通单 Agent 开发对话中。

### 2.5 Stop Hook 真实输入/输出与退出码契约（真机实测）

- **注册格式**（位于插件根目录 `hooks.json`，`Stop` 为**扁平** handler 数组，无 `matcher` 包装）：
  ```json
  {
    "xswarm-stop-audit": {
      "Stop": [
        {
          "type": "command",
          "command": "node ./hooks/stop-audit-check.mjs",
          "timeout": 10
        }
      ]
    }
  }
  ```
- **进程上下文**：Hook 进程 `process.cwd()` 为 `<plugin_dir>`（含 `hooks.json` 的目录），环境变量注入 `PLUGIN_ROOT`（安装插件另含 `PLUGIN_DATA`）。目标业务仓库路径**必须**从 `stdin` 的 `cwd`（兜底 `workspacePaths[0]`）读取，严禁使用 `process.cwd()`。
- **真实 `stdin` JSON（实测样本，camelCase protojson）**：
  ```json
  {
    "artifactDirectoryPath": "<HOME>/.gemini/antigravity-cli/brain/<conv-id>",
    "continuationActive": false,
    "conversationId": "<uuid>",
    "cwd": "/path/to/user-workspace",
    "error": "",
    "executionNum": 0,
    "fullyIdle": true,
    "hookEventName": "Stop",
    "lastUserInput": "/x-swarm:xswarm ...",
    "modelName": "gemini-4-neon-low",
    "rootConversationId": "<uuid>",
    "terminationReason": "NO_TOOL_CALL",
    "transcriptPath": "<HOME>/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript_full.jsonl",
    "workspacePaths": ["/path/to/user-workspace"]
  }
  ```
- **真实 `stdout` 与退出码契约（实测已验证拦截重入）**：
  - **退出码必须恒为 `0`**！Antigravity 对非 0 退出码、超时或非严格 protojson 的 `stdout` 均执行 **fail-open（记错并直接放行）**，因此**严禁用 `exit 1`/`exit 2` 表达拦截**。
  - **放行**：退出码 `0`，`stdout` 输出单行 JSON `{"decision":"allow"}`（任何非 `"continue"` 的 `decision` 均放行；`stdout` 严禁混入日志文本）。
  - **拦截并反馈给模型重入循环**：退出码 `0`，`stdout` 输出 `{"decision":"continue","reason":"<具体缺项与修复指引>"}`。真机实测确认：返回 `"continue"` 后，Antigravity 阻断本轮结束，将 `reason` 作为系统消息注入模型继续执行，下一次触发 `Stop` 时 `executionNum` 递增且 `continuationActive` 为 `true`。
  - **非正常终止直通**：当 `terminationReason` 不等于 `"NO_TOOL_CALL"`（例如 `"USER_CANCELED"`、`"ERROR"`、`"MAX_INVOCATIONS"`、`"MAX_FORCED_INVOCATIONS"`、`"MAX_TOKEN_BUDGET_EXCEEDED"`）时，Hook 直接放行，绝不阻拦用户取消或报错退出。

### 2.6 Symlink 加载实测限制与可行替代方案

在 `/tmp` 隔离工作区实测了 4 种挂载方式，发现本机 `agy 1.5.30` 的关键约束：

| 挂载形态 | `agy plugin validate --strict` | `agy 1.5.30` 运行时实测结果 |
| --- | --- | --- |
| `.agents/plugins/<name>` 整目录软链指向外部仓库 | 通过 | **跳过未加载**（`hooks_manager` 仅加载全局 1 个 hook） |
| 实体目录骨架 + 内部文件软链指向外部仓库 | 通过 | **跳过未加载**（运行时拒绝跨根文件软链） |
| `.agents/plugins.json` 的 `entries` 指向外部目录 | N/A | **未加载**插件内 Hook/Skill |
| 实体目录与实体清单文件（内部 `mcp_config.json`/`hooks.json` 通过绝对路径调用仓库脚本） | **通过（0 error/0 warning）** | **100% 完整加载**（Hook、MCP、Rule、Skill 全部生效） |

**本机实测可行的本地安装方案**：详见第 7 节——安装脚本默认采用**实体轻壳同步 + 绝对路径指向本仓库 `src/mcp/server.ts` 与 `hooks/stop-audit-check.mjs`**（修改 TS/Hook 代码零重装即时生效，不复制 `node_modules`），同时保留 `--mode symlink` 开关供未来版本或自测使用，并在安装后自动跑 `agy plugin validate --strict` 与 `agy plugin list --json` 核验。

---

## 3. M2 目录与文件清单（定量预算核对）

### 3.1 新增核心文件（严格控制在 8 个，位于 5~8 预算内）

```text
x-swarm/
├── plugin.json                     # [核心 1] Antigravity 原生插件清单（JSON，~15 行）
├── hooks.json                      # [核心 2] 插件根目录 Stop Hook 声明（JSON，~15 行）
├── mcp_config.json                 # [核心 3] 插件根目录主控 MCP 声明（JSON，~25 行）
├── presets/
│   └── default-ultra.yaml          # [核心 4] 默认高配跨厂商编队预设（YAML，~35 行）
├── skills/
│   └── xswarm/
│       └── SKILL.md                # [核心 5] /xswarm 四阶段强控流程 + 动态换人 + 实战纪律（MD，~160 行）
├── rules/
│   └── gatekeeper.md               # [核心 6] 主控第一性原理裁决与防过度防御硬纪律（MD，~80 行）
├── hooks/
│   └── stop-audit-check.mjs        # [核心 7] 只读 SQLite 收尾门禁 + 连续 3 次拦截熔断（可执行 ~130 行）
└── scripts/
    └── install-plugin.mjs          # [核心 8] 本地安装 / 卸载 / 校验脚本（可执行 ~130 行）
```

### 3.2 M1 最小增量补丁与 M2 测试文件

- **M1 最小增量补丁**（不新增文件、不重构内核）：
  - `src/mcp/server.ts`：新增 `--coordinator` 无状态主控模式（约 +105 行）。
  - `src/db/schema.sql`、`src/db/board.ts`、`src/mcp/tools.ts`：增加 `'DEFER'` 裁决枚举 + `board_read` 默认 `limit=20`/`max_bytes` 截断 + `board_post`/`blind_submit` 64 KiB 上限（约 +25 行）。
- **M2 新增测试文件**（不计入核心文件预算）：
  - `tests/stop-hook.test.ts`：Stop Hook 4 基础场景 + 连续拦截 3 次熔断 + 异常终止直通 + 只读无写锁验证（真实临时 SQLite）。
  - `tests/coordinator-mcp.test.ts`：`server.ts --coordinator` 全套主控工具、`DEFER` 裁决不触发熔断、`board_read` `max_bytes` 截断续读、`board_post` 64 KiB 拒收测试。
  - `tests/plugin-install.test.ts`：临时 `HOME` 沙箱中的安装/重装幂等/卸载干净度检查 + 调用 `agy plugin validate --strict` 校验仓库插件清单。

### 3.3 复杂度预算核对

| 预算项 | 硬红线 | M2 规划实估值 | 结论 |
| --- | --- | --- | --- |
| 新增核心文件数（不含测试） | `5~8` 个 | **8 个** | 达标 |
| 可执行脚本/新增代码总量 | `300~600` 行 | `stop-audit-check.mjs` (~130) + `install-plugin.mjs` (~130) + `server.ts` 增量 (~105) + `board/tools` 补丁 (~25) = **约 390 行** | 达标（留有充足余量） |
| 单条调用链最大深度 | `≤ 3` 层 | 主控 MCP：`server.ts → tools.ts/runner.ts → board.ts/drivers`（3 层）；Stop Hook：`stop-audit-check.mjs → node:sqlite`（2 层）；安装脚本：`install-plugin.mjs → node:fs`（2 层） | 达标 |
| 新增第三方 npm 依赖 | `0` 个 | **0 个**（全部基于 Node v25 内置模块） | 达标 |

---

## 4. `/xswarm` 四阶段流转与动态编队设计

### 4.1 防模型擅自启动双保险

1. **Frontmatter 物理隔离**：`skills/xswarm/SKILL.md`（以及安装到 `~/.gemini/config/skills/xswarm/SKILL.md` 的短命令入口）顶层 frontmatter 强制声明 `disable-model-invocation: true`（本机 `agy 1.5.30` 已实测验证有效），使模型在普通对话中根本看不到自动触发提示，只能由用户显式输入 `/xswarm` 或 `/x-swarm:xswarm` 唤醒。
2. **工具与规则双重显式声明**：`src/mcp/server.ts`（`--coordinator` 模式）中全部主控工具的 `description` 与 `rules/gatekeeper.md` 首段均明确写入硬约束：
   > **仅允许在用户显式触发 `/xswarm`（或 `/x-swarm:xswarm`）或当前 `repo_root/.x-swarm/board.db` 已存在 `ACTIVE` Swarm 时调用；严禁模型在普通单 Agent 对话中自行调用 `swarm_init` 或拉起外部 CLI 消耗配额。**

### 4.2 默认预设（`presets/default-ultra.yaml`）与自然语言动态换人

`presets/default-ultra.yaml` 延续 M1 `src/orchestrator/preset.ts` 的校验契约（0 改解析器），提供默认 4 角色跨厂商高配编队：

```yaml
name: default-ultra
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: gemini-4-neon-xhigh
    effort: null         # agy 模型 ID 已含档位后缀时 effort 置空，避免重复档位校验报错
    mode: readonly
  - member_id: worker_a
    role: worker
    driver: claude
    model: opus
    effort: high
    mode: write
  - member_id: worker_b
    role: worker
    driver: codex
    model: null          # 沿用本机 Codex CLI 默认高配模型，支持随时 switch_member 覆盖
    effort: high
    mode: write
  - member_id: v1
    role: verifier
    driver: codex
    model: null
    effort: high
    mode: readonly
```

**自然语言临时换人流程（零解析器，纯 LLM 遵循 `SKILL.md` 调 M1 `switch_member`）**：

当用户输入类似：
> `/xswarm 实现 OAuth 刷新链路；用 opus 当主控，worker_a/b 用 neon，v1 用 gpt-6.1-sol`

主控严格按以下步骤执行（严禁手写正则/DSL 解析器）：
1. 调用 `swarm_init(repo_root, goal, preset_path="presets/default-ultra.yaml")` 建立默认 4 人编队。
2. 直接解析用户意图并依次调用 M1 `switch_member`：
   - `switch_member(member_id="worker_a", driver="agy", model="gemini-4-neon-high", effort=null)`
   - `switch_member(member_id="worker_b", driver="agy", model="gemini-4-neon-high", effort=null)`
   - `switch_member(member_id="v1", driver="codex", model="gpt-6.1-sol", effort="high")`
   - `switch_member(member_id="coordinator", driver="agy", model="claude-opus-5-5-high", effort=null)`（更新台账元数据，并如实告知用户：**当前已启动的 Antigravity 主会话模型无法由 MCP 运行时热替换**，如需主控本身运行于 Opus，请在当前客户端切换模型或以 `agy --model claude-opus-5-5-high` 重启会话，其余子角色已即时生效）。
3. 通过 `board_post(stage="DESIGN_BLIND", content="...")` 在消息板公示最终编队配置，进入阶段一。

### 4.3 四阶段强控闭环与 3 轮 `HALTED` 人工接管路径

```mermaid
flowchart LR
    INIT["/xswarm 启动<br/>swarm_init + switch_member"] --> S1["Stage 1: DESIGN_BLIND<br/>双线盲思 + 原子开牌"]
    S1 --> S2["Stage 2: PRE_AUDIT<br/>v1 红队方案预审 + 主控裁决"]
    S2 -- "ACCEPT_FIX (<3轮)" --> S1
    S2 -- "APPROVE / 驳回过度设计" --> S3["Stage 3: EXECUTION<br/>切片派单 + 独立 Worktree 施工"]
    S3 --> S4["Stage 4: FINAL_AUDIT<br/>v1 Diff 红队证伪 + 主控逐条裁决"]
    S4 -- "ACCEPT_FIX (<3轮)" --> S3
    S2 -- "同阶段 ACCEPT_FIX 满 3 轮" --> HALT["HALTED 熔断停单<br/>零 Token 等待人工决策"]
    S4 -- "同阶段 ACCEPT_FIX 满 3 轮" --> HALT
    S4 -- "APPROVE" --> LAND["合并/cherry-pick → 清理 Worktree<br/>→ swarm_finish (COMPLETED)"]
    HALT -- "人工拍板：续跑/换人/终止" --> USER["人工接管交付或关闭"]
```

各阶段精确约束：

| 阶段常量（写入 `stage` 列） | 执行动作与 MCP 工具 | 放行门禁 |
| --- | --- | --- |
| **`DESIGN_BLIND`** | 主控对复杂/开放架构任务调用 `swarm_blind_round` 派 `worker_a` 与 `worker_b` 只读提交 `blind_submit(blind_group="design-r<N>", stage="DESIGN_BLIND")`；两者交齐前 SQL 物理隔离互不可见；交齐后由主控调 `blind_reveal` 原子开牌并综合定稿（强耦合单一任务可单人起稿后跳过盲思对比，但仍须进入 `PRE_AUDIT`）。 | 方案定稿已落盘至 `board_events` |
| **`PRE_AUDIT`** | 主控调用 `swarm_dispatch(member_id="v1", readonly=true)` 对定稿方案做红队预审（查边界漏洞、复杂度膨胀、接口冲突）；主控对每条意见调用 `cast_verdict(stage="PRE_AUDIT", round=r, ...)` 给出 `ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER` / `APPROVE`。 | 存在 `stage='PRE_AUDIT'` 的 `APPROVE` 裁决 |
| **`EXECUTION`** | 主控严格遵守**切片纪律**拆分文件所有权，调用 `swarm_dispatch(..., keepWorktree=true)` 在独立 Git Worktree 中施工；需要返工或透传用户补充指示时调用 `swarm_resume_feedback` 保留原话续聊。 | 所有已派 Worker 提交完成且自测通过 |
| **`FINAL_AUDIT`** | 主控调用 `get_worktree_diff` 获取各 Worker 相对基线 Diff，派 `v1`（`readonly=true`）基于真实 Diff 与测试结果执行红队证伪；主控对每条红队意见逐一 `cast_verdict(stage="FINAL_AUDIT", ...)`；存在 `ACCEPT_FIX` 时原会话返工并复验，全部清零后由主控落库 `verdict='APPROVE'`。 | 存在 `stage='FINAL_AUDIT'` 的 `APPROVE` 裁决 |
| **合并与收尾** | 主控先确认所有 Worktree 分支已提交并安全合并 / cherry-pick 到目标分支、测试回归通过，再调用 `swarm_finish` 清理 Worktree 并将 `swarms.status` 更新为 `'COMPLETED'`。 | `swarms.status='COMPLETED'` 且 0 残留 Worktree |

**3 轮 `HALTED` 人工接管路径**：
- 当同一 `stage`（`PRE_AUDIT` 或 `FINAL_AUDIT`）中由 `cast_verdict` 写入的 `ACCEPT_FIX` 去重轮次数达到 **3** 时，M1 `board.ts` 在同一 `BEGIN IMMEDIATE` 事务中将 `swarms.status` 置为 `'HALTED'` 并追加 `swarm_halted` 事件，之后所有写工具与派单入口立刻拒收（零 Token 停单）。
- 主控收到 `halted: true` 后**禁止继续派单**，立即通过 `board_read`（`HALTED` 下仍可读）汇总 3 轮分歧焦点、各 Worktree 分支名与剩余风险向用户汇报，并提供 3 个明确人工接管选项：① 用户给出拍板意见后手动重置/开启新轮；② 用户指示 `switch_member` 更换模型重做；③ 放弃当前 Swarm 并人工清理分支。此时 Stop Hook 识别到 `status='HALTED'` 会直接放行，确保会话交还给用户不卡死。

### 4.4 `SKILL.md` 必含两条实战纪律

1. **切片纪律（防盲目扇出与写冲突）**：
   - 强耦合任务（单模块重构、共享接口强依赖、1~3 个强关联文件改动）**默认只派 1 名 Worker**，禁止为了“凑并行”硬拆多人导致合并冲突和双倍 Token 消耗。
   - 仅当存在清晰无重叠的文件/模块边界时，才拆分 **2~4 个并行 Worker**，并在每个派单 Brief 中明确写出 `Owned paths` 与 `Forbidden paths`，严禁两名 Worker 编辑同一文件。
2. **Worktree 清理红线（防代码误删丢失）**：
   - 在调用 `swarm_finish` 或任何清理命令删除隔离 Worktree 及其分支 `x-swarm/<swarm_id>/<member_id>` 之前，主控**必须**先逐一核验：① Worker Worktree 内目标改动已 `git commit`（无未跟踪/未暂存的有效产物流失）；② 对应提交已完成 `git merge` 或 `git cherry-pick` 合入主工作区目标分支且 Diff 已核对。
   - **严禁在未合入确认前直接清理或强删工作副本**；若任务决定作废丢弃，必须先得到用户明确确认后再执行清理。

---

## 5. Gatekeeper 纪律规格（`rules/gatekeeper.md`）

`rules/gatekeeper.md` 必须包含以下 frontmatter（经本机实测验证）：

```markdown
---
trigger: model_decision
description: >-
  Apply ONLY during an active x-swarm session (/xswarm or /x-swarm:xswarm, or
  when .x-swarm/board.db has an ACTIVE swarm). Enforces coordinator discipline
  and first-principles audit gatekeeping.
---
```

核心硬规则：

1. **主控不下场直接写业务代码**：
   - Coordinator 的职责仅限于：拆解需求、维护消息板、派单/换人、调用 `get_worktree_diff` 审阅、落库 `cast_verdict` 裁决、合入已通过验收的 Worktree 分支与向用户汇报。
   - 严禁主控自己修改业务源码或直接修红队指出的 Bug——所有编码与修复必须回派给拥有独立 Worktree 的 Worker 执行（仅允许主控执行只读调研、Git 合入与收尾回归命令）。
2. **逐条第一性原理裁决（禁止照单全收，也禁止无理由忽略）**：
   - 对 `v1`（红队 Verifier）提出的**每一条**审查发现，主控必须独立核查代码与真实运行证据，并通过 `cast_verdict` 显式落库以下 4 种裁决之一（均强制携带非空 `reason` 与 `finding_ref`）：
     - **`ACCEPT_FIX`**：经核实为真实功能缺陷、契约违背、数据损坏风险、安全漏洞或越权/边界崩溃，必须回派 Worker 修复（计入该阶段 3 轮熔断计数）。
     - **`REJECT_OVERENGINEERING`**：经核实为过度防御、脱离需求的臆测抽象、无实证性能洁癖或越界需求膨胀，显式驳回并写明第一性原理理由（不计入熔断计数）。
     - **`DEFER`**：问题客观存在但不阻塞本次目标交付（如后续阶段演进项、低概率非核心优化），明确记入延后原因与跟踪建议，本次不返工（不计入熔断计数）。
     - **`APPROVE`**：该阶段所有 `ACCEPT_FIX` 项均已闭环验证通过，正式签发阶段放行。
3. **过度防御样板过滤清单（默认判 `REJECT_OVERENGINEERING`）**：
   - 无实际多实现需求却要求引入 `Factory` / `Registry` / `AbstractBaseClass` / DI 容器或通用事件总线；
   - 为本地同步文件/SQLite 强加指数退避重试、断路器、常驻守护进程或复杂状态机框架；
   - 要求重复校验已由上层 Zod / SQLite `CHECK` 约束 / TypeScript 类型保证的不变量；
   - 脱离当前阶段 Spec 范围强行顺带重构既有模块或提前透支下一里程碑功能（如在 M2 要求预留 M3 Web/SSE 抽象层）。
4. **严禁越过门禁静默收尾**：
   - 未落库 `PRE_AUDIT` 与 `FINAL_AUDIT` 裁决前，不得宣布任务完成；遇到 Stop Hook 拦截时，必须按其指出的缺项补齐真实审查与裁决，禁止伪造空洞理由敷衍过关。

---

## 6. Stop Hook 拦截规格（`hooks/stop-audit-check.mjs`）

### 6.1 实现形态与安全约束

- 单一扁平 ESM 脚本（`hooks/stop-audit-check.mjs`，约 130 行），**零第三方 npm 依赖**，仅用 Node v25 内置 `node:fs`、`node:path`、`node:sqlite`。
- 通过 `new DatabaseSync(dbPath, { readOnly: true })` **严格只读**连接 `.x-swarm/board.db`，绝不向业务数据库写入或加写锁；仅在发生活跃 Swarm 拦截/熔断时维护轻量旁路状态文件 `.x-swarm/stop-hook-state.json`（无 `.x-swarm/board.db` 时零文件读写）。
- 任何时刻退出码均为 **`0`**；`stdout` 仅输出单行合法 protojson（`{"decision":"allow"}` 或 `{"decision":"continue","reason":"..."}`），诊断与人工介入提示一律写 `stderr`。

### 6.2 仓库定位与精确只读 SQL

1. **解析 `stdin`**：读取 `cwd`（兜底 `workspacePaths?.[0]`）与 `terminationReason`。
   - 若 `terminationReason` 存在且不等于 `'NO_TOOL_CALL'`（如 `USER_CANCELED`、`ERROR`、`MAX_INVOCATIONS`、`MAX_FORCED_INVOCATIONS`、`MAX_TOKEN_BUDGET_EXCEEDED`）→ 立刻输出 `{"decision":"allow"}` 放行。
   - 从 `cwd` 逐级向上查找（遇到 `.git` 所在仓库根或文件系统根停止）是否存在 `.x-swarm/board.db`。
2. **只读查询最新 Swarm**：
   ```sql
   SELECT id, goal, status, halted_reason, updated_at
   FROM swarms
   ORDER BY updated_at DESC, rowid DESC
   LIMIT 1;
   ```
3. **活跃 Swarm 裁决与收尾缺项查询**（仅当 `status = 'ACTIVE'` 时执行）：
   ```sql
   -- 在同一读快照中分别绑定 PRE_AUDIT 和 FINAL_AUDIT，取得 pre_id 和 final_id。
   SELECT CASE WHEN verdict = 'APPROVE' THEN id END AS approval_id
   FROM audit_verdicts WHERE swarm_id = ? AND stage = ?
     AND ((verdict = 'APPROVE' AND reviewer_id = 'coordinator') OR verdict = 'ACCEPT_FIX')
   ORDER BY id DESC LIMIT 1;

   SELECT
     (SELECT COUNT(*) FROM audit_verdicts
      WHERE swarm_id = ? AND stage = 'FINAL_AUDIT') AS final_total,
     (SELECT COUNT(*) FROM members
      WHERE swarm_id = ? AND worktree_path IS NOT NULL) AS open_worktrees;
   ```
   缺项判定顺序（构造确定性 `stage_key = "<swarm_id>:<missing_codes>"`）：
   - `pre_id` 无记录或为 `NULL` → `MISSING_PRE_AUDIT_APPROVE`（缺主控预审批准，或其后已有 `ACCEPT_FIX`）
   - `pre_id` 或 `final_id` 缺失、为 `NULL`，或 `final_id <= pre_id` → `MISSING_FINAL_AUDIT_APPROVE`（主控终审批准必须晚于有效预审批准，且其后没有终审 `ACCEPT_FIX`）
   - `open_worktrees > 0` → `OPEN_WORKTREES`（仍有未合入/清理的隔离 Worktree）
   - 上述三项均满足但 `swarms.status` 仍为 `'ACTIVE'` → `SWARM_NOT_COMPLETED`（尚未调用 `swarm_finish` 标记 `COMPLETED`）

### 6.3 连续拦截 3 次熔断防呆机制

为防止模型抽风无视拦截原因导致主会话无限死循环，对同一活跃 Swarm 的同一缺项阶段维护连续拦截计数（存入 `<repoRoot>/.x-swarm/stop-hook-state.json`）：

```json
{
  "swarm_id": "<uuid>",
  "stage_key": "<uuid>:MISSING_FINAL_AUDIT_APPROVE",
  "consecutive_blocks": 2,
  "updated_at": "2026-12-14T15:00:00.000Z"
}
```

- 每次 `ACTIVE` 且命中缺项时：
  - 若已有状态文件的 `stage_key` 与本次相同，读取 `prev = consecutive_blocks`；否则（新 Swarm 或缺项阶段已推进变化）重置 `prev = 0`。
  - **若 `prev < 3`**（第 1、2、3 次拦截）：写入 `consecutive_blocks = prev + 1`，`stdout` 输出 `{"decision":"continue","reason":"[x-swarm Stop Gate 拦截 (第 <prev+1>/3 次)] ..."}`（第 3 次在 `reason` 中额外警示“若再次未补齐将触发熔断放行并要求人工介入”）。
  - **若 `prev >= 3`**（连续拦截已达 3 次仍未补齐）：写入 `tripped_at` 时间戳，向 `stderr` 打印醒目人工介入提示横幅（含 `swarm_id`、缺失项明细、`.x-swarm/board.db` 路径），`stdout` 输出 **`{"decision":"allow"}`**，退出码 **`0`** 强制放行！
- 当场景转为放行（`COMPLETED`/`HALTED`/无活跃 Swarm）时，若存在 `.x-swarm/stop-hook-state.json` 则自动删除清理，避免残留状态影响下一次 Swarm。

### 6.4 全部场景行为矩阵

| 场景 | 检测条件 | 退出码 | `stdout` | `stderr` / 副作用 |
| --- | --- | --- | --- | --- |
| **① 无 DB 或无活跃 Swarm** | 目录树中无 `.x-swarm/board.db`，或 `swarms` 表为空 | `0` | `{"decision":"allow"}` | **零磁盘写入**、静默放行，绝不误伤普通对话 |
| **② 活跃 Swarm 缺少裁决/收尾项（未达熔断上限）** | `status = 'ACTIVE'` 且缺 `PRE_AUDIT`/`FINAL_AUDIT` `APPROVE`、有未清理 Worktree 或未 `COMPLETED`，且 `prev < 3` | `0` | `{"decision":"continue","reason":"[x-swarm Stop Gate 拦截 (第 N/3 次)] ..."}` | 更新 `.x-swarm/stop-hook-state.json` 计数 |
| **②-熔断 连续拦截满 3 次仍未补齐** | 同上，且同一 `(swarm_id, stage_key)` 已连续拦截 `prev >= 3` | `0` | `{"decision":"allow"}` | `stderr` 打印醒目人工介入横幅；记录 `tripped_at` 并放行，防死循环 |
| **③ `HALTED` 熔断态等待人工决策** | `status = 'HALTED'` | `0` | `{"decision":"allow"}` | 清理拦截状态文件；`stderr` 打印人工接管提示（含 `halted_reason`），绝不返回 `continue` 卡死 |
| **④ 已完成终审且状态完结** | `status IN ('COMPLETED', 'DONE', 'FAILED')`（兼容 `DONE`，库内标准为 M1 DDL 的 `COMPLETED`） | `0` | `{"decision":"allow"}` | 清理拦截状态文件；干净放行 |
| **⑤ 异常/人工取消终止** | `terminationReason` 非空且 `!== 'NO_TOOL_CALL'` | `0` | `{"decision":"allow"}` | 不累加拦截计数，立即放行 |

---

## 7. 本地安装、卸载与验证契约（`scripts/install-plugin.mjs`）

### 7.1 安装模式设计（基于本机实测结论）

由于第 2.6 节实测确认 `agy 1.5.30` 运行时会跳过指向目录外的插件软链，脚本提供极简双模式（零外部 CLI 解析库，仅手动扫描 `process.argv.slice(2)` 的 3~4 个标志）：

| 命令 | 行为 |
| --- | --- |
| `node scripts/install-plugin.mjs`（默认 `--mode sync`） | 1) 创建实体目录 `<HOME>/.gemini/config/plugins/x-swarm/`；<br>2) 复制插件清单与静态文件（`plugin.json`、`skills/xswarm/SKILL.md`、`rules/gatekeeper.md`）；<br>3) 生成指向**本仓库绝对路径**的 `mcp_config.json`（`node <repoRoot>/src/mcp/server.ts --coordinator`）与 `hooks.json`（`node <repoRoot>/hooks/stop-audit-check.mjs`）——**改业务源码与 Hook 无需重装即热生效，且零复制 `node_modules`**；<br>4) 同步 `<HOME>/.gemini/config/skills/xswarm/SKILL.md` 短命令直达入口（含 `x-swarm-managed` 注释标记；若存在非托管同名文件则拒绝覆盖并提示）以支持直接输入 `/xswarm`；<br>5) 自动运行 `agy plugin validate <installDir> --strict` 验证安装结果。 |
| `node scripts/install-plugin.mjs --mode symlink` | 直接将 `<HOME>/.gemini/config/plugins/x-swarm` 软链到 `<repoRoot>`（保留对未来 Antigravity 放开软链后的开发调试支持）；安装后运行 `agy plugin validate --strict` 并明确打印本机 `agy 1.5.30` 实测软链限制提示（若 `agy plugin list --json` 未见插件则建议切回默认 `sync` 模式）。 |
| `node scripts/install-plugin.mjs --scope workspace --target <dir>` | 安装到 `<dir>/.agents/plugins/x-swarm/`，便于隔离测试。 |
| `node scripts/install-plugin.mjs --uninstall` | 幂等删除 `<HOME>/.gemini/config/plugins/x-swarm` 及托管的 `<HOME>/.gemini/config/skills/xswarm`（仅当含托管标记或指向本仓库软链时删除，绝不误删用户自有文件）。 |

### 7.2 安装安全红线与验证命令

- **严禁触碰的文件**：绝对禁止读写或修改 `<HOME>/.gemini/config/config.json`、`<HOME>/.gemini/antigravity-cli/builtin/`、`<HOME>/.claude.json`、`<HOME>/.codex/config.toml`。
- **一键验证命令**：
  ```bash
  # 1. 严格校验仓库内插件结构（0 error, 0 warning）
  agy plugin validate . --strict --json

  # 2. 安装并验证全局识别
  node scripts/install-plugin.mjs
  agy plugin list --json | grep -A 8 '"x-swarm"'

  # 3. 一键卸载并验证零残留
  node scripts/install-plugin.mjs --uninstall
  ```

---

## 8. Explicit Non-Goals（M2 严禁实现与防过度设计红线）

> **同步说明（v0.4.0+）**：下表第 **1** 条（M3 已落地）、第 **4** 条（v0.4.0 已正式扩展动态编队/验证器/唤醒）与第 **6** 条（M2 阶段性行数预算）为历史阶段门槛，已由顶部 **§0** 演进基线取代；其余红线（第 **2、3、5、7、8、9、10、11、12** 条）作为永久约束持续生效。

以下 **12 条红线**为 M2 阶段原始约束：

1. **严禁越界到 M3**：不写 `sidecar.json`、不做 HTTP/WebSocket/SSE 服务、不写任何前端 HTML/CSS/JS 或 TUI 看板。
2. **严禁手写自然语言解析器**：`/xswarm` 的动态编队覆盖直接由主控 LLM 遵循 `SKILL.md` 调 M1 的 `switch_member` 完成，禁止写正则/AST/DSL 语法解析器。
3. **严禁修改内置插件与三方全局配置**：绝对禁止修改 Antigravity 内置 `/swarm` 目录与 `~/.gemini/config/config.json`；安装脚本也禁止自动改写用户全局 `~/.claude.json` 或 `~/.codex/config.toml`（外部 CLI 的 MCP 仍沿用 M1 运行时按需注入机制）。
4. **严禁借机重构 M1 内核**：不得重构 M1 已验收的 `src/db`、`src/drivers`、`src/orchestrator`；M2 挂载所需的极小接口补充严格限定在第 1.2 节明列的 3 项最小增量范围内。
5. **严禁过度封装 Hook 与安装脚本**：Stop Hook 必须是单一扁平脚本直读 SQLite，零新增第三方 npm 依赖，严禁写 Hook 框架、日志框架或复杂 CLI 参数解析器。
6. **定量复杂度预算**：M2 新增核心文件控制在 **5~8 个文件**（不含测试，本方案为 8 个），可执行脚本/代码总量控制在 **300~600 行**（本方案约 390 行），单条调用链不超过 **3 层**。
7. **不实现定时巡检角色（`monitor` / cron 轮询）**：避免后台空转烧额度。
8. **不实现独立播报员角色（`narrator`）**：后续 M3 概览直接由主控维护轻量 `plan.json`。
9. **不实现多频道（Topic Channels）与频道历史回放机制**：双线隔离继续沿用 M1 的 `blind_locked` SQL 物理隔离。
10. **不实现全局令牌桶限流器与远程后端（Spanner / Capsule）抽象槽位**。
11. **严禁踩中本机 Antigravity 1.5.30 插件协议陷阱（实测补充）**：
    - 严禁把 `hooks.json` 放到 `hooks/hooks.json` 或把 `hooks`/`mcpServers` 塞进 `plugin.json`；
    - 严禁给 `rules/gatekeeper.md` 省略 `trigger` frontmatter 或误设 `trigger: always_on` 污染普通对话；
    - 严禁在 `mcp_config.json` 中使用未声明的 `${WORKSPACE}` 等非内置变量，也严禁在 Stop Hook 中使用 `process.cwd()` 寻找 `.x-swarm/board.db`；
    - 严禁在 Stop Hook 中用非零退出码拦截（实测 fail-open）或在 `stdout` 打印除单行 JSON 以外的任何字符。
12. **严禁模型静默拉起 Swarm 或未合入强删 Worktree**：`skills/xswarm/SKILL.md` 严禁缺失 `disable-model-invocation: true`；`swarm_finish` 与 `SKILL.md` 严禁跳过合入确认直接销毁有未合入提交的 Worktree。

---

## 9. M2 验收用例

所有测试必须使用真实临时目录与真实本地 SQLite（严禁 Mock `node:sqlite`），并在 `finally` 中保证零临时目录与零进程残留。

### 9.1 Stop Hook 真实 SQLite 集成测试（`tests/stop-hook.test.ts`）

通过 `child_process.spawnSync('node', ['hooks/stop-audit-check.mjs'], { input: JSON.stringify(payload) })` 真实执行脚本，逐一断言退出码、严格 `JSON.parse(stdout)`、只读无写锁及 `stderr` 提示：

| # | 测试场景 | 预期结果 |
| --- | --- | --- |
| 1 | **普通目录无 `.x-swarm/board.db`** | exit `0`，`stdout` 为 `{"decision":"allow"}`，且目录中**未生成** `.x-swarm/` 或任何状态文件 |
| 2 | **空表 / 无 Swarm 记录** | exit `0`，`stdout` 为 `{"decision":"allow"}` |
| 3 | **活跃 Swarm 缺 `PRE_AUDIT` 裁决** | exit `0`，`stdout.decision === 'continue'`，`reason` 明确指出缺 `PRE_AUDIT` 与 `(第 1/3 次)` |
| 4 | **活跃 Swarm 仅过 `PRE_AUDIT`、缺 `FINAL_AUDIT` `APPROVE`**（仅有 `ACCEPT_FIX`/`REJECT_OVERENGINEERING`/`DEFER`） | exit `0`，`stdout.decision === 'continue'`，`reason` 明确指出缺 `FINAL_AUDIT` `APPROVE` |
| 5 | **活跃 Swarm 过终审但仍有未清理 `worktree_path`** | exit `0`，`stdout.decision === 'continue'`，`reason` 指出残留 Worktree |
| 6 | **连续拦截 3 次熔断防呆** | 同一 `(swarm_id, stage_key)` 连续运行 4 次：第 1、2、3 次均返回 `decision: 'continue'` 且计数 `1/3`→`2/3`→`3/3`；第 4 次返回 `decision: 'allow'`、exit `0`，`stderr` 包含醒目人工介入提示；随后切换缺失阶段（例如补齐 `PRE_AUDIT` 进入缺 `FINAL_AUDIT`）后计数自动重置为 `1/3` |
| 7 | **`HALTED` 熔断态等待人工决策** | exit `0`，`stdout.decision === 'allow'`，`stderr` 输出 `halted_reason` 与人工介入指引，并清理状态文件 |
| 8 | **已终审且 `status = 'COMPLETED'`（另测兼容 `'DONE'`）** | exit `0`，`stdout.decision === 'allow'`，状态文件已清理 |
| 9 | **`terminationReason = 'USER_CANCELED'` / `'ERROR'`** | 即使存在缺项活跃 Swarm，仍立即 exit `0` + `{"decision":"allow"}`，不递增熔断计数 |
| 10 | **Hook 进程 `cwd` 设为插件目录而非业务仓库** | 仅凭 `stdin.cwd`（以及 `stdin.workspacePaths[0]` 兜底与子目录向上追溯）准确找到 `.x-swarm/board.db` |

### 9.2 主控 MCP 与 M1 最小补丁单元测试（`tests/coordinator-mcp.test.ts`）

通过真实 `@modelcontextprotocol/sdk` `StdioClientTransport` 启动 `node src/mcp/server.ts --coordinator`（不设 4 个子进程环境变量）：
1. 正常启动并列出主控工具集，所有工具描述包含“仅限显式 `/xswarm` 或活跃 Swarm 调用”约束说明。
2. `swarm_init` 默认加载 `presets/default-ultra.yaml`，校验 `coordinator`、`worker_a`、`worker_b`、`v1` 落库正确；调用 `switch_member` 模拟“worker_a/b 切 agy neon，v1 切 codex gpt-6.1-sol”并验证跨厂商清空 `session_id`。
3. `cast_verdict` 写入 `'DEFER'` 多次（≥ 3 轮）均成功落库且**不触发** `HALTED` 熔断；空 `reason` 仍被拒绝。
4. `board_read` 默认返回最多 20 条；写入多条大消息并传 `max_bytes=2048`，断言按预算截断返回 `truncated: true` 与精确 `next_after_id`，用 `after_id=next_after_id` 续读可无漏无重读完全部事件。
5. `board_post` / `blind_submit` 发送 `65537` 字节 UTF-8 正文被 `INVALID_ARGUMENT` 拒绝，`65536` 字节正文正常通过。
6. `swarm_finish` 在缺少 `FINAL_AUDIT` `APPROVE` 时拒绝完结；补齐裁决后正常清理并更新 `swarms.status = 'COMPLETED'`。

### 9.3 插件结构校验与安装/卸载测试（`tests/plugin-install.test.ts`）

1. 在仓库根目录执行 `agy plugin validate . --strict --json`：断言退出码 `0`、`components` 精确为 `{ hooks: 1, mcpServers: 1, rules: 1, skills: 1 }`、0 error、0 warning。
2. 校验 `skills/xswarm/SKILL.md` frontmatter 含 `disable-model-invocation: true`，`rules/gatekeeper.md` frontmatter 含 `trigger: model_decision`，`presets/default-ultra.yaml` 通过 M1 `loadPreset()` 校验。
3. 在隔离临时 `HOME` 中测试 `scripts/install-plugin.mjs`：
   - 默认 `sync` 模式安装后目录文件完整、`mcp_config.json` 与 `hooks.json` 指向仓库绝对路径、通过 `agy plugin validate --strict`、重复安装幂等；
   - `--mode symlink` 正确创建软链且 `--uninstall` 干净移除；
   - 验证未触碰且未创建 `config.json`、`.claude.json`、`.codex/config.toml`；
   - 预置非托管 `<HOME>/.gemini/config/skills/xswarm/SKILL.md` 时，安装不覆盖、卸载不误删。

### 9.4 M1 回归与类型检查（零退化硬要求）

- `npx tsc --noEmit`：0 错误。
- `node --test tests/*.test.ts`：包含全部 M1 既有 19 项单测与 M2 新增测试，**全部通过、0 skip**。
- `node scripts/smoke-test.ts`：M1 7 步真机端到端冒烟回归通过（若需离线验证则在 CI/无额场景下至少全过 `tests/*.test.ts`）。
