---
name: xswarm
description: 组织跨厂商团队完成盲思设计、红队预审、隔离施工与终审交付。
disable-model-invocation: true
---

# /xswarm · 主控工作流

仅响应用户显式输入的 `/xswarm` 或 `/x-swarm:xswarm`，或续办本仓库已有的 ACTIVE Swarm。先读取并全程遵守 [Gatekeeper](../../rules/gatekeeper.md)；主控只编排、审阅、合入和回归，不直接写业务代码。没有用户启动指令也没有活跃任务时，不初始化、不派单、不消耗外部 CLI 配额。

## 定位与编队

1. 确认用户目标、验收标准和授权。所有 control 工具都传业务 Git 仓库绝对路径 `repo_root`，不是插件目录。续办时用 `swarm_status` 核对已有目标、成员、Worktree 与当前 `agent_pool`，`board_read` 恢复当前阶段；不要重复建队。新任务直接调用 `swarm_init(goal)`（默认动态起步，仅建 `coordinator` 并返回用户配置的候选 `agent_pool`；也可传 `coordinator_profile_id` 选定统筹专长主控，或传首批 `members`；仅当仓库存在 `.x-swarm/roster.yaml` / `roster.yaml` 或用户显式指定 `preset_path` 时才使用固定花名册）。随后每次调用都带返回的 `swarm_id`。
2. **对齐原生 Swarm 的灵活按需编队 & 按特长选派**：`swarm_init` / `swarm_status` 返回的 `agent_pool` 只是**可选 Agent 候选池**，绝不是固定人数。主控必须根据当前任务的实际复杂度、模块边界与并行价值，自主决定拉起多少名 `worker`（1~N）和多少名 `verifier`（1~M，`readonly` 静态证伪 V1 / `verify` 测试回归 V2），并对照每个候选 Agent 的 `specialty`（擅长方向），通过 `add_member(member_id, role, mode, profile_id="...")` 把最擅长的模型派到最对口的子任务上（例如前端/UI 选 Gemini 候选、后端/API/排障选 GPT/Codex 候选、统筹/架构选 Opus 候选）。同一 `profile_id` 可按需实例化多名成员，不相关的候选可一名都不派；也可显式传 `driver`/`model`/`effort` 或省略由系统兜底。运行中可用 `switch_member`（支持 `profile_id` 或 `driver`）热切、`remove_member` 移出空闲无 Worktree 成员。切换 `coordinator` 厂商后，既可在右侧栏点击“由当前主控执行”，也可通过源码仓 `npm run coordinate -- --repo <path> --driver claude|codex|agy`，或在通过 `agy plugin install` 安装后直接运行 `node <plugin_dir>/src/orchestrator/coordinator.ts --repo <path> --driver claude|codex|agy`（默认全局路径 `~/.gemini/config/plugins/x-swarm/src/orchestrator/coordinator.ts`）以任意厂商领队运行。
3. `swarm_status` 复核后用 `board_post(stage="DESIGN_BLIND")` 公示编队（`swarm_status` 直接透出运行中成员的实时 `activity`、`elapsed_ms` 与 `run_id`，无需读取内部文件）。公开频道支持 `@成员ID` 定向点名，自动记录 `mentions`；可通过 `swarm_dispatch(..., wake_mentions=true)`、`swarm_wake_mentions(event_id)` 或侧边栏发帖勾选自动唤醒，按原 `session_id` 零常驻精准续聊（未获 `PRE_AUDIT APPROVE` 前强制只读）。单条正文上限 64 KiB，大材料贴文件路径和摘要。读板按 `next_after_id` 续读，单条预览不足时从原游标提高 `max_bytes` 重读。
4. **长派单分段等待、`resume` 边界与自动入板**：
   - `swarm_dispatch` 支持 `async: true` 或默认单次最多阻塞 `wait_ms <= 120000` ms（子代理总超时 `timeout_ms` 可设 5000–600000 ms）；若子代理尚未结束，会先优雅返回 `status: "working"` + `run_id` + 实时 `activity`，避免触发宿主 MCP 180s 硬断连。随后主控应循环调用 `swarm_wait(member_id=..., run_id=..., timeout_ms<=120000)` 拿到最终结果，不要依赖宿主定时器或提前结束回合。若返回 `DRIVER_TIMEOUT`，核对 `details.worktree_summary` 与 `can_resume` 后再决定是否 `resume: true` 续完测试与提交。
   - `resume: true` **仅适用于同阶段、同目录的短距返工或追问**（如 `EXECUTION` 同 Worktree 续跑/返工）；**跨阶段（如 `PRE_AUDIT` → `FINAL_AUDIT`）或变更 `target_member_id`（切换工作目录）时，优先开启全新会话**（省略 `resume` 或传 `resume: false`），速度与稳定性显著更优。
   - `swarm_dispatch` 默认 `record_on_board: true`（建议同步传 `stage` 与 `round`）：若子代理本轮未自行调用 `board_post`，服务端会自动将其最终回复记入消息板（超过 64 KiB 自动截断并将全文落盘至 `.x-swarm/runtime/<member_id>/reports/`）并返回 `event_id`；若子代理已发帖则直接返回其 `event_id`。主控在 `cast_verdict` 时可直接以该 `event_id` 作为 `finding_ref`（如 `event#12:FIN-1`），无需手动搬运摘要。

建队后及目标、分工变更时，主控更新 `<repo_root>/.x-swarm/plan.json`（UTF-8，≤ 64 KiB）。只写：
- `goal: {title, line?}` 与 `tasks: {成员 ID: 一句话职责}`；
- `threads: [{id, title, goal?, tasks: [成员 ID]}]`，按交付成果分 1~6 条工作线。

运行状态、阻塞、裁决与进度只看消息板，不写入计划，也不增设 narrator。
仅在 Antigravity Desktop App / Mobile 中且插件已启用运行时，建队或续办首次公示编队可附一次
[X-Swarm](sidecar://x-swarm/xswarm_panel/) 打开看板；CLI 不输出。

## 1 · DESIGN_BLIND

复杂或开放问题按需用 `add_member(..., profile_id=...)` 从候选池中拉起 2 名以上跨特长/跨厂商具名 Worker，调用 `swarm_blind_round(blind_group="design-r<N>", prompts={...})`。逐份 Brief 要求只读、独立 `blind_submit(stage="DESIGN_BLIND", blind_group="design-r<N>", round=N, content=...)`，不经公开消息传草案。全部交齐后，调用 `blind_reveal`，传同组及完整 `expected_members` 原子开牌；缺谁补谁，不缩短名单。开牌后从 `after_id=0` 重读。

强耦合或单一领域任务可只拉 1 名最对口的具名 Worker 用 `swarm_dispatch(readonly=true)` 起稿。主控综合方案、接口、边界和验收条件，`board_post` 落盘定稿后进入预审。

## 2 · PRE_AUDIT

按任务风险按需用 `add_member(..., role="verifier", profile_id=...)` 从候选池拉起 1 名或多名只读 `verifier`（如 `auditor`、前端/安全专项审查员），调用 `swarm_dispatch(member_id=..., readonly=true, stage="PRE_AUDIT", round=N, prompt=...)`，要求按定稿逐条证伪边界、复杂度、接口冲突并回报证据，不代主控签发裁决。返回值直接附带入板后的 `event_id`，按 Gatekeeper 对每条发现 `cast_verdict(stage="PRE_AUDIT", round=N, finding_ref="event#<event_id>:...", ...)`。有 `ACCEPT_FIX` 回阶段 1 修订，递增轮次再预审。全部闭环且已落库该阶段 `APPROVE` 才能施工。

## 3 · EXECUTION

单模块、共享接口强依赖或 1~3 个强关联文件默认只派 **1 名最擅长该领域的 Worker**。仅在边界无重叠时按模块动态 `add_member(..., profile_id=...)` 并行派 **2~N 名对口 Worker**（例如前端模块派 Gemini 候选、后端模块派 GPT/Codex 候选；人数按模块拆解决定，不照搬候选池条数）。每份 Brief 写明 `Owned paths`、`Forbidden paths`、验收命令和提交要求，同一文件只归一人。

用 `swarm_dispatch(member_id=..., stage="EXECUTION", prompt=..., keepWorktree=true)` 在独立 Worktree 施工；预计超过 2 分钟的长任务可配合 `timeout_ms`（如 360000）与 `swarm_wait` 分段等待。透传用户补充要求时用 `swarm_resume_feedback(member_ids=[...], summary=..., user_verbatim=...)`，保留原话；同目录普通返工或超时续完提交用 `swarm_dispatch(resume=true, keepWorktree=true, ...)`。所有已派 Worker 完成提交、自测通过并报告提交号与结果，才进入终审。

## 4 · FINAL_AUDIT

逐一用 `get_worktree_diff(member_id=...)` 核对相对基线的改动与未跟踪文件（右侧栏 `Diff` 页亦实时追踪）；有截断时补读真实 Diff。派 `readonly` 验证器（V1）证伪 Diff 与需求，并可派 `verify` 测试回归验证器（V2，传 `target_member_id=<worker>` 直接瞄准该 Worker Worktree 执行单测/集成回归，同时严禁修改代码并自动检查工作区未污染）；进入 `FINAL_AUDIT` 或切换 `target_member_id` 时默认开**全新会话**（勿盲目 `resume: true` 复用 `PRE_AUDIT` 旧上下文），并传 `stage="FINAL_AUDIT", round=N` 直接拿自动入板的 `event_id`。按 Gatekeeper 逐条 `cast_verdict(stage="FINAL_AUDIT", round=N, ...)`。有 `ACCEPT_FIX` 回阶段 3 原会话返工，取新 Diff、复验并重新终审。确认全部闭环后落库 `FINAL_AUDIT` 的 `APPROVE`。

## 合入与清理红线

在 `swarm_finish` 或任何清理前逐一核对：

1. `swarm_status` 确认无人施工。每个 Worktree 的目标改动均已 `git commit`，核对 `git status --porcelain` 无未暂存、未提交或未跟踪的有效产物。
2. 在用户授权范围内将 `x-swarm/<swarm_id>/<member_id>` 逐个 `git merge` 或 `git cherry-pick` 到目标分支，核对提交和实际 Diff，执行合入后回归。未确认合入严禁清理或强删；决定作废也须用户明确确认后才可人工清理。
3. 两阶段批准、全部合入和回归通过后才调 `swarm_finish`。确认 `COMPLETED`、无残留 Worktree，汇报改动、证据和延后项。Stop 拦截时按原因补项，不得绕过门禁。

## 任一阶段 HALTED：立即交还用户

同阶段 `ACCEPT_FIX` 满 3 个不同轮次即熔断。见 `halted: true` 或 `HALTED` 立即停止派单与写入，不轮询、不再消耗子代理配额。只读 `board_read`、`swarm_status` 汇总三轮分歧、分支和剩余风险。请用户决定：① 拍板后人工重置或新开一轮；② 人工恢复或新建后按指示 `switch_member` 换人重做；③ 放弃并授权人工清理。等待决定，不把熔断当完成。新建写成员 Worktree 按 Swarm 隔离在 `.x-swarm/wt/<swarm_id>/<member_id>`（兼容存量 `.x-swarm/wt/<member_id>` 绑定），因此 `HALTED` 保留的 Worktree 不会阻塞新 Swarm 复派同名成员。
