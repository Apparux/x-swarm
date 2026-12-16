# x-swarm M3 工程规格说明书（Antigravity App 原生右侧栏 Sidecar UI 看板 · 已同步 v0.4.0+ 演进）

> **状态**：`v0.3.0-m3` 历史交付基线（已归档）· **已于 2026-12-16 同步 `v0.4.0+` 当前生效基线**
> **前置基线**：M1 + M2 合入 `main`（`v0.2.0-m2`）时编写
> **原始本机实测环境**（2026-12-15）：
> - `Antigravity.app`: `2.40.0`（`Antigravity Helper` Electron `44.9.1` / 内置 Node `v24.22.0`）
> - `agy` CLI: `1.5.30`（现 `1.5.31`）；系统 `node`: `v25.9.0`

---

## 0. v0.4.0+ 演进同步说明（当前生效基线）

下文 §1–§9 保留 `v0.3.0-m3` 初版看板设计记录；自 `v0.4.0` 起，Sidecar 已正式演进为**原生全宽看板 + 本地控制面（保留并加固）**，后续审查与开发请以本节为准，**严禁以旧 M3 行数预算或早期只读边界倒退裁剪功能**：

### 已被 v0.4.0+ 演进取代的早期条款（不再作为违规或剪枝依据）
1. **定位升级为“实时看板 + 本地控制面”**：除原有 `GET /api/swarm`、`/messages`、`/raw`、`/events` 与 `POST /api/swarm/member` 外，正式纳入并加固：
   - 动态编队：`POST /api/swarm/member/add`、`POST /api/swarm/member/remove`
   - 发帖与 `@mention` 唤醒：`POST /api/swarm/board/post`
   - 侧边栏主控执行：`POST /api/swarm/coordinator/run`
   - Worktree Diff 检视：`GET /api/swarm/diffs`
   - 本机 CLI 模型目录与默认角色策略：`GET /api/swarm/catalog`、`POST /api/swarm/catalog/refresh`、`GET/POST /api/swarm/defaults`
2. **6 大视图与原生对齐富可视化**：由 4 Tab + Raw 抽屉升级为 **Overview / Board / Members / Graph / Diff / Raw** 6 Tab；正式引入时间轴回放（`graph.js`）、像素蜜蜂精灵与蜂巢视图（`bees.js`）及多色 `assets/logo.svg`；为兼容宿主 Webview 环境采用经典 `<script>` 加载（`tests/sidecar-http.test.ts` 显式断言禁止 `type="module"`）。
3. **实时活动流与 `fs.watch` 加速**：消费 `.x-swarm/runtime/<id>/activity.json` 临时活动文件展示成员实时步骤，并结合轻量文件监听降低 SSE 延迟（注意不得递归监听 `.x-swarm/wt/*`）。
4. **M3 阶段性体量预算已归档**：原“6–10 文件 / 600–1,200 行”仅适用于 `v0.3.0-m3` 初版看板（当时 9 文件 1,034 行）；当前 v0.4.0+ 共 10 文件 ~6,815 行，不以旧行数红线评判或剪枝。

### 持续生效的永久硬约束（严禁违背）
- **严格回环与零重型依赖**：仅绑定 `127.0.0.1`；零前端构建链（无 React/Vue/Vite/Tailwind/D3）；零新增第三方后端依赖（无 Express/chokidar）。
- **前端零 XSS 汇点 + 严格 CSP**：全程禁用 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval`。
- **盲思物理脱敏**：`blind_locked = 1` 草案在 `/messages`、`/raw`、SSE 及前端均不得泄露正文。
- **只读零副作用与 CR-01**：读接口与后台异步任务均不得初始化建库/建表或切换 WAL；关闭态无 WAL 库走 `?immutable=1`。
- **插件清单规范**：`sidecar.json` 保持 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 且省略 `agent_permissions`，`plugin.json` 严禁 `"sidecars"`，通过 `agy plugin validate . --strict --json`。
- **优雅关闭与控制面安全**：`SIGTERM`/`SIGINT` 立即关闭 SSE、定时器、Watcher 并回收后台 CLI 进程组，退出码 `0`；执行类与写接口须持续加固 Token 鉴权、Origin 校验与 `repo_root` 边界。

---

## 1. M1/M2 现有资产盘点与复用基线

经只读核查仓库现状，M3 可直接复用 M1/M2 的数据表结构、Zod 校验与热切事务，**无需改动 M1 核心源码或 M2 Stop Hook**：

| 现有文件 | 核查结论与 M3 复用方式 |
| --- | --- |
| `package.json` | ESM (`"type": "module"`)，仅 3 个生产依赖（`@modelcontextprotocol/sdk`、`yaml`、`zod`），`test`/`typecheck` 直跑原生 `.ts`。M3 **零新增第三方依赖**。 |
| `plugin.json` | 仅声明 `name`、`displayName`、`version: "0.2.0"`、`description`、`author`。`agy plugin validate . --strict --json` 当前输出 `sidecars: 0`，0 error / 0 warning，仅 1 条缺 `logo` 的 `note`。 |
| `src/db/schema.sql` | 4 张既有表可直接满足 M3 全部视图：`swarms`（`id/goal/preset_name/repo_root/base_commit/status/halted_reason/created_at/updated_at`）、`members`（`member_id/role/driver/model/effort/mode/status/session_id/worktree_path/branch_name/updated_at`）、`board_events`（`id/sender_id/target_id/event_type/stage/round/blind_group/blind_locked/payload_json/created_at`）、`audit_verdicts`（`id/stage/round/reviewer_id/target_member_id/verdict/reason/finding_ref/created_at`）。**M3 不新增表、不改表结构**。 |
| `src/db/board.ts` | 已直接导出 `openBoardDb`、`BoardError`、`SwarmHaltedError`、`getMember`、`getSwarm`、`requireActive`、`immediate`、`switchMember`。其中 `switchMember` 已内置空闲态检查（`working` 抛 `MEMBER_BUSY`）、跨厂商自动清空 `session_id`、写回 `members` 表并追加 `member_switched` 事件。 |
| `src/mcp/tools.ts` | 已直接导出 `schemas.switch_member`（基于 `driverSchema`/`effortSchema` 的 Zod 校验）。M3 `POST /api/swarm/member` 直接调用，**不重复造校验逻辑**。 |
| `src/mcp/server.ts` & `hooks/stop-audit-check.mjs` | 确立了两项 M3 必须严格对齐的不变量：① `PRE_AUDIT` / `FINAL_AUDIT` 有效批准判定 SQL（仅认可 `coordinator` 签发且之后无更新 `ACCEPT_FIX` 的 `APPROVE`，且终审 ID 大于有效预审 ID）；② 无 `-wal` 的已关闭库以 `readOnly` + `?immutable=1` 打开，防止 SQLite 在只读查询时自行生成 `-wal`/`-shm` 副作用文件。 |
| `scripts/install-plugin.mjs` | 默认 `--mode sync` 拷贝轻壳文件到 `<HOME>/.gemini/config/plugins/x-swarm/`，并按内容 SHA-256 指纹追踪托管文件、重写 `mcp_config.json` / `hooks.json` 为仓库源码绝对路径。M3 沿用同一模式托管 `sidecar.json` 与 `assets/logo.svg`。 |
| `skills/xswarm/SKILL.md` | 已有 `disable-model-invocation: true` 与完整四阶段指令，M3 仅做极简补充（`plan.json` 维护与 App 内可选 `sidecar://` 胶囊提示）。 |

---

## 2. 本机 Antigravity Sidecar 协议实测报告

以下结论全部来自对本机 `<HOME>/.gemini/antigravity-cli/builtin/plugins/swarm/sidecars/swarm_board/`、`<HOME>/.gemini/antigravity/lib/node_modules/sidecar_sdk/`、`<HOME>/.gemini/antigravity-cli/builtin/skills/ui-plugin-navigation/SKILL.md`、本机运行态 Sidecar 进程参数以及 `agy 1.5.30 plugin validate --strict --json` 隔离临时目录实测（严格只读，未修改任何内置或全局配置）。

### 2.1 清单位置、命名空间与发现规则

| 维度 | 本机实测结论 |
| --- | --- |
| **清单路径** | 插件级 Sidecar 固定位于 `<plugin_dir>/sidecars/<sidecar-folder>/sidecar.json`（与内置 `plugins/swarm/sidecars/swarm_board/sidecar.json` 及本机第三方插件 `agy-capsule/sidecars/agy_capsule/sidecar.json` 一致）。 |
| **`plugin.json` 引用方式** | **`plugin.json` 不声明、也严禁声明 `"sidecars"` 字段**。实测在 `plugin.json` 加入 `"sidecars"` 会触发 warning `unknown field "sidecars" is ignored` 并使 `--strict` 失败；Sidecar 与 Hook/MCP/Skill/Rule 一样由目录约定自动发现。 |
| **全局 `sidecar-id`** | 插件内 Sidecar 的 ID 按 `<plugin-name>/<sidecar-folder>` 命名空间化。本插件选用目录 `sidecars/xswarm_board/sidecar.json`，对应 ID 为 **`x-swarm/xswarm_board`**。 |
| **数据与日志目录** | 宿主运行时按 `<appData>/sidecar_data/<plugin>/<sidecar>/logs/sidecar.log` 记录启动与标准输出日志。 |

### 2.2 `sidecar.json` 真实 Schema 与 `agy plugin validate` 校验行为

对照内置 `swarm_board/sidecar.json`、`agy-capsule/sidecar.json` 以及多组 `agy plugin validate --strict --json` 实测，合法的右侧栏 Web UI Sidecar 清单结构如下（全部采用 `snake_case`）：

```json
{
  "command": "node",
  "args": ["../../src/sidecar/server.ts"],
  "restart_policy": "always",
  "display_name": "X-Swarm",
  "description": "Live view of the x-swarm board, blind drafts, audit verdicts, roster and collaboration graph.",
  "has_web_ui": true,
  "ui_config": {
    "display_name": "X-Swarm",
    "views": [
      {
        "path": "/",
        "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        "title": "X-Swarm"
      }
    ]
  }
}
```

**实测校验规则与踩坑点**：

1. **必填项**：`command` 与 `builtin` 必须二选一，缺省报 error：`neither "command" nor "builtin" is set, so the sidecar can't start`。
2. **`restart_policy`**：仅允许 `"always"`、`"on-failure"`、`"never"`；非法值报 warning 并退化为 `"always"`。
3. **严格拒绝未知顶层字段**：实测写 `"cwd"`、`"ui_entrypoint"` 等均报 warning `unknown field "..." is ignored`，在 `--strict` 下失败。
4. **校验器盲区（须靠工程规范把关）**：
   - `agy plugin validate --strict` **不校核** `ui_config.views[].entrypoint` 枚举值（即使错写成 `"AUX_PANE"` 也退出 0），但 Antigravity App 右侧栏**严格要求完整枚举 `"SIDECAR_UI_ENTRYPOINT_AUX_PANE"`**；
   - `validate` **不检查** `args` 中的脚本路径是否存在。
5. **为何省略 `agent_permissions`**：原生 `antigravity_guide/references/app.md` 提示声明了参数或权限的 Sidecar 可能需要额外 UI 配置确认；本机实测 `agy-capsule` 省略 `agent_permissions` 后直接启用且通过 `--strict`。`x-swarm` 看板只读写本地 `.x-swarm/board.db`，不调用 `agentapi` 代发消息，省略 `agent_permissions` 最简且无配置阻力。

### 2.3 进程启动方式、运行时兼容性与 `cwd` 实测（关键发现）

1. **实际执行器并非系统 `node`**：实测本机运行中的 `swarm_board` 与 `agy_capsule` 进程，宿主对 `"command": "node"` 实际拉起的是：
   ```text
   /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper \
     --import=file://<HOME>/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js \
     <args...>
   ```
   即内置 Electron `44.9.1`（`ELECTRON_RUN_AS_NODE=1`）下的 **Node `v24.22.0`**。
2. **`.ts` 与 `node:sqlite` 真机验证通过**：已使用该 `Antigravity Helper` + `register_loader.js` 在独立临时 `cwd` 下实测运行 `.ts` 脚本，成功完成：
   - 原生 TypeScript 类型剥离直接执行；
   - 跨目录导入本仓库 `src/db/board.ts`、`src/mcp/tools.ts` 及 `zod`；
   - 调用 `node:sqlite` 的 `DatabaseSync` 与 `db.isTransaction`；
   - 通过 `import.meta.resolve('sidecar_sdk')` 精准解析到宿主 `sidecar_sdk/index.mjs` 所在路径，从而定位同目录的 `preload.js`。
3. **工作目录 `cwd` 与路径策略**：
   - 宿主启动 Sidecar 时将 `cwd` 设为 **`<plugin_dir>/sidecars/<sidecar-id>/`**（而非业务 Git 仓库）。
   - 仓库内 `sidecars/xswarm_board/sidecar.json` 使用相对路径 `"args": ["../../src/sidecar/server.ts"]`（直接解析到 `<repo>/src/sidecar/server.ts`，不依赖未证实运行时展开的 `${PLUGIN_ROOT}`）。
   - `scripts/install-plugin.mjs` 在 `--mode sync` 写入轻壳 `<config>/plugins/x-swarm/sidecars/xswarm_board/sidecar.json` 时，将 `args[0]` 改写为仓库绝对路径 `<source>/src/sidecar/server.ts`（与 M2 对 `mcp_config.json` / `hooks.json` 策略一致，已实测通过 `agy plugin validate --strict`）。

### 2.4 端口分配、鉴权 Token、`/preload.js` 与原生 HTTP + SSE 方案

实测 `sidecar_sdk/index.mjs` 与 `preload.js` 源码，宿主与 Sidecar 的通信契约如下：

| 机制 | 本机实测细节 | M3 落地策略 |
| --- | --- | --- |
| **端口分配** | 宿主注入 `ANTIGRAVITY_SIDECAR_WEB_PORT`（如 `52354`），服务端必须绑定 `127.0.0.1:<port>`。 | 优先读 `ANTIGRAVITY_SIDECAR_WEB_PORT`，独立运行/测试回退 `X_SWARM_SIDECAR_PORT` 或 CLI `--port`（默认 `0` 随机端口）。严格仅绑定 `127.0.0.1`。 |
| **UI 鉴权 Token** | 宿主注入 `ANTIGRAVITY_SIDECAR_UI_TOKEN`。前端 `preload.js` 从 `window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token` 或 URL query `?token=` 读取，并通过 `window.sidecar.fetch` 自动携带 `X-Sidecar-Token` 请求头。 | 与 `sidecar_sdk` 对齐：当 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 非空时，`POST /api/swarm/member` **强制校验** `X-Sidecar-Token` 头或 `?token=`（不符返回 `401`）；同时所有接口校验同源 `Origin`（拒绝跨站页面请求）。 |
| **为何不直接用 `SidecarApp`** | `sidecar_sdk/index.mjs` 的 `SidecarApp` 对每个路由都缓冲整个返回体并立即 `res.end()`，**不支持 SSE 流式推送**，且 M3 要求直接用 Node 原生 `http`。 | 服务端直接使用 `node:http` `createServer`，同时实现 `GET /preload.js`：运行时通过 `import.meta.resolve('sidecar_sdk')` 定位并读取宿主真实 `preload.js`；独立启动无 `register_loader.js` 时降级返回极简空桩，保证浏览器与单测无缝运行。 |
| **主题与宿主集成** | 宿主通过 `preload.js` 监听 `theme-change` 消息向 `:root` 注入 CSS 变量（`--background`、`--foreground`、`--primary` 等），并转发全局快捷键。 | `index.html` 引入 `<script src="/preload.js"></script>`，CSS 优先消费宿主变量，并通过 `--background` 亮度推算 `data-theme="light|dark"` 实现亮暗自适应。 |

### 2.5 工作区路径（`repo_root`）传递机制

Sidecar 是插件级常驻单进程（整个 Antigravity App 共享一个实例），宿主启动时不绑定单一业务仓库路径；而 `x-swarm` 的状态位于业务仓库 `<repo_root>/.x-swarm/board.db`。

经检查宿主 `preload.js`（第 42–105、681–717 行），Antigravity App 在 iframe 加载及用户切换项目/对话时，会通过 `postMessage({ type: 'workspace-change', payload: { workspaceUris: ['file:///...'] } })` 动态推送当前活跃工作区 URI，并向页面暴露：
- `window.sidecar.getWorkspaceUris(): Promise<string[]>`
- `window.sidecar.onWorkspaceChange(listener: (uris: string[]) => void): () => void`

**M3 工作区确定性解析顺序**：
1. **前端推送（Antigravity App 默认路径）**：前端监听 `getWorkspaceUris()` / `onWorkspaceChange()`，将 `file://` URI 解码为本地绝对路径数组，作为 repeatable query 参数 `?workspace=<path1>&workspace=<path2>` 传给后端（单个仓库也可直传 `?repo_root=<path>`）。后端在候选列表中优先选择已存在 `.x-swarm/board.db` 的仓库根目录，若都尚无则回退至首个合法目录并返回空态（持续监听直到 `/xswarm` 建库）。
2. **URL 参数覆盖（独立浏览器调试）**：页面 URL 支持 `?repo_root=/abs/path`，优先级高于 `workspaceUris`。
3. **服务端默认回退（单测与本地 CLI 调试）**：支持 `--repo-root <abs_path>` 或环境变量 `X_SWARM_REPO_ROOT`。

### 2.6 生命周期信号与 `sidecar://` 胶囊唤起

- **关闭信号**：宿主关闭或插件停用/重载时向 Sidecar 发送 `SIGTERM`（终端中断为 `SIGINT`）。由于 SSE 长连接会阻止 `http.Server.close()` 立即完成，服务端收到 `SIGTERM`/`SIGINT` 时必须先主动销毁所有 SSE 连接与定时器，再关闭 HTTP 监听并以退出码 `0` 退出；同时监听 `stdout`/`stderr` 的 `EPIPE` 错误防止宿主关闭日志管道引起意外重启循环。
- **`sidecar://` 胶囊唤起**：依据内置 `ui-plugin-navigation/SKILL.md`，在 Antigravity App 对话中输出标准 Markdown 链接：
  ```markdown
  [X-Swarm](sidecar://x-swarm/xswarm_board/)
  ```
  桌面端会将其渲染为一键开关右侧 `AUX_PANE` 面板的胶囊按钮。**实测边界**：该链接仅在 Antigravity Desktop App 生效，终端 CLI 无法打开；仅在插件已启用运行且刚初始化或续办 `/xswarm` 时输出一次，不重复刷屏。

---

## 3. M3 目录与文件清单（严格遵守复杂度预算）

### 3.1 新增核心文件（9 个文件，目标总计 ~950–1,080 行，预算 6~10 文件 / 600~1200 行）

| 序号 | 路径 | 预估行数 | 职责 |
| --- | --- | --- | --- |
| 1 | `sidecars/xswarm_board/sidecar.json` | ~20 | Sidecar 清单，声明 `AUX_PANE` 视图与 `../../src/sidecar/server.ts` 入口 |
| 2 | `assets/logo.svg` | ~10 | 极简单色矢量图标，消除 `validate` 通用图标 note 并供右侧栏 Tab 显示 |
| 3 | `src/sidecar/snapshot.ts` | ~170 | `repo_root` 安全解析、只读 SQLite 快照查询、阶段与 3 轮熔断推导、盲思分组/锁态脱敏、`plan.json`（<= 64 KiB）读取降级、以及复用 M1 的成员热切写回辅助 |
| 4 | `src/sidecar/sse.ts` | ~85 | 按 `repo_root` 管理的轻量 SSE Hub（仅在有活跃连接时以 1s 周期探测轻量变更指纹、写操作后即时广播、20s 心跳、断开与关闭全清理） |
| 5 | `src/sidecar/server.ts` | ~165 | 原生 `node:http` 服务（仅绑 `127.0.0.1`）、`/preload.js` 动态供给、静态资源与 5 条 HTTP/SSE 路由、Token/Origin 鉴权、导出 `createSidecarServer()` 与 `SIGTERM`/`SIGINT` 优雅退出 |
| 6 | `src/sidecar/web/index.html` | ~85 | 零构建单页壳：引入 `/preload.js`、`styles.css`、ES Module `app.js`；顶部状态栏、4 主标签页（Overview / Board / Members / Graph）、按需 Raw 抽屉与空状态骨架 |
| 7 | `src/sidecar/web/styles.css` | ~175 | 宿主 CSS 变量自适应样式（亮/暗主题、360px 窄栏优先布局、盲思对比双列、裁决语义徽章、无外链字体强依赖） |
| 8 | `src/sidecar/web/app.js` | ~235 | 零构建原生 ES Module 主控：工作区发现、SSE 订阅与失败降级轮询、零 `innerHTML` 安全 DOM 渲染（Overview / Board / Members / Raw 抽屉）、成员热切表单提交 |
| 9 | `src/sidecar/web/graph.js` | ~95 | 零外部库原生 SVG 协作与点名/交接图（`createElementNS` 按需渲染，仅 Graph 标签激活时绘制） |

> **调用链深度约束（≤ 3 层）**：
> - 读链路：`server.ts` 路由 → `snapshot.ts` 查询函数 → `node:sqlite` / `node:fs`（2 层）
> - 推送链路：`sse.ts` 定时器或通知 → `snapshot.ts` 指纹/快照 → `ServerResponse.write`（2 层）
> - 热切写链路：`server.ts` `POST /api/swarm/member` → `snapshot.ts` `switchSwarmMember` → `src/db/board.ts` `switchMember`（3 层，零中间抽象）

### 3.2 对现有文件的最小增量改动

| 现有文件 | 最小增量内容 |
| --- | --- |
| `plugin.json` | 仅更新 `"version": "0.3.0"` 并添加 `"logo": "assets/logo.svg"`（严禁添加 `"sidecars"` 字段）。 |
| `scripts/install-plugin.mjs` | 将 `assets/logo.svg` 与 `sidecars/xswarm_board/sidecar.json` 加入托管清单 `files`/`dirs`；在 `--mode sync` 拷贝时把 `sidecar.json` 的 `args[0]` 改写为 `join(source, 'src/sidecar/server.ts')`；保留现有指纹保护与卸载清理。 |
| `skills/xswarm/SKILL.md` | 仅追加两段极简指引（约 8~12 行）：① 建队/改目标/拆任务时顺手写入或更新 `.x-swarm/plan.json`（<= 64 KiB，仅 `goal`/`tasks`/`threads`，绝不引入 `narrator`）；② 在 Antigravity App 首次公示编队时可附带一次 `[X-Swarm](sidecar://x-swarm/xswarm_board/)` 胶囊提示（CLI 终端不输出）。 |
| `src/db/*`、`src/mcp/*`、`src/drivers/*`、`src/orchestrator/*`、`hooks/*` | **零改动**（直接复用既有导出 `openBoardDb`、`immediate`、`requireActive`、`switchMember`、`schemas.switch_member`、`BoardError`）。 |

### 3.3 M3 测试文件（不计入核心文件数）

- `tests/sidecar-snapshot.test.ts`：快照、盲思锁态/解锁、阶段与熔断计算、`plan.json` 边界、成员热切复用校验单元测试。
- `tests/sidecar-http.test.ts`：本地 `127.0.0.1` HTTP + SSE 集成测试、鉴权与跨源防护、连接断开清理、`SIGTERM` 优雅退出、以及本机 `Antigravity Helper` 兼容性冒烟。
- `tests/plugin-install.test.ts`：小幅补充 `sidecar.json` 与 `assets/logo.svg` 在 sync/symlink 安装与卸载时的断言。

---

## 4. 轻量本地 HTTP + SSE 接口契约

所有接口仅监听 `127.0.0.1`，响应头统一附带 `Cache-Control: no-store`（静态资源可 `no-cache`）且**不发送 `Access-Control-Allow-Origin: *`**。

### 4.1 公共仓库定位与只读打开约定

- **入参**：
  - `GET` 接口支持 `?repo_root=<abs_path>` 或可重复 `?workspace=<abs_path>`（按传入顺序优先命中含 `.x-swarm/board.db` 的根目录，否则取首个合法目录），以及可选 `?swarm_id=<id>`（缺省取 `ORDER BY updated_at DESC, rowid DESC LIMIT 1` 最新 Swarm）。
  - 全部缺省时回退服务端 `--repo-root` / `X_SWARM_REPO_ROOT`。
- **路径安全校验**：必须为绝对路径，拒绝相对穿越；对 `.x-swarm`、`.x-swarm/board.db`、`.x-swarm/plan.json` 执行 `lstatSync`，凡软链一律拒绝（视作无效或返回 `400`）。
- **零副作用只读打开**：
  - `board.db` 不存在时直接返回 `200` 空态对象（`empty: true`），**绝不**创建目录或空库。
  - `board.db` 存在且**不存在** `board.db-wal` 时，使用 `new DatabaseSync('file:' + encodedPath + '?immutable=1', { readOnly: true })` 打开；存在 `board.db-wal` 时，使用 `new DatabaseSync(dbPath, { readOnly: true })` 并以 `PRAGMA busy_timeout = 2000; BEGIN;` 取单事务一致快照。

### 4.2 `GET /api/swarm`

返回当前 Swarm 元数据、阶段、3 轮熔断/HALTED 状态、成员列表与 `plan.json` 概览。

- **无工作区或无 Swarm 空态（`200 OK`）**：
  ```json
  {
    "empty": true,
    "reason": "NO_WORKSPACE" | "NO_BOARD" | "NO_SWARM",
    "repo_root": "/abs/path" | null,
    "version": "empty",
    "swarm": null,
    "stage": null,
    "circuit_breaker": null,
    "members": [],
    "counts": { "events": 0, "verdicts": 0, "blind_locked": 0, "working": 0 },
    "plan": { "status": "missing", "error": null, "updated_at": null, "data": null }
  }
  ```
- **正常快照（`200 OK`）**：
  ```json
  {
    "empty": false,
    "reason": null,
    "repo_root": "/abs/path/to/repo",
    "version": "<swarm_id>:<status>:<max_event_id>:<max_verdict_id>:<members_rev>:<plan_rev>",
    "swarm": {
      "id": "uuid",
      "goal": "目标描述",
      "preset_name": "default-ultra",
      "repo_root": "/abs/path/to/repo",
      "base_commit": "abc1234...",
      "status": "ACTIVE",
      "halted_reason": null,
      "created_at": "2026-12-15T01:00:00.000Z",
      "updated_at": "2026-12-15T01:05:00.000Z"
    },
    "stage": {
      "current": "PRE_AUDIT",
      "pre_audit_approved": false,
      "final_audit_approved": false,
      "open_worktrees": 0
    },
    "circuit_breaker": {
      "limit": 3,
      "halted": false,
      "halted_reason": null,
      "stages": [
        { "stage": "PRE_AUDIT", "accept_fix_rounds": 1, "rounds": [1], "approved": false },
        { "stage": "FINAL_AUDIT", "accept_fix_rounds": 0, "rounds": [], "approved": false }
      ]
    },
    "members": [
      {
        "member_id": "worker_a",
        "role": "worker",
        "driver": "claude",
        "model": "opus",
        "effort": "high",
        "mode": "write",
        "status": "waiting",
        "session_id": "sess_...",
        "worktree_path": null,
        "branch_name": null,
        "updated_at": "2026-12-15T01:02:00.000Z"
      }
    ],
    "counts": { "events": 12, "verdicts": 3, "blind_locked": 0, "working": 0 },
    "plan": {
      "status": "ok",
      "error": null,
      "updated_at": "2026-12-15T01:01:00.000Z",
      "data": { "goal": { "title": "...", "line": "..." }, "tasks": {}, "threads": [] }
    }
  }
  ```
- **阶段推导规则（纯从 `board.db` 确定性推导）**：
  - `pre_audit_approved` / `final_audit_approved` 复用 M2 相同 SQL（`coordinator` 签发且之后无更新 `ACCEPT_FIX` 的 `APPROVE`，且终审 ID > 有效预审 ID）。
  - 优先级：`swarm.status === 'COMPLETED'` → `COMPLETED`；`final_audit_approved` → `READY_TO_FINISH`；存在 `FINAL_AUDIT` 事件或裁决 → `FINAL_AUDIT`；`pre_audit_approved` 或存在 `EXECUTION` 事件或非空 `worktree_path` → `EXECUTION`；存在 `PRE_AUDIT` 事件或裁决 → `PRE_AUDIT`；存在 `DESIGN_BLIND` 或 `blind_draft` 事件 → `DESIGN_BLIND`；否则 `'INIT'`。
- **`plan.json` 降级枚举**：`status` 为 `'ok' | 'missing' | 'too_large' | 'invalid'`。单文件字节上限严格 **65,536 字节（64 KiB）**，超限、软链或 JSON/字段非法均返回 `data: null` 与简短 `error` 原因，不阻塞接口返回 `200`。

### 4.3 `GET /api/swarm/messages`

返回消息板事件流、盲思锁态/解锁双线方案、以及 `audit_verdicts` 裁决记录。

- **Query 参数**：`repo_root` / `workspace`、`swarm_id?`、`after_id?`（整数 >= 0，默认 `0`）、`limit?`（整数 `1..500`，默认 `200`）、`stage?`、`event_type?`。
- **响应（`200 OK`）**：
  ```json
  {
    "empty": false,
    "repo_root": "/abs/path/to/repo",
    "swarm_id": "uuid",
    "version": "...",
    "events": [
      {
        "id": 1,
        "sender_id": "coordinator",
        "target_id": "worker_a",
        "event_type": "message",
        "stage": "DESIGN_BLIND",
        "round": 1,
        "blind_group": null,
        "blind_locked": 0,
        "payload": { "content": "...", "metadata": {} },
        "created_at": "..."
      }
    ],
    "next_after_id": 12,
    "truncated": false,
    "blind_groups": [
      {
        "blind_group": "design-r1",
        "stage": "DESIGN_BLIND",
        "round": 1,
        "locked": true,
        "submitted_members": ["worker_a"],
        "expected_members": ["worker_a", "worker_b"],
        "revealed_at": null,
        "drafts": [
          {
            "event_id": 4,
            "sender_id": "worker_a",
            "locked": true,
            "content": null,
            "content_bytes": 2410,
            "created_at": "..."
          }
        ]
      }
    ],
    "verdicts": [
      {
        "id": 1,
        "stage": "PRE_AUDIT",
        "round": 1,
        "reviewer_id": "coordinator",
        "target_member_id": "worker_a",
        "verdict": "REJECT_OVERENGINEERING",
        "reason": "...",
        "finding_ref": "F-01",
        "created_at": "..."
      }
    ]
  }
  ```
- **盲思隔离脱敏保证**：
  - 当 `event_type === 'blind_draft'` 且 `blind_locked === 1` 时，`events[]` 中该条 `payload` 仅返回 `{ locked: true, blind_group, content_bytes }`，`blind_groups[].drafts[].content` 为 `null`——前端只展示“隔离锁定中”状态，绝不提前泄露单边草案正文；
  - 当 `blind_reveal` 将 `blind_locked` 置为 `0` 后，`blind_groups[].locked` 变为 `false`，并携带所有提交成员的完整 `content` 与 `revealed_at`，供 Board 双线对比渲染。

### 4.4 `GET /api/swarm/raw`

调试用原始快照（仅在用户点击 Raw 抽屉时按需请求，**不随 SSE 推送**）。

- **响应（`200 OK`）**：
  ```json
  {
    "empty": false,
    "repo_root": "/abs/path/to/repo",
    "swarm_id": "uuid",
    "tables": {
      "swarm": { "...": "..." },
      "members": [ "..." ],
      "board_events": [ "..." ],
      "audit_verdicts": [ "..." ]
    },
    "plan": { "status": "ok", "raw": "{...}", "error": null },
    "truncated": false
  }
  ```
- **安全与体积上限**：`board_events` 最多返回最新 500 条（超限时 `truncated: true`）；仍对 `blind_locked === 1` 的 `payload_json` 做脱敏占位（`{"locked":true,"content_bytes":N}`）；`plan.raw` 不超过 64 KiB。

### 4.5 `GET /api/swarm/events`（SSE 实时推送）

- **Query 参数**：`repo_root` / `workspace`、`swarm_id?`、可选 `token?`（当客户端环境透传时）。
- **响应头**：
  ```http
  Content-Type: text/event-stream; charset=utf-8
  Cache-Control: no-cache, no-transform
  Connection: keep-alive
  X-Accel-Buffering: no
  ```
- **事件类型**：
  1. `event: snapshot`：连接建立瞬间立即推送一次当前 `GET /api/swarm` 同构 JSON，消除首屏等待；
  2. `event: update`：检测到 `board.db` 或 `plan.json` 版本变化，或 `POST /api/swarm/member` 写回成功后立即推送，载荷为 `{ "reason": "db_change" | "plan_change" | "member_switched", "swarm": <GET /api/swarm 载荷> }`（前端直接更新 Header/Overview/Members，并在 `counts.events`、`counts.verdicts` 或 `counts.blind_locked` 变化时拉取 `/api/swarm/messages`）；
  3. 注释心跳：每 `20_000 ms` 发送 `: ping\n\n` 保活。
- **轻量变更检测策略（零 `chokidar`、零额外状态存储）**：
  - `sse.ts` 在内存中维护 `Map<watchKey, { clients: Set<ServerResponse>, lastVersion: string, timer, heartbeat }>`，仅记录客户端集合与上次版本号字符串，不缓存业务副本。
  - **按需启动、零空转**：仅当 `clients.size > 0` 时启动 `1000 ms` 轻量探测定时器；最后一个客户端断开时立即 `clearInterval` 并移除 Map 条目，无面板打开时 0 CPU 轮询。
  - **探测逻辑**：每次 tick 对 `board.db`、`board.db-wal`、`plan.json` 做 `lstatSync`；当 DB 存在时执行单次只读轻量版本标量查询（最新 `swarm` 的 `id/status/updated_at`、`MAX(board_events.id)`、`COUNT(*)` 锁定盲思数、`MAX(audit_verdicts.id)`、`MAX(members.updated_at)`），与 `plan.json` 的 `mtimeMs:size:ino` 拼出稳定版本串 `version`（耗时 < 1ms，避免 macOS APFS 下同大小原地 WAL 写漏检）。
  - **写后即推**：`POST /api/swarm/member` 事务提交后立即调用 `sseHub.notify(repoRoot, 'member_switched')`，亚 10ms 触达所有订阅端。
  - **连接上限与断开清理**：单服务最大同时连接数上限 `32`（超出返回 `503` 防泄漏）；监听 `req.on('close')`、`res.on('close')`、`res.on('error')` 幂等移除客户端并回收定时器；收到 `SIGTERM`/`SIGINT` 时立即遍历关闭所有 `res.end()`。
- **前端传输降级兜底**：前端默认使用 `EventSource`；若在特定宿主代理下连续 3 次出错，自动切换为 2.5s 轻量轮询（`GET /api/swarm`），并每 30s 尝试恢复 SSE，顶部状态灯清楚标示 `Live · SSE` 或 `Live · Poll`。

### 4.6 `POST /api/swarm/member`（右侧栏在线热切成员）

- **鉴权与安全**：
  - 若 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 已设置，必须匹配请求头 `X-Sidecar-Token` 或 query `token`（否则 `401`）；
  - 校验 `Origin` 头（若存在，仅允许同源 `127.0.0.1` / `localhost` / `plugin:`，否则 `403`）；
  - 请求体上限 `8 KiB`（超出返回 `413`）。
- **请求体 JSON**：
  ```json
  {
    "repo_root": "/abs/path/to/repo",
    "swarm_id": "可选，缺省取最新 Swarm",
    "member_id": "worker_a",
    "driver": "agy",
    "model": "gemini-4-neon-high",
    "effort": null
  }
  ```
- **执行链路（严格复用 M1）**：
  1. 用 `schemas.switch_member.parse({ member_id, driver, model, effort })` 校验参数；
  2. 校验 `repo_root` 必须为包含 `.git` 且 `.x-swarm/board.db` 非软链的真实本地仓库；
  3. 调用 `openBoardDb(dbPath)` 并在 `immediate(db, ...)` 写事务内执行：`requireActive(db, swarmId)` → 核验 `swarm.repo_root === realRoot` → 调用 `switchMember({ db, swarmId, callerId: 'coordinator' }, parsed)`（自动拦截 `status === 'working'`、跨厂商清空 `session_id`、更新 `members` 表并写 `member_switched` 事件）；
  4. `finally` 关闭数据库，并立即 `sseHub.notify(realRoot, 'member_switched')` 广播全端。
- **成功响应（`200 OK`）**：
  ```json
  {
    "member_id": "worker_a",
    "previous_driver": "claude",
    "driver": "agy",
    "model": "gemini-4-neon-high",
    "effort": null,
    "session_cleared": true,
    "updated_at": "2026-12-15T01:10:00.000Z",
    "notice": null
  }
  ```
  当 `member_id === 'coordinator'` 时，`notice` 返回 `"已更新台账；主控当前会话模型需在 Antigravity 客户端切换或重启后生效"`（与 `skills/xswarm/SKILL.md` 语义一致）。
- **错误状态码映射**：
  - `400`：JSON 格式错、`ZodError`、`INVALID_ARGUMENT`
  - `401`：Token 缺失或无效
  - `403`：非法跨源 `Origin`
  - `404`：`UNKNOWN_SWARM`、`UNKNOWN_MEMBER`、`board.db` 不存在
  - `409`：`MEMBER_BUSY`（成员正在 `working`）、`SWARM_HALTED`、`SWARM_INACTIVE`
  - `413`：请求体超过 `8 KiB`

---

## 5. Overview v2（`plan.json`）极简契约

参考本机原生 `swarm_pane/SKILL.md` 的极简设计，不引入独立 `narrator` 角色，仅由主控在编队或调整任务时顺手维护单个轻量文件：

- **文件路径**：`<repo_root>/.x-swarm/plan.json`（常规文件、非软链，UTF-8 上限 **64 KiB**）。
- **JSON 结构**：
  ```json
  {
    "goal": {
      "title": "实现 M3 原生侧边栏看板",
      "line": "补齐本地 HTTP/SSE 服务与零构建四视图前端。"
    },
    "tasks": {
      "worker_a": "实现 snapshot、sse 与原生 http 服务",
      "worker_b": "实现四视图零构建前端与 SVG 协作图",
      "v1": "预审与终审安全/契约边界"
    },
    "threads": [
      {
        "id": "t-server",
        "title": "本地数据与实时流",
        "goal": "直连 board.db 与 plan.json，提供快照、SSE 与成员热切。",
        "tasks": ["worker_a"]
      },
      {
        "id": "t-web",
        "title": "右侧栏四视图界面",
        "goal": "原生 DOM/SVG 展示进度、盲思对比与成员配置。",
        "tasks": ["worker_b", "v1"]
      }
    ]
  }
  ```
- **字段约束与降级规则**：
  - `goal`：`{ title: string, line?: string }`（`title` 建议简短摘要，`line` 一句话补充）；
  - `tasks`：`Record<member_id, string>`，一句话说明各成员职责；
  - `threads`：1~6 个按交付成果划分的工作线 `{ id, title, goal?, tasks: member_id[] }`；
  - **严禁写入状态、阻塞项、裁决结果或进度百分比**：所有运行态事实均由前端把 `plan.json` 与 `board.db` 的 `members`/`stage`/`circuit_breaker` 实时合流展示；
  - 缺省、超 64 KiB 或损坏时，Overview 自动回退使用 `swarms.goal` 与 `members` 列表展示，不报错、不白屏。
- **`skills/xswarm/SKILL.md` 极简补充（不增新角色）**：
  - 在「定位与编队」补充一条：建队后及目标/分工变更时，主控顺手将 `goal`/`tasks`/`threads` 写入 `<repo_root>/.x-swarm/plan.json`（<= 64 KiB，仅写目标与分工，不写状态；严禁为此新增 `narrator` 成员）；在 Antigravity App 中首次公示编队时可附带一次 `[X-Swarm](sidecar://x-swarm/xswarm_board/)` 打开右侧看板。

---

## 6. 零构建单页前端设计（`src/sidecar/web/`）

遵循 Antigravity 原生 `swarm_board` 的低噪声单色风格：零构建、零框架、零外链依赖，支持 360px 窄右侧栏到宽屏自适应，实时响应宿主亮/暗主题切换。

### 6.1 公共壳与导航
- **Sticky Header**：标题（优先 `plan.goal.title`，回退 `swarms.goal`）、Swarm 状态徽章（`ACTIVE` / `COMPLETED` / `HALTED` / `FAILED`）、实时连接状态灯（`Live · SSE` / `Poll` / `Offline`）、仓库目录名提示，以及右上角紧凑 `Raw` 按钮（按需展开/收起只读原始快照抽屉并支持复制）。
- **4 个主标签页**（带计数徽章，支持 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘切换）：**Overview** | **Board** | **Members** | **Graph**。
- **空状态兜底**：无工作区、无 `board.db` 或无 Swarm 时展示简洁引导卡片（说明待在当前仓库触发 `/xswarm` 后自动点亮），并维持 SSE 监听实现建队后无刷新自动切换。

### 6.2 四个核心视图的信息密度与交互细节

| 视图 | 核心信息密度 | 交互与视觉重点 |
| --- | --- | --- |
| **1. Overview** | ① 当前阶段进度条（`DESIGN_BLIND` → `PRE_AUDIT` → `EXECUTION` → `FINAL_AUDIT` → `COMPLETED`）与两道 `APPROVE` 门禁状态、未清理 Worktree 数；<br>② 3 轮未收敛熔断进度条（展示 `PRE_AUDIT` / `FINAL_AUDIT` 的 `ACCEPT_FIX` 不同轮次数 `N/3`）；<br>③ 活跃摘要或 `HALTED` 强告警横幅；<br>④ `plan.json` 目标与 `threads` 任务线卡片。 | - `HALTED` 时顶部醒目红色告警栏展示 `halted_reason` 与三选一人工处置提示（拍板重置 / 换人重做 / 授权清理）；<br>- 每个 `thread` 下的成员胶囊直接挂载 `board.db` 实时状态点（绿=working、空心=waiting、红=error、灰=stopped）；<br>- `plan.json` 缺失/超限/损坏时降级展示 `swarms.goal` + 温和状态提示，不中断其他信息。 |
| **2. Board** | ① 顶置盲思隔离区 / 解锁双线方案对比卡；<br>② 按时间正序的消息与系统事件流（`message`、`user_feedback`、`member_switched`、`blind_revealed`、`swarm_halted`）；<br>③ 红队审查与主控裁决卡片（`audit_verdicts` 关联高亮）。 | - 阶段筛选 + 类型筛选（全部 / 消息 / 盲思 / 裁决）+ `Follow` 自动滚底开关（手动上滚自动取消跟随，出现「最新」回底按钮）；<br>- **盲思锁态**：`blind_locked=1` 显示锁定盾标、已提交成员列表与“隔离中，等待 `blind_reveal` 开牌”提示，不显示草案内容；<br>- **解锁双线对比**：`blind_locked=0` 后以双栏对比布局（窄屏 360px 自动切换上下堆叠）并排展示同组各成员草案，长文本默认折叠配「展开全文」；<br>- **裁决高亮**：`ACCEPT_FIX`（红/琥珀左边框+标签）、`REJECT_OVERENGINEERING`（靛紫高亮+标签）、`DEFER`（中性蓝灰）、`APPROVE`（绿色放行），均完整展示 `stage`、`round`、`finding_ref`、`target_member_id` 与 `reason`。 |
| **3. Members** | 每个成员一张紧凑卡片：角色徽章（`coordinator` / `worker` / `verifier`）、读写模式（`write` / `readonly`）、运行状态灯、当前 `driver` / `model` / `effort`、`session_id` 状态（已建会话显示短码 + 完整 ID `title` 悬浮；空值显示「未建会话」）、以及绑定 `branch_name` / `worktree_path`。 | - **在线热切表单**：内嵌 `driver` 下拉（`agy` / `claude` / `codex`）、`model` 文本输入（附常用模型 `<datalist>` 联想，留空代表 `null`）、`effort` 下拉（`default(null)` / `none` / `low` / `medium` / `high` / `xhigh` / `max`）与「应用」按钮；<br>- 成员为 `working` 或 Swarm 非 `ACTIVE` 时控件置灰并标明原因；<br>- 切换跨厂商前/后清晰提示“换厂商已清空旧会话”，修改 `coordinator` 后弹出后端 `notice` 提示（仅更新台账）。 |
| **4. Graph** | 轻量原生 SVG 协作与点名/交接关系图：成员胶囊节点（状态圆点 + 名称 + 驱动副标）、消息板定向点名边（实线箭头 + 次数）、红队裁决指向边（虚线/语义色箭头）、盲思组标识。 | - **严格按需渲染**：仅在 Graph 标签处于激活态时执行布局与 SVG DOM 构建；切离标签后挂起绘制；<br>- 固定分层几何布局（Coordinator 居顶、Workers 居中、Verifier 居底，自动适配 360px 窄屏 `viewBox`）；<br>- 点击节点可高亮相关出入边并在图底状态条显示该成员点名/裁决计数。 |

---

## 7. 安全与运行底线

1. **严格仅绑定本地回环 `127.0.0.1`**：禁止绑定 `0.0.0.0` 或任何可路由网卡；远端访问完全交由 Antigravity 宿主网关处理。
2. **写接口鉴权与跨源防护**：当 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 存在时，`POST /api/swarm/member` 强制校验 `X-Sidecar-Token`（或 `?token=`）；所有 API 校验 `Origin` 头（拒绝非 `127.0.0.1`/`localhost`/`plugin:` 来源）；限制 POST 请求体上限 `8 KiB`。
3. **路径与只读副作用防护**：
   - `repo_root` 必须为绝对路径；`.x-swarm`、`board.db`、`plan.json` 任一为软链均拒绝；
   - 无 DB / 无 Swarm 时只返回空态 JSON，绝不在只读请求或 SSE 探测中创建目录、DB 或 `-wal`/`-shm` 文件；
   - `plan.json` 严格限制 `<= 64 KiB`，读取异常一律降级；
   - 未开牌盲思草案（`blind_locked = 1`）在服务端即脱敏，绝不通过 API 或 Raw 提前泄露正文。
4. **前端严格防 XSS**：
   - 全程禁用未转义 `innerHTML` / `outerHTML` / `insertAdjacentHTML`（M3 规范建议**彻底零 `innerHTML`**，所有文本节点使用 `document.createElement` + `textContent`，SVG 使用 `document.createElementNS` + 白名单属性）；
   - `index.html` 设置严格 CSP `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'">`。
5. **进程生命周期与防泄漏**：
   - 捕获 `SIGTERM` / `SIGINT`：立即关闭全部 SSE 客户端连接、清除所有 `setInterval` 定时器、关闭 HTTP Server、以退出码 `0` 退出；
   - 对 `process.stdout` / `process.stderr` 安装 `EPIPE` 忽略防护，避免宿主关闭管道引发进程崩溃重启风暴；
   - 单实例 SSE 最大连接数硬上限 `32`，客户端断开即时回收。

---

## 8. Explicit Non-Goals（M3 严禁实现与防过度设计红线）

> **同步说明（v0.4.0+）**：下表第 **3** 条（允许临时 `activity.json` 活动摘要，仍禁建第二套 DB 或 `narrator`）、第 **4** 条（升级为本地单工作区控制面并加固鉴权，仍禁远程公网/多租户/多项目大盘）、第 **5、6** 条（M3 初版不改 M1 及 600–1,200 行预算已归档）及第 **10** 条（时间轴回放与像素蜜蜂已在 v0.4.0 正式引入，仍禁 GIF 导出、沙箱自定义 HTML 与远程多机桥接）已按顶部 **§0** 更新；第 **1、2、7、8、9** 条继续严格生效。

### 8.1 核心红线（M3 初始版本记录）

1. **严禁引入前端构建链与重型框架**：禁止 React / Vue / Svelte / Next.js / Vite / Webpack / esbuild 前端打包 / Tailwind / D3 / Cytoscape；前端一律使用零构建的原生 HTML + ES Module JS + 极简 CSS。
2. **严禁新增第三方后端依赖**：禁止引入 Express / Fastify / Koa / Socket.io / `chokidar` 等库；服务端直接使用 Node 原生 `http` 与现有 SQLite 驱动，M3 新增第三方 npm 依赖必须为 **0**。
3. **严禁引入第二套状态存储或 `narrator` 播报 Agent**：所有状态严格以 `.x-swarm/board.db` 和轻量 `.x-swarm/plan.json`（<= 64 KiB）为准，严禁新增数据库表冗余副本或独立监听进程。
4. **严禁重构成 Web 版远程控制台**：不做用户鉴权体系、多租户、远程公网访问、历史多项目聚合大盘、主题编辑器或可拖拽布局引擎；只服务当前工作区的 Antigravity App 右侧栏。
5. **严禁借机大改 M1 内核或 M2 Hook**：除必要的极小导出/辅助函数（本方案经盘点甚至可对 M1/Hook 实现**零改动**）与 `plugin.json`/`SKILL.md`/`install-plugin.mjs` 最小增量适配外，不得重构既有 M1/M2 代码。
6. **定量复杂度预算**：M3 新增核心源码文件控制在 **6~10 个文件**（不含测试，本方案为 **9 个**），总代码量控制在 **600~1200 行**（含前端 HTML/CSS/JS），服务端单条调用链不超过 **3 层**。

### 8.2 本机实测补充红线

7. **严禁在 `plugin.json` 中写 `"sidecars"` 或在 `sidecar.json` 中写未知键（如 `"cwd"`、`"ui_entrypoint"`）**：`agy 1.5.30 --strict` 会直接报错/告警失败；`entrypoint` 严禁简写为 `"AUX_PANE"`，必须写完整枚举 `"SIDECAR_UI_ENTRYPOINT_AUX_PANE"`。
8. **严禁使用 `SidecarApp`（`sidecar_sdk`）托管 HTTP 主服务**：其不支持 SSE 流式响应；仅通过 `import.meta.resolve('sidecar_sdk')` 按需读取宿主 `/preload.js`。
9. **严禁在 `sidecar.json` 中引入 `agent_permissions` 或通过 `agentapi` 反向给会话发消息**：M3 看板只读状态并通过现有 M1 SQLite 事务热切成员，不侵入对话流、不弹出额外宿主权限审批。
10. **严禁复刻原生 `swarm_board` 的重型特性**：不做 GIF 动画导出、不做时间轴回放播放器、不做沙箱 iframe 自定义 HTML（`view.html`）、不做截图时间线与多机远程 board 桥接。

---

## 9. M3 验收用例与发布清单

### 9.1 M3 单元测试（`tests/sidecar-snapshot.test.ts`）
- [ ] **空态与零副作用**：无目录、无 `.git`、无 `board.db`、软链 `.x-swarm` 均返回合法空态且不创建任何目录/文件；已关闭的无 WAL `board.db` 读取后不生成 `-wal`/`-shm`。
- [ ] **阶段与熔断计算**：依次覆盖 `INIT` → `DESIGN_BLIND` → `PRE_AUDIT` → `EXECUTION` → `FINAL_AUDIT` → `COMPLETED`；验证 `v1` 越权 `APPROVE` 不算放行、`ACCEPT_FIX` 在 `APPROVE` 之后使放行失效、同阶段 3 个不同轮次 `ACCEPT_FIX` 触发 `HALTED` 并在快照中准确呈现 `3/3`。
- [ ] **盲思隔离与双线解锁**：`blind_locked=1` 时 `events` 与 `blind_groups` 均脱敏不泄露正文；`blind_reveal` 后返回完整双线方案与 `revealed_at`。
- [ ] **`plan.json` 边界降级**：正常解析、`missing` 缺省、`> 64 KiB`（`too_large`）、非法 JSON（`invalid`）、软链拒绝均不中断 `/api/swarm` 返回 `200`。
- [ ] **成员热切逻辑**：空闲成员同厂商改模型保留 `session_id`；跨厂商切换清空 `session_id` 并写 `member_switched`；`working` 成员抛出 `MEMBER_BUSY`；`HALTED` Swarm 抛出 `SwarmHaltedError`；非法 `driver`/`effort` 被 Zod 拒绝；切换 `coordinator` 返回台账提示 `notice`。

### 9.2 本地 HTTP + SSE 集成测试（`tests/sidecar-http.test.ts`）
- [ ] **监听与静态资源**：`createSidecarServer({ port: 0 })` 绑定在 `127.0.0.1`；`GET /`、`/preload.js`、`/styles.css`、`/app.js`、`/graph.js` 返回正确状态码、Content-Type 与安全响应头；扫描前端源码确认零 `innerHTML` / `insertAdjacentHTML`。
- [ ] **核心 API 契约**：实测 `GET /api/swarm`、`GET /api/swarm/messages`、`GET /api/swarm/raw`、`POST /api/swarm/member` 的正常路径与错误码（`400`/`401`/`403`/`404`/`409`/`413`）。
- [ ] **多 Workspace 候选解析**：传 `?workspace=/no-swarm&workspace=/has-swarm` 自动命中含 `board.db` 的仓库。
- [ ] **SSE 端到端实时流**：连接 `GET /api/swarm/events` 立即收到 `event: snapshot`；向 SQLite 追加事件或更新 `plan.json` 后在 2 秒内收到 `event: update`；调用 `POST /api/swarm/member` 后立即收到 `reason: "member_switched"` 广播；断开所有客户端后确认活跃连接数归 `0` 且后台检测定时器已停止。
- [ ] **进程优雅退出与宿主运行时验证**：真实子进程在持有活跃 SSE 连接时收到 `SIGTERM`，2 秒内以退出码 `0` 退出；若本机存在 `Antigravity Helper`，验证以 `ELECTRON_RUN_AS_NODE=1` + `register_loader.js` 可直接启动 `src/sidecar/server.ts` 并成功拉起 `/preload.js` 与 `/api/swarm`。

### 9.3 M1 + M2 + 安装器回归与静态校验
- [ ] `npx tsc --noEmit`：退出 `0`，0 错误。
- [ ] `node --test tests/*.test.ts`：M1（19）+ M2（20）+ M3 全部通过，0 失败 / 0 跳过。
- [ ] `agy plugin validate . --strict --json`：退出 `0`，`components.sidecars === 1`，`findings` 为空数组（0 error / 0 warning / 0 note）。
- [ ] 隔离临时 `HOME` 实测 `node scripts/install-plugin.mjs`（`sync` 与 `symlink` 及 `--uninstall`）：`sidecars/xswarm_board/sidecar.json` 正确改写绝对入口路径、通过 `agy plugin validate --strict` 且卸载无残留。
- [ ] 统计新增核心源码文件数（6~10 个）、总代码行数（600~1200 行）及 `package.json` 新增第三方依赖数（0）。

### 9.4 Antigravity App 人工可视化验收清单
1. 使用 `node scripts/install-plugin.mjs` 挂载插件并刷新/重启 Antigravity App，确认已安装插件列表显示 `X-Swarm 0.3.0` 且无报错日志（`<appData>/sidecar_data/x-swarm/xswarm_board/logs/sidecar.log` 正常输出监听端口）。
2. 在无 Swarm 的普通仓库打开右侧栏（点击右侧 Tab 图标或对话内 `[X-Swarm](sidecar://x-swarm/xswarm_board/)` 胶囊），确认显示优雅空状态且不生成 `.x-swarm/` 目录。
3. 在同一对话触发 `/xswarm` 完成初始化并写入 `plan.json`，确认右侧栏**无需手动刷新**即自动切入看板并展示 Overview 目标与任务线。
4. 切换 Antigravity App 亮/暗主题，确认看板背景、文字、边框与卡片实时同步无刺眼白块。
5. 触发 `DESIGN_BLIND` 盲思阶段：单方提交后确认 Board 显示“盲思隔离锁定态”且不泄露草案正文；双方提交并 `blind_reveal` 后，确认立即解锁并展示双线方案对比。
6. 触发 `PRE_AUDIT` 红队审查并签发 `ACCEPT_FIX`、`REJECT_OVERENGINEERING`、`DEFER`、`APPROVE`，确认 Board 裁决卡片高亮准确、Overview 阶段进度与 `N/3` 熔断计数同步更新。
7. 切至 **Members** 标签页，对空闲成员通过下拉表单切换 `driver` / `model` / `effort` 并提交，确认弹出成功提示、跨厂商时 `session_id` 清空、刷新或 `swarm_status` 核对 SQLite 已落盘；对 `working` 成员确认控件禁用。
8. 切至 **Graph** 标签页，确认渲染出清晰的原生 SVG 成员节点与点名/裁决连线，在 360px 窄栏宽度下不溢出裁切。
9. 点击顶部 **Raw** 按钮，确认按需展示脱敏后的原始快照 JSON 并可复制。
10. 模拟或触发 `HALTED` 熔断状态，确认 Overview 顶部弹出醒目告警并禁用热切表单。
