---
name: xswarm
description: 组织跨厂商团队完成盲思设计、红队预审、隔离施工与终审交付。
disable-model-invocation: true
---

# /xswarm · 主控工作流

仅响应用户显式输入的 `/xswarm` 或 `/x-swarm:xswarm`，或续办本仓库已有的 ACTIVE Swarm。先读取并全程遵守 [Gatekeeper](../../rules/gatekeeper.md)；主控只编排、审阅、合入和回归，不直接写业务代码。没有用户启动指令也没有活跃任务时，不初始化、不派单、不消耗外部 CLI 配额。

## 定位与编队

1. 确认用户目标、验收标准和授权。所有 control 工具都传业务 Git 仓库绝对路径 `repo_root`，不是插件目录。续办时用 `swarm_status` 核对已有目标、成员、Worktree 与当前 `agent_pool`，`board_read` 恢复当前阶段；不要重复建队。新任务直接调用 `swarm_init(goal)`（默认动态起步，仅建 `coordinator` 并返回用户配置的候选 `agent_pool`；也可传 `coordinator_profile_id` 选定统筹专长主控、传首批 `members`，或对复杂多模块设计按需传 `pre_audit_max_rounds` / `final_audit_max_rounds`（`1..10`，默认 `3`）；仅当仓库存在 `.x-swarm/roster.yaml` / `roster.yaml` 或用户显式指定 `preset_path` 时才使用固定花名册）。随后每次调用都带返回的 `swarm_id`。
2. **对齐原生 Swarm 的灵活按需编队 & 按特长选派**：`swarm_init` / `swarm_status` 返回的 `agent_pool` 只是**可选 Agent 候选池**，绝不是固定人数。主控必须根据当前任务的实际复杂度、模块边界与并行价值，自主决定拉起多少名 `worker`（1~N）和多少名 `verifier`（1~M，`readonly` 静态证伪 V1 / `verify` 测试回归 V2），并对照每个候选 Agent 的 `specialty`（擅长方向），通过 `add_member(member_id, role, mode, profile_id="...")` 把最擅长的模型派到最对口的子任务上（例如前端/UI 选 Gemini 候选、后端/API/排障选 GPT/Codex 候选、统筹/架构选 Opus 候选），并**严格锁定**该候选预设的 `driver`/`model`/`effort`（传 `profile_id` 时严禁附带冲突的 `driver`/`model`/`effort` 覆写）。同一 `profile_id` 可按需实例化多名成员，不相关的候选可一名都不派；仅在用户明确指定时才直接传 `driver`/`model`/`effort` 或省略由系统兜底。运行中可用 `switch_member`（支持 `profile_id` 或 `driver`）热切、`remove_member` 移出空闲无 Worktree 成员。切换 `coordinator` 厂商后，既可在右侧栏点击“由当前主控执行”，也可通过源码仓 `npm run coordinate -- --repo <path> --driver claude|codex|agy`，或在通过 `agy plugin install` 安装后直接运行 `node <plugin_dir>/src/orchestrator/coordinator.ts --repo <path> --driver claude|codex|agy`（默认全局路径 `~/.gemini/config/plugins/x-swarm/src/orchestrator/coordinator.ts`）以任意厂商领队运行。
3. `swarm_status` 复核后用 `board_post(stage="DESIGN_BLIND")` 公示编队（`swarm_status` 直接透出运行中成员的实时 `activity`、`elapsed_ms` 与 `run_id`，无需读取内部文件）。公开频道支持 `@成员ID` 定向点名，自动记录 `mentions`；可通过 `swarm_dispatch(..., wake_mentions=true)`、`swarm_wake_mentions(event_id)` 或侧边栏发帖勾选自动唤醒，按原 `session_id` 零常驻精准续聊（未获 `PRE_AUDIT APPROVE` 前强制只读）。单条正文上限 64 KiB，大材料贴文件路径和摘要。`board_read` 按 `next_after_id` 续读，单条预览不足时从原游标提高 `max_bytes` 重读（默认 32768，接受 1–262144 的整数，低于 1024 按 1024 处理）。
4. **长派单分段等待、思考强度严格锁定、`resume` 边界与自动入板**：
   - 子代理总超时 `timeout_ms` 可设 5000–900000 ms。`write` 模式默认 300000 ms、`readonly`/`verify` 模式默认 150000 ms，盲思按只读计算。成员的 `effective_effort` 为 `xhigh`、`max`、`ultra` 或 `persistent` 时，写入默认 600000 ms，只读、验证和盲思默认 300000 ms。派单、反馈续跑和每次 @唤醒均按目标成员实际模式与强度计算；显式 `timeout_ms` 优先并传给后续唤醒的成员。
   - `swarm_dispatch` 支持 `async: true` 或单次等待 `wait_ms <= 120000` ms；未结束时返回 `status: "working"`、`run_id` 和实时 `activity`。单成员用 `swarm_wait(member_id=..., run_id=..., timeout_ms<=120000)` 续等。**并发等待多名成员**时，优先用单次 **`swarm_wait(member_ids=[...], mode="any", timeout_ms<=120000)`**（默认任一完成即返回，亦可设 `mode="all"`），避免串行阻塞。对于仍在运行的非盲思写成员，单成员结果或多成员 `still_working` 条目可附 `worktree_summary`，展示提交数、脏文件总数和最多 10 个路径。若返回 `DRIVER_TIMEOUT`，核对 `details.worktree_summary`、`can_resume` 与耗时诊断后，仅通过提高 `timeout_ms` 或 `resume: true` 续完测试与提交，**严禁以省配额或防超时为由降低思考强度**。若返回 `DRIVER_ERROR` 或 `DRIVER_TIMEOUT`，响应中会附带结构化 `details.diagnosis`（含 `category`、`source_label`、`summary`、`suggestion`、`retryable`）及 `details.hint`；主控向用户汇报或决定重试、`switch_member` 换厂商前应优先转述该归因与恢复建议，而非只贴原始 CLI `stderr`。
   - **严格锁定用户指定的思考强度（全厂商一律生效）**：无论是 `codex`、`claude`、`agy` 还是其他任何 Agent，必须严格按用户在 `agent_pool`（`profile_id`）、`roster` 或侧边栏配置好的思考强度执行。`swarm_dispatch`、`swarm_blind_round` 与 `swarm_resume_feedback` 不接受任何 `effort`/`efforts` 覆写参数；使用 `profile_id` 建员或切员时亦严格锁定其配置的 `driver`/`model`/`effort`（如 `gemini-4-neon-xhigh` 等内嵌强度模型也不得被替换为低档变体）。除非用户明确要求，主控**严禁**在任何阶段或返工/复审/V2 验证/超时重试时擅自降档、清空 `effort` 或改切低思考强度模型。
   - `resume: true` **仅适用于同阶段、同目录的短距返工或追问**（如 `EXECUTION` 同 Worktree 续跑/返工）；**跨阶段（如 `PRE_AUDIT` → `FINAL_AUDIT`）或变更 `target_member_id`（切换工作目录）时，优先开启全新会话**（省略 `resume` 或传 `resume: false`），速度与稳定性显著更优。
   - `swarm_dispatch` 默认 `record_on_board: true`（建议同步传 `stage` 与 `round`）：若子代理本轮未自行调用 `board_post`，服务端会自动将其最终回复记入消息板（超过 64 KiB 自动截断并将全文落盘至 `.x-swarm/runtime/<member_id>/reports/`）并返回 `event_id`；若子代理已发帖则直接返回其 `event_id`。主控在 `cast_verdict` 时可直接以该 `event_id` 作为 `finding_ref`（如 `event#12:FIN-1`），无需手动搬运摘要。
5. **跨厂商沙箱兼容与 Worktree / 本地回环权限**：
   - **Codex 版本无关探测与 fail-closed 自动降级**（`XSWARM_CODEX_SANDBOX_COMPAT=auto|v2|legacy`，默认 `auto`，零硬编码版本号）：按当前 `codex` 二进制动态探测 `codex features` 配置加载器并按二进制缓存；仅正向验证 `network_proxy` 生效时启用 v2 最小权限（`write` 仅放行当前 Worktree 与最小关联 `.git` 元数据路径——`.git/worktrees/<wt>`、`.git/objects`、当前分支 ref/reflog，阻断主工作区、`.git/hooks`、`.git/config` 与 `refs/heads/main`；`write`/`verify` 仅放行 `127.0.0.1`/`localhost` 回环绑定 `mode="limited"`、`allow_local_binding=true` 且阻断外网，`verify` 维持 OS 只读 + 事后零污染校验）。若无法正向确认 `network_proxy` 生效则 **fail-closed 降级为 `legacy`**（绝不误开无限制外网）；启动期无输出即因 v2 参数/配置报错时亦自动降级 `legacy` 重试一次并缓存（通过 `sandbox_workspace_write.writable_roots` 保留 Worktree Git 提交）。若 Codex 降级到 `legacy`（无生效 `network_proxy`），将依赖本地端口监听的 V2 `verify` 任务路由给 `claude` 或 `agy` 候选，并在 Brief 中提醒遇到受限端口勿反复探测。
   - **Claude Code / AGY 沙箱与版本兼容**：`claude`（`write`/`verify`）透传增量 `--settings` JSON（`sandbox.network.allowLocalBinding: true`，`write` 另含最小关联 `.git` 的 `sandbox.filesystem.allowWrite`）且不强制设置 `sandbox.enabled`，兼容用户在 `~/.claude/settings.json` 自启 OS 沙箱，若 CLI 拒绝 `--settings` 自动去掉重试一次并缓存；`agy` `readonly` 显式拒绝 `write_file(*)`、`edit_file(*)` 与 `command(*)`（与 `verify` 写禁令一致），旧版缺少 `--effort` 时自动降级重试。

建队后及目标、分工变更时，主控更新 `<repo_root>/.x-swarm/plan.json`（UTF-8，≤ 64 KiB）。只写：
- `goal: {title, line?}` 与 `tasks: {成员 ID: 一句话职责}`；
- `threads: [{id, title, goal?, tasks: [成员 ID]}]`，按交付成果分 1~6 条工作线。

运行状态、阻塞、裁决与进度只看消息板，不写入计划，也不增设 narrator。
**启动即展示面板入口**：在 Antigravity Desktop App / Mobile 中（非纯终端 CLI），调用 `swarm_init` 建队或续办首次调用 `swarm_status` 后，**务必在给用户的首条进度消息中单独一行原样输出** `[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)`（每次启动或续办只输出一次，不重复刷屏；纯终端 CLI 不输出）。

## 1 · DESIGN_BLIND

复杂或开放问题按需用 `add_member(..., profile_id=...)` 从候选池中拉起 2 名以上跨特长/跨厂商具名 Worker，调用 `swarm_blind_round(blind_group="design-r<N>", prompts={...})`。逐份 Brief 要求只读、独立 `blind_submit(stage="DESIGN_BLIND", blind_group="design-r<N>", round=N, content=...)`，不经公开消息传草案。

`status: "completed"` 代表派单结束，`results` 列出各成员结果，不代表交齐。核对 `blind_group`、`submitted_members` 和 `missing_members`（失败时见 `details`）。未在 `wait_ms` 内结束的成员用 `swarm_wait(member_ids=[...], mode="any")` 续等。Codex 在工具失败后产出有效回复时会返回 `non_fatal_tool_errors`，不要仅凭工具报错要求重复交稿。

调用 `blind_reveal` 时传同组及完整 `expected_members` 原子开牌；缺谁补谁，不缩短名单。先读 `files` 索引，按事件顺序查看 `event_id`、`sender_id`、`content_bytes` 和路径。`revealed_events` 保留 `content` 和原有 `metadata`；≥ 4 KiB 且成功导出 `.md` 的草案提供 `content_md_path` 和 `content_md_rel_path`，省略重复的 `payload_json`。短稿或未导出的草案保留 `payload_json`，事件不含路径，索引路径为 `null`。开牌后从 `after_id=0` 重读。

强耦合或单一领域任务可只拉 1 名最对口的具名 Worker 用 `swarm_dispatch(readonly=true)` 起稿。主控综合方案、接口、边界和验收条件，`board_post` 落盘定稿后进入预审。

## 2 · PRE_AUDIT

按任务风险按需用 `add_member(..., role="verifier", profile_id=...)` 从候选池拉起 1 名或多名 V1 只读 `verifier`（`mode="readonly"`，如 `auditor`、安全/架构专项审查员），调用 `swarm_dispatch(member_id=..., readonly=true, stage="PRE_AUDIT", round=N, prompt=...)`。要求按定稿逐条证伪契约、边界、安全/并发与复杂度并标注严重度（`Critical`/`Blocking` vs `Suggestion`/`Minor`），不代主控签发裁决。**V1 严重度红线**：`Critical`/`Blocking` 必须指向可复现的生产功能失效、契约/API 违约、数据损坏或真实外部/非信任攻击面越权；**严禁**将浏览器/OS/语言/标准库规范行为（例如 HTML5 `<textarea>` 将 CRLF 归一化为 LF）、需非原生黑客手段越过正常用户路径才触发的理论边界，或需多重本地可信运维/管理员误操作叠加的理论组合标为 `Critical`/`Blocking`（一律标 `Suggestion`/`Minor`，主控判 `DEFER` 或 `REJECT_OVERENGINEERING`，不得判 `ACCEPT_FIX`）。**R2+ 范围收敛**：R2 及以后复审轮次仅允许对①上一轮 `ACCEPT_FIX` 未闭环或修复不完整、②本次修改新引入的回归缺陷标 `Critical`/`Blocking`，严禁对已闭环旧问题继续“剥洋葱”消耗熔断额度（新发现边缘加固项一律标 `Suggestion`/`Minor` 走 `DEFER`）。返回值直接附带入板后的 `event_id`，按 Gatekeeper 对每条发现 `cast_verdict(stage="PRE_AUDIT", round=N, finding_ref="event#<event_id>:...", ...)`。同轮发现全部归入同一 `round`（计 1 轮），非阻塞的 `Suggestion`/`Minor` 细化项一律判 `DEFER` 不消耗熔断额度；有 `ACCEPT_FIX` 则批量修订定稿后递增轮次再预审。全部闭环且已落库主控 `PRE_AUDIT APPROVE` 才能施工。

## 3 · EXECUTION

单模块、共享接口强依赖或 1~3 个强关联文件默认只派 **1 名最擅长该领域的 Worker**。仅在边界无重叠时按模块动态 `add_member(..., profile_id=...)` 并行派 **2~N 名对口 Worker**（例如前端模块派 Gemini 候选、后端模块派 GPT/Codex 候选；人数按模块拆解决定，不照搬候选池条数）。每份 Brief 写明 `Owned paths`、`Forbidden paths`、验收命令和提交要求，同一文件只归一人。

用 `swarm_dispatch(member_id=..., stage="EXECUTION", prompt=..., keepWorktree=true)` 在独立 Worktree 施工（Codex / Claude 沙箱均自动适配 Worktree 内 `git add` / `git commit` 与本地回环测试）；并行派单或超过 2 分钟的长任务配合 `timeout_ms`（如 360000）与 `swarm_wait(member_ids=[...], mode="any")` 分段等待。透传用户补充要求时用 `swarm_resume_feedback(member_ids=[...], summary=..., user_verbatim=...)`，保留原话；同目录普通返工或超时续完提交用 `swarm_dispatch(resume=true, keepWorktree=true, ...)`。所有已派 Worker 完成提交、自测通过并报告提交号与结果，才进入终审。

## 4 · FINAL_AUDIT

逐一用 `get_worktree_diff(member_id=...)` 核对相对基线的改动与未跟踪文件（返回体将 `truncated`、`total_bytes`、`commits_ahead`、`changed_files` 与 `untracked_files` 置前，大 Diff 时支持 `stat_only=true` 或 `paths=[...]` 分段查阅；右侧栏 `Diff` 页亦实时追踪）。严格区分两类验证器职责：
- **V1（`readonly` 静态红队）**：证伪生产代码缺陷、契约/API 违约、安全/并发/数据损坏与真实外部/非信任攻击面越权，附精确文件、行号与复现逻辑；禁执行命令、禁写文件。**严重度红线**：`Critical`/`Blocking` 必须指向可复现的生产功能失效、契约/API 违约、数据损坏或真实外部/非信任面越权；**严禁**将浏览器/OS/语言/标准库规范行为（例如 HTML5 `<textarea>` 将 CRLF 归一化为 LF）、需非原生黑客手段越过正常用户路径才能触发的理论边界，或需多重本地可信运维/管理员误操作叠加的理论组合标为 `Critical`/`Blocking`（一律标 `Suggestion`/`Minor`，主控判 `DEFER` 或 `REJECT_OVERENGINEERING`，不得判 `ACCEPT_FIX`）。**R2+ 范围收敛**：R2 及以后复审轮次仅允许对①上一轮 `ACCEPT_FIX` 未闭环或修复不完整、②本次修复新引入的回归缺陷标 `Critical`/`Blocking`，严禁对已闭环旧问题继续“剥洋葱”消耗熔断额度（新发现边缘加固项一律标 `Suggestion`/`Minor` 走 `DEFER`）。
- **V2（`verify` 测试回归验证）**：传 `target_member_id=<worker>` 瞄准该 Worker Worktree 执行真实测试/构建/类型检查，核验零工作区污染（`workspace_modified` 须为 `false`，为 `true` 时检查 `[verify-guard]` 告警）。Codex 另以 `verify_tmpdir_cleaned` 报告独立临时目录是否已清理。派单结果、`swarm_wait`、`last-run.json` 和自动入板 `metadata` 均保留这些布尔值；非验证模式不返回。**硬性边界**：当生产代码零确认缺陷且测试全过时，纯测试加固、变异或边界覆盖率建议必须标为 `Suggestion`/`Minor`，**不得阻塞 `APPROVE`**（主控一律判 `DEFER` 或 `REJECT_OVERENGINEERING`，禁止判 `ACCEPT_FIX`）。

进入 `FINAL_AUDIT` 或切换 `target_member_id` 时默认开**全新会话**（勿盲目 `resume: true` 复用 `PRE_AUDIT` 旧上下文），并传 `stage="FINAL_AUDIT", round=N` 直接拿自动入板的 `event_id`；并行派发 V1+V2 时用 `swarm_wait(member_ids=[...], mode="any")` 回收结果，并将同一份 Diff 的 V1 与 V2 发现统一归入**同一 `round`** 裁决（只算 1 轮，勿拆轮虚耗熔断额度）。按 Gatekeeper 逐条 `cast_verdict(stage="FINAL_AUDIT", round=N, ...)`。有 `ACCEPT_FIX` 回阶段 3 原会话返工，取新 Diff、复验并重新终审。确认全部闭环后落库主控 `FINAL_AUDIT` 的 `APPROVE`。

## 合入与清理红线

在 `swarm_finish` 或任何清理前逐一核对：

1. `swarm_status` 确认无人施工。每个 Worktree 的目标改动均已 `git commit`，核对 `git status --porcelain` 无未暂存、未提交或未跟踪的有效产物。
2. 在用户授权范围内将 `x-swarm/<swarm_id>/<member_id>` 逐个 `git merge` 或 `git cherry-pick` 到目标分支，核对提交和实际 Diff，执行合入后回归。未确认合入严禁清理或强删；决定作废也须用户明确确认后才可人工清理。
3. 两阶段批准、全部合入和回归通过后才调 `swarm_finish`。确认 `COMPLETED`、无残留 Worktree，汇报改动、证据和延后项。Stop 拦截时按原因补项，不得绕过门禁。

## 任一阶段 HALTED：立即交还用户

同阶段 `ACCEPT_FIX` 达到该阶段不同轮次上限即熔断（默认 `3` 轮；复杂预审或终审可在 `swarm_init` 按需配置 `pre_audit_max_rounds` / `final_audit_max_rounds`，范围 `1..10`，但真实缺陷熔断严禁绕过）。见 `halted: true` 或 `HALTED` 立即停止派单与写入，不轮询、不再消耗子代理配额。只读 `board_read`、`swarm_status` 汇总多轮分歧、分支和剩余风险。请用户决定：① 拍板后人工重置或新开一轮；② 人工恢复或新建后按指示 `switch_member` 换人重做；③ 放弃并授权人工清理。等待决定，不把熔断当完成。新建写成员 Worktree 按 Swarm 隔离在 `.x-swarm/wt/<swarm_id>/<member_id>`（兼容存量 `.x-swarm/wt/<member_id>` 绑定），因此 `HALTED` 保留的 Worktree 不会阻塞新 Swarm 复派同名成员。

## 体检、冲突预检、自动唤醒与结构化产物

- **一键体检（`swarm_doctor`）**：可在建队前或排障时调用，只读检查 Node/Git（含 `merge-tree --write-tree`）、插件清单一致性、三家 CLI 与 Codex 沙箱模式（`v2`/`legacy`）、SQLite `quick_check`、Worktree 残留与唤醒通道；右侧栏「体检」支持白名单安全修复（刷新模型缓存、安全 GC 已合入残留 Worktree、清理失效工作区记录）。
- **非破坏性冲突预检（`worktree_preflight`）**：合入前可先调 `worktree_preflight(member_id=...)` 通过 `git merge-tree --write-tree` 预检冲突文件与越界文件（对照 `plan.json` 的 `task_meta.owned_paths`），零工作区污染。Sidecar `Diff` 页支持「冲突预检 → 确认 Squash/Merge 合入」与「安全清理残留」。
- **可选 `agentapi` 主控自动唤醒（`swarm_bind_lead`）**：仅当 `swarm_status` / `swarm_wait` 返回 `wake_health.ready === true`（Sidecar 唤醒消费者心跳存活、`agentapi` 可用、且当前 Swarm 已绑定真实 Lead 对话 UUID）时，主控派完后台长任务才可结束回合等待自动唤醒；否则继续使用 `swarm_wait`。
- **结构化产物与计划元数据**：`board_post` 支持可选 `artifact_paths`（最多 8 条工作区相对路径，自动去重、禁绝对路径与 `..`）。`.x-swarm/plan.json` 支持可选 `task_meta.<member_id>`（`blocked_by`、`owned_paths`、`artifact_paths`、`status`），看板自动告警写域重叠与循环依赖；`PreToolUse` 守卫 Hook 也会在 `ACTIVE` Swarm 下对主控直改业务文件及 Worktree 越界修改发出 `force_ask`。
