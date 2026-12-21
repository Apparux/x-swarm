<p align="center">
  <img src="assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>面向 Antigravity 的跨厂商多 Agent 编排插件</strong><br/>
  盲思设计 · 红队对抗证伪 · 独立 Git Worktree 隔离 · 原生 Sidecar 看板 · 零 Token 空闲等待
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="docs/i18n/README.zh-TW.md">繁體中文</a> | <a href="README.en.md">English</a> | <a href="docs/i18n/README.ja.md">日本語</a> | <a href="docs/i18n/README.tr.md">Türkçe</a> | <a href="docs/i18n/README.vi.md">Tiếng Việt</a> | <a href="docs/i18n/README.ko.md">한국어</a> | <a href="docs/i18n/README.pt-BR.md">Português (BR)</a> | <a href="docs/i18n/README.ru.md">Русский</a> | <a href="docs/i18n/README.es.md">Español</a> | <a href="docs/i18n/README.de.md">Deutsch</a> | <a href="docs/i18n/README.fr.md">Français</a> | <a href="docs/i18n/README.id.md">Bahasa Indonesia</a> | <a href="docs/i18n/README.th.md">ไทย</a> | <a href="docs/i18n/README.it.md">Italiano</a> | <a href="docs/i18n/README.pl.md">Polski</a> | <a href="docs/i18n/README.ar.md">العربية</a> | <a href="docs/i18n/README.uk.md">Українська</a> | <a href="docs/i18n/README.he.md">עברית</a> | <a href="docs/i18n/README.ms.md">Bahasa Melayu</a>
</p>

---

## 项目简介

**X-Swarm**（`v0.10.0`）是一款为 [Antigravity](https://antigravity.google) 打造的自定义插件与原生侧边栏看板（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）。它通过**共享 SQLite WAL 追加式消息板**与**统一 stdio MCP Server**，把 **Antigravity CLI（`agy`）**、**Claude Code（`claude`）** 与 **Codex CLI（`codex`）** 三家 Agent 组织进同一个严谨的工程协作闭环。

无论是 **主控领队（Coordinator）**、**并行施工者（Worker）** 还是 **对抗式验证器（Verifier）**，全角色均支持跨厂商自由指定与在线热切，并具备本机 CLI 模型/思考强度自动探测、SQL 级盲思隔离、独立 `git worktree` 隔离、`@mention` 精准续聊唤醒以及两阶段审计 Stop 门禁。

## 核心特性

- **全角色跨厂商自由指定与热插拔（`agy` / `claude` / `codex`）**
  - 支持**动态按需编队**（`swarm_init(dynamic=true)` + `add_member` / `remove_member`）与 Worker 跨厂商轮换池，同时也兼容声明式编队配置（项目级 `.x-swarm/roster.yaml`、`roster.yaml` 或内置 `presets/full-roster.yaml`）。
  - 可在侧边栏或 MCP 中对任意空闲成员在线切换厂商、模型与思考强度（同厂商切换保留 `session_id`；跨厂商切换自动清空旧会话与不兼容的思考强度）。所有成员（`codex` / `claude` / `agy` 及其他 Agent）一经配置即**严格锁定思考强度**：按 `profile_id` 选派禁止附带冲突覆盖，派单工具（`swarm_dispatch` / `swarm_blind_round` / `swarm_resume_feedback`）亦禁止按次覆写或暗中降档 `effort`。
  - 主控（Coordinator）同样支持按任意厂商真实运行：既可通过独立启动器（源码仓 `npm run coordinate` 或插件目录 `node <plugin_dir>/src/orchestrator/coordinator.ts`）以 `claude` / `codex` / `agy` 领队，也可在侧边栏 `Members` 页一键触发“由当前主控执行”。
- **本机 CLI 配置自动探测 & 按模型精确匹配思考强度**
  - 不再硬编码过时模型或三家混用同一套强度列表，直接读取本机真实环境：
    - **`agy`**：读取 `~/.gemini/antigravity-cli/settings.json` 与 `agy models`（带磁盘缓存与单飞后台异步刷新，不阻塞首屏），自动按模型族归组内嵌强度变体（如 `gemini-4-neon-*` 改选强度自动同步切换对应模型 ID），对无强度档位模型（如 Orchestrator 系列）自动禁用强度选择。
    - **`claude`**：仅按白名单提取 `~/.claude/settings.json` 中的默认模型、`ANTHROPIC_DEFAULT_*_MODEL` 别名映射与每模型 `effortLevel`（绝不读取或外泄 Token 与 Base URL），思考强度严格限定为 `low`–`max`（过滤不支持的 `none`）。
    - **`codex`**：读取 `$CODEX_HOME/config.toml` 与 `$CODEX_HOME/models_cache.json`，精确到**每个模型**真实的 `supported_reasoning_levels`（如支持 `ultra`、`persistent`）。
  - 内置默认策略将模型与强度均留空（`null`），默认直接跟随你本机各 CLI 的最新配置。
- **盲思设计、双模对抗验证器与可配置熔断门禁**
  - **SQL 层盲思隔离（`DESIGN_BLIND`）**：Worker 通过 `blind_submit` 提交草案（`blind_locked = 1`），交齐前同伴不可见；全员交齐后由主控调用 `blind_reveal` 原子开牌。
  - **双模对抗式验证器（Verifier）与明确边界**：
    - **`readonly`（V1 静态红队）**：聚焦生产代码/方案缺陷、契约违约、安全/并发与边界崩溃证伪（提供文件、行号与复现证据），禁写文件、禁执行命令。
    - **`verify`（V2 测试回归验证）**：传 `target_member_id` 直接瞄准指定 Worker 的 Worktree 执行真实测试/构建/类型检查，在三家 CLI 层面禁止编辑业务代码，并前后快照 `HEAD` 与 `git status` 自动核验工作区零污染（`workspace_modified: false`）；当生产代码零确认缺陷且测试通过时，纯测试加固/覆盖率建议必须标注 `Suggestion`/`Minor` 并判 `DEFER`，不阻塞 `APPROVE`。
  - **四态裁决、同轮合批与自动熔断**：主控按严重度逐条签发 `ACCEPT_FIX`（实证 `Critical`/`Blocking`）、`REJECT_OVERENGINEERING`、`DEFER`（有效 `Suggestion`/`Minor`，不计熔断）与 `APPROVE`；同一份 Diff 的 V1+V2 发现归入同一 `round` 只计 1 轮。同一阶段累计 `ACCEPT_FIX` 达到上限（默认 `3` 个不同轮次，可在 `swarm_init` 按需配置 `pre_audit_max_rounds` / `final_audit_max_rounds` `1..10`，严禁绕过真实缺陷熔断）自动置 `HALTED` 并阻止后续派单。
  - **Stop Hook 强门禁**：[hooks/stop-audit-check.mjs](hooks/stop-audit-check.mjs) 拦截缺少 `PRE_AUDIT APPROVE`、`FINAL_AUDIT APPROVE`、未清理 Worktree 或未调用 `swarm_finish` 的提前收尾。
- **独立 Git Worktree 并行隔离、版本无关跨厂商沙箱与安全合入**
  - 每个 `write` 施工者独占 `.x-swarm/wt/<swarm_id>/<member_id>` 目录与 `x-swarm/<swarm_id>/<member_id>` 分支，并行编码零冲突。Codex（通过运行时能力探测与 fail-closed 自动降级）与自启 OS 沙箱的 Claude Code 均自动放行最小化的关联 Worktree Git 元数据路径（`.git/worktrees/<wt>`、`.git/objects` 与当前分支 ref/reflog，不放行主工作区、`.git/hooks`、`.git/config` 或 `refs/heads/main`）及本地回环测试，可直接完成 `git add` / `git commit`。
  - `swarm_finish` 强校验两阶段主控批准、工作区干净，以及分支已 `git merge` 或补丁等价 `git cherry-pick` 到目标分支，确认无误后才清理 Worktree 并标记 `COMPLETED`。
- **零 Token 空闲等待、多成员 `swarm_wait` 与 `@mention` 精准续聊**
  - 子代理单轮完成即退出进程（0 空闲 Token、无常驻轮询守护进程），通过 `session_id`（`agy --conversation` / `claude --resume` / `codex exec resume`）精准续接原上下文。
  - 长派单支持 `async: true` 或分段 `wait_ms <= 120000` ms，并通过单次多成员 `swarm_wait(member_ids=[...], mode="any"|"all", timeout_ms<=120000)`（同时兼容单成员 `member_id`）回收并发结果，消除宿主串行等待与队头阻塞。
  - 公开消息板自动解析正文 `@member_id`（忽略邮箱和发送者自己），支持侧边栏发帖勾选自动唤醒、`swarm_dispatch(wake_mentions=true)` 接力唤醒或 `swarm_wake_mentions` 手动唤醒，并受最大跳数上限与预审只读门禁保护。
- **实时流式活动追踪 & 原生同款 Sidecar 看板**
  - `src/drivers/activity.ts` 实时解析三家 CLI 的工具调用（读/写文件、执行命令、搜索）与思考摘要，看板实时呈现成员工作态。
  - 零前端打包链的原生风格 Sidecar 看板，内置 6 大视图：**Overview**（像素蜂群总览、阶段与熔断监控）、**Board**（搜索/筛选、盲思对照、裁决流、`@mention` 发帖唤醒）、**Members**（动态增删、跨厂商热切、本机配置同步、主控执行）、**Graph**（协作关系拓扑 + 时间轴逐步回放）、**Diff**（各 Worktree 提交列表与语法着色 Diff）、**Raw**（分片只读快照与一键复制）。

---

## 架构总览

<p align="center">
  <img src="assets/architecture.jpg" alt="全角色自由指定 Swarm 架构总览" width="100%" />
</p>

## 侧边栏看板预览

原生嵌入 Antigravity 右侧栏（`AUX_PANE`），支持实时 SSE 同步、像素蜂群状态与 6 大视图（点击图片可查看 2x 高清大图）：

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/overview.png" alt="Overview 总览" width="100%" /><br/>
      <strong>Overview · 任务总览与实时活动流</strong><br/>
      <sub>阶段进度条、实时工具执行摘要、工作线与审计门禁监控</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/board.png" alt="Board 消息板" width="100%" /><br/>
      <strong>Board · 盲思对照与红队裁决流</strong><br/>
      <sub>双稿原子开牌对比、<code>@mention</code> 路由、四态裁决与发帖唤醒</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/members.png" alt="Members 成员编队" width="100%" /><br/>
      <strong>Members · 跨厂商成员与双模验证器</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> 分层编队、独立 Worktree 与会话追踪</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/defaults.png" alt="本机配置自动探测与默认策略" width="100%" /><br/>
      <strong>Catalog · 本机模型探测与轮换池</strong><br/>
      <sub>自动读取本机 <code>agy</code> / <code>claude</code> / <code>codex</code> 配置，按模型联动思考强度</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/graph.png" alt="Graph 蜂巢协作图谱与回放" width="100%" /><br/>
      <strong>Graph · 蜂巢协作图谱与时间轴回放</strong><br/>
      <sub>Hive / Mentions 双视图切换、红队裁决连线与逐步复盘滑块</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/diff.png" alt="Diff 实时 Worktree 改动追踪" width="100%" /><br/>
      <strong>Diff · Worktree 实时提交与代码对比</strong><br/>
      <sub>按分支聚合提交记录、增删行统计与语法着色统一 Diff</sub>
    </td>
  </tr>
</table>

---

## 四阶段工作流与门禁

| 阶段 | 目标 | 强制门禁与保障 |
|---|---|---|
| **1. `DESIGN_BLIND`** | 跨厂商并行盲思独立起稿 | 草案在 SQLite 中保持 `blind_locked = 1`，全员交齐前同伴不可见；严格锁定各成员配置的思考强度并支持多成员 `swarm_wait(member_ids=[...])`；齐稿后原子 `blind_reveal` 开牌。 |
| **2. `PRE_AUDIT`** | 写代码前进行对抗式方案预审 | V1 只读红队按严重度举证；主控逐条 `cast_verdict`（同轮合批计 1 轮，非阻塞 `Suggestion`/`Minor` 判 `DEFER` 不计熔断），未获主控 `PRE_AUDIT APPROVE` 前禁止派发写任务。 |
| **3. `EXECUTION`** | 独立 Git Worktree 并行编码 | 每名写成员独占 `.x-swarm/wt/<swarm_id>/<member_id>`（自动适配 Codex 能力探测降级与 Claude Code OS 沙箱，支持最小化 Worktree Git 提交与本地回环测试）；并发派单配合 `swarm_wait(member_ids=[...], mode="any")`；用户补充意见经 `swarm_resume_feedback` 逐字透传。 |
| **4. `FINAL_AUDIT`** | 真实 Diff 静态红队（V1）+ 测试回归（V2） | V1 证伪生产缺陷/契约/安全问题，V2 传 `target_member_id` 在目标 Worktree 跑真实回归并校零污染（零生产缺陷的纯测试加固建议标 `Suggestion`/`Minor` 判 `DEFER`，不阻塞放行）；同 Diff 的 V1+V2 归同轮裁决，须在有效预审后签发主控 `FINAL_AUDIT APPROVE`。 |
| **5. `COMPLETED`** | 合入目标分支、跑回归并清理 | `swarm_finish` 校验两阶段批准、分支已合并且工作区干净后再清理 Worktree；任一阶段 `ACCEPT_FIX` 达到上限（默认 `3` 轮，可在 `swarm_init` 配置 `pre_audit_max_rounds`/`final_audit_max_rounds`）即自动 `HALTED` 交还人工决策。 |

---

## 环境要求

- **Node.js 24+**（已于 Node `v25.9.0` 验证；使用原生 TypeScript 执行与内置 `node:sqlite`）
- **Git**（支持 `git worktree`）
- **Antigravity**（桌面端 App 和/或 `agy` CLI）
- 按需安装并登录你希望参与协作的本机 CLI：
  - `agy`（Antigravity CLI）
  - `claude`（Claude Code CLI）
  - `codex`（OpenAI Codex CLI）

---

## 安装与卸载

### 一键安装（推荐，零依赖开箱即用）

无需预先克隆仓库或执行 `npm install`，直接通过 Antigravity 官方插件命令安装即可：

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

安装完成后验证是否生效：

```bash
agy plugin list
```

> X-Swarm 内置精简无外部传递依赖的纯 ESM 运行时（`src/vendor/`，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)），安装后即可直接在 Antigravity 中使用 `/xswarm`、Coordinator MCP Server、Stop Hook 与原生侧边栏看板。

### 更新插件

```bash
# 重新执行安装命令即可自动覆盖更新
agy plugin install https://github.com/Apparux/x-swarm

# 或直接增量拉取（更快）
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### 从源码本地挂载（开发 / 二次修改）

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

如需开发测试或静态类型检查（`npm run typecheck` / `npm test`），再按需安装开发依赖：

```bash
npm install
```

其他本地挂载选项：

```bash
# 仅挂载到指定工作区
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# 软链模式（部分 agy 版本可能跳过跨根软链，推荐默认 sync 模式）
node scripts/install-plugin.mjs --mode symlink
```

### 完整卸载

#### 1. 卸载插件本体

```bash
# 通过 `agy plugin install` 安装的：
agy plugin uninstall x-swarm

# 通过 `scripts/install-plugin.mjs` 本地挂载的：
node scripts/install-plugin.mjs --uninstall
# （工作区挂载则加：--scope workspace --target /path/to/your-repo）
```

> 也可以在 Antigravity 桌面端的 **Plugins / Customizations** 面板中找到 **X-Swarm** 直接禁用或卸载。

#### 2. （可选）彻底清理本机策略配置与缓存

```bash
# 删除右侧栏保存的全局默认角色策略（defaults.json）与 agy 模型探测缓存
rm -rf ~/.gemini/config/x-swarm

# 清理早期版本可能遗留的重复短入口（如存在）
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. （可选）清理业务仓库中的历史看板、Worktree 与分支

> ⚠️ **注意**：清理前请确认所有需要的 Worker 分支改动已合入目标分支。

```bash
cd /path/to/your-git-repo

# 移除残留的 x-swarm worktree（如有）
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# 删除残留的 x-swarm/* 临时分支（兼容 macOS 与 Linux）
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# 删除仓库内的消息板数据库、计划与运行时目录
rm -rf .x-swarm
```

#### 4. 验证已彻底卸载

```bash
agy plugin list --json   # 确认输出中已不再包含 x-swarm
```

---

## 快速上手

### 1. 在 Antigravity 中启动 Swarm

在任意 Git 项目对话中显式输入：

```text
/xswarm <描述你的开发目标与验收标准>
```

> **配额保护**：普通单 Agent 对话中绝不会自行初始化或拉起外部 CLI；仅在显式触发 `/xswarm`（或 `/x-swarm:xswarm`）或当前仓库 `.x-swarm/board.db` 已存在 `ACTIVE` Swarm 时生效。

### 2. 配置默认角色策略或自定义 `roster.yaml`

- **动态编队（默认推荐）**：打开右侧 **X-Swarm** 看板 → **Members** 页，查看本机自动探测到的三家模型与思考强度，自定义默认 Coordinator、Worker 跨厂商轮换池与 Verifier 策略（持久化至 `~/.gemini/config/x-swarm/defaults.json`）。
- **声明式 `roster.yaml`**：在业务仓库根目录放置 `.x-swarm/roster.yaml` 或 `roster.yaml`（自动发现），或在 `swarm_init` 时传入 `preset_path`（如 `presets/full-roster.yaml`）。

预设示例（[`presets/full-roster.yaml`](presets/full-roster.yaml)）：

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null 表示跟随本机 CLI 默认配置
    effort: null
    mode: verify
  - member_id: worker_a
    role: worker
    driver: agy
    mode: write
  - member_id: worker_b
    role: worker
    driver: claude
    mode: write
  - member_id: worker_c
    role: worker
    driver: codex
    mode: write
  - member_id: v1
    role: verifier
    driver: codex
    mode: readonly
  - member_id: v2
    role: verifier
    driver: claude
    mode: verify
```

### 3. 通过命令行自由指定任意厂商担任主控领队

使用 `claude`、`codex` 或 `agy` 直接启动主控领队轮次：

```bash
# 通过 `agy plugin install` 安装后直接以插件路径运行（全局默认目录）：
node ~/.gemini/config/plugins/x-swarm/src/orchestrator/coordinator.ts \
  --repo /path/to/your-git-repo \
  --goal "实现功能 X 并补齐测试" \
  --driver claude \
  --preset presets/full-roster.yaml

# （自定义或工作区安装可将前缀替换为 `<plugin_dir>/src/orchestrator/coordinator.ts`）

# 或在克隆的源码仓库内运行：
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "实现功能 X 并补齐测试" \
  --driver claude \
  --preset presets/full-roster.yaml
```

常用参数：`--driver agy|claude|codex`、`--model <id>`、`--effort <level>`、`--dynamic`、`--preset <path>`、`--resume`、`--prompt "<本轮指令>"`、`--allow-merge`。

### 4. 使用 `@mention` 唤醒并续聊成员

- **侧边栏发帖**：切到 **Board** 页点 **发帖**，点击快捷 `@成员` 芯片或输入 `@worker_a ...`，保持勾选 **自动唤醒 @成员** 后发送。被 `@` 的空闲成员会自动携带原 `session_id` 唤醒续聊，完成后立刻退出。
- **Agent 间联动**：主控调用 `swarm_dispatch` 时传入 `wake_mentions: true`，或按消息编号调用 `swarm_wake_mentions(event_id)` 唤醒。

### 5. 独立运行 Sidecar 看板预览

也可以脱离 Antigravity 单独启动本地看板进行调试：

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## 目录结构

```text
x-swarm/
├── plugin.json                  # Antigravity 插件清单 (v0.10.0)
├── mcp_config.json              # 主控 MCP Server 配置
├── hooks.json                   # Stop Hook 注册清单
├── assets/
│   ├── logo.svg                 # 插件图标
│   ├── architecture.jpg         # 全角色自由指定架构总览图
│   └── screenshots/             # Sidecar 6 大核心面板实拍图
├── skills/xswarm/SKILL.md       # /xswarm 主控工作流指令
├── rules/gatekeeper.md          # 第一性原理审计与门禁规则
├── hooks/
│   ├── stop-audit-check.mjs     # Stop Hook 双阶段审计与收尾拦截器（兼容健康 agentapi 自动唤醒放行）
│   └── pre-tool-guard.mjs       # PreToolUse Hook 主控防直改业务文件与 Worktree owned_paths 写域守卫
├── presets/                     # 内置编队预设 (default / default-ultra / full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE 清单
├── scripts/
│   ├── install-plugin.mjs       # 全局/工作区安全安装与卸载脚本
│   ├── verify-mcp.mjs           # 独立 stdio MCP 协议握手与只读注解校验脚本
│   ├── smoke-sidecar-ui.mjs     # Sidecar HTTP/SSE/CSP/安全门禁端到端冒烟脚本
│   └── smoke-test.ts            # 三家真实 CLI 在线端到端冒烟测试
├── .github/workflows/ci.yml     # 只读 CI（typecheck / test / verify:mcp / smoke:ui）
├── src/
│   ├── db/                      # SQLite WAL Schema 与消息板事务核心
│   ├── drivers/                 # agy/claude/codex 驱动、本机能力探测与实时活动流解析
│   ├── mcp/                     # 零依赖 stdio MCP Server（成员/主控统一）与工具校验
│   ├── orchestrator/            # 派单编排器、Worktree 隔离、默认策略、预设加载与主控 CLI
│   ├── sidecar/                 # HTTP/SSE 服务、只读快照、Diff 接口与零构建前端看板
│   └── vendor/                  # 内置精简纯 ESM 运行时（zod / yaml），支持零 npm install 开箱即用
├── tests/                       # Node 原生自动化测试套件（单元测试与集成测试）
└── docs/                        # 里程碑规格与实施记录（M1–M3）
```

---

## 开发与验证

```bash
# TypeScript 静态类型检查
npm run typecheck

# 运行全量离线自动化测试套件（覆盖真实 Git、SQLite WAL、MCP、沙箱权限、零依赖安装与 HTTP/SSE）
npm test

# 严格校验 Antigravity 插件结构
agy plugin validate . --strict --json

# 独立 stdio MCP 协议握手与 Sidecar 安全/路由冒烟
npm run verify:mcp
npm run smoke:ui

# 可选：运行三家真实 CLI 在线端到端冒烟测试（会实际调用 agy / claude / codex）
npm run smoke
```

## 安全与边界保障

- **显式信任边界**：
  - **OS 级强制边界**：Codex v2 Seatbelt/Landlock + `network_proxy` 与 Claude Code OS 沙箱提供操作系统级文件系统/网络隔离；若 Codex 降级到 `legacy`，仅具备基础沙箱限制。
  - **宿主辅助流程护栏**：`PreToolUse` 主控防误写/写域守卫 Hook（[hooks/pre-tool-guard.mjs](hooks/pre-tool-guard.mjs)）与 `Stop` 双阶段审计 Hook 属于宿主工作流控制面，防止模型越权或遗漏收尾；`force_ask` 仍由用户确认。
  - **范围外威胁**：本插件不防御同一本机账号下已拥有任意 Shell 或磁盘写权限的恶意进程篡改插件代码或 SQLite 状态文件。
- **新增协作与可观测能力**：
  - **一键体检与安全 GC**：`swarm_doctor` / 顶栏「体检」覆盖 Node/Git、插件清单、CLI 与 Codex 沙箱模式、SQLite `quick_check`、Worktree 卫生与唤醒通道，仅允许白名单安全修复；`worktree_preflight` 基于 `git merge-tree --write-tree` 做非破坏性冲突预检，绑定确认令牌执行 Squash/Merge，并按创建收据安全 GC 已合入干净残留。
  - **可选 `agentapi` 主控自动唤醒**：调用 `swarm_bind_lead`（或 `swarm_init.lead_conversation_id`）绑定 Lead 对话 UUID，且 Sidecar 启用并检测到健康 `agentapi` 消费者时，后台成员结算后自动合批唤醒 Lead；异常或未启用时自动回退 `swarm_wait`。
  - **计量、执行流与多 Swarm 管理**：支持解析三家 CLI 的 Token / Prompt Cache 命中率 / 估算费用（可选预算提醒）；结构化 JSONL Transcript（盲思期严格脱敏）与支持双 `Esc` 的宽屏阅读器；`plan.json` 可选 `task_meta`（`blocked_by`、`owned_paths`、`artifact_paths`）与 `board_post` `artifact_paths`；「待你处理」告警横幅支持本地持久化静音与自动清理，支持历史 Swarm 归档与清理。

- **仅监听本地回环**：Sidecar 仅绑定 `127.0.0.1`，严格校验 `Host`/`Origin`、全部写操作 `POST` 路由强制校验 `X-Sidecar-Token`、限制请求体大小，前端采用严格 CSP 且零 `innerHTML` 注入点。
- **凭据零泄露**：本机配置探测仅按白名单读取模型与思考强度相关键，绝不读取或暴露 API Key、Auth Token 或自定义代理地址。
- **文件系统与 SQLite 安全**：防软链安全读取（`O_NOFOLLOW`、`nlink === 1`），Worktree 路径严格约束在 `.x-swarm/wt/` 内部，无活跃 WAL 时以只读 `immutable=1` 读取避免污染磁盘。
- **非破坏性清理**：`swarm_finish` 拒绝清理脏目录或未合入分支，只有在核验 `merge` 或补丁等价 `cherry-pick` 后才会移除 Worktree 与分支。
- **版本无关的 Codex 最小权限沙箱与 fail-closed 自动降级**：
  - **零硬编码版本号的运行时能力探测**（`XSWARM_CODEX_SANDBOX_COMPAT=auto|v2|legacy`，默认 `auto`）：按当前安装的 `codex` 二进制动态探测 `codex features` 配置加载器并按二进制缓存结果；仅在正向验证本地回环代理 `network_proxy` 实际生效后才启用 v2 权限，若无法正向确认则 **fail-closed 自动降级为 `legacy`**，确保绝不会在缺少 `network_proxy` 时误开无限制外网访问。
  - **v2 最小权限边界**：`write` 模式仅开放当前 Worktree 目录及最小关联 Git 元数据写路径（`.git/worktrees/<wt>`、`.git/objects` 与当前分支 ref/reflog），严格阻断主工作区、`.git/hooks`、`.git/config` 与 `refs/heads/main`，同时仅开放本地回环绑定（`127.0.0.1` / `localhost`，`mode="limited"`、`allow_local_binding=true`）并阻断外网；`verify` 模式保持 OS 只读 + 仅限本地回环绑定 + 阻断外网，并叠加事后工作区零污染快照校验；`readonly` 模式保持严格 OS 只读且禁用网络。
  - **运行时响应式降级与路由建议**：在 `auto` 模式下，若旧版或未来版本 Codex CLI 在启动期产出任何输出前拒绝 v2 参数或配置，`x-swarm` 会自动以 `legacy` 模式重试一次并缓存降级结果（通过 `sandbox_workspace_write.writable_roots` 保留 `write` 下的关联 Worktree Git 提交能力）。当 Codex 降级到 `legacy`（无生效的 `network_proxy`，`verify` 无法监听本地回环端口）时，建议将依赖本地回环的 V2 `verify` 测试回归路由给 `claude` 或 `agy` 候选。
- **Claude Code OS 沙箱与 AGY CLI 版本兼容**：
  - **Claude Code**：`write` 与 `verify` 模式透传增量 `--settings` JSON（`sandbox.network.allowLocalBinding: true`，`write` 模式另在 `sandbox.filesystem.allowWrite` 中加入当前关联 Worktree 必需的最小 `.git` 路径），且**不强制开启 `sandbox.enabled`**；当用户在 `~/.claude/settings.json` 中启用了 Claude Code 的 OS 沙箱时，仍可无缝完成 Worktree Git 提交与 localhost 测试。若旧版或新版 Claude CLI 拒绝 `--settings`，`x-swarm` 会自动去掉 `--settings` 重试一次并缓存降级。
  - **Antigravity CLI（`agy`）**：`readonly` 模式在权限规则中显式拒绝 `write_file(*)`、`edit_file(*)` 与 `command(*)`（与 `verify` 模式的文件写入禁令保持一致）；若旧版 `agy` CLI 不支持 `--effort` 参数，启动失败后会自动去掉 `--effort` 降级重试并缓存。
