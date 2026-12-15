---
name: xswarm
description: 组织跨厂商团队完成盲思设计、红队预审、隔离施工与终审交付。
disable-model-invocation: true
---

# /xswarm · 主控工作流

仅响应用户显式输入的 `/xswarm` 或 `/x-swarm:xswarm`，或续办本仓库已有的 ACTIVE Swarm。先读取并全程遵守 [Gatekeeper](../../rules/gatekeeper.md)；主控只编排、审阅、合入和回归，不直接写业务代码。没有用户启动指令也没有活跃任务时，不初始化、不派单、不消耗外部 CLI 配额。

## 定位与编队

1. 确认用户目标、验收标准和授权。所有 control 工具都传业务 Git 仓库绝对路径 `repo_root`，不是插件目录。续办时用 `swarm_status` 核对已有目标、成员和 Worktree，`board_read` 恢复当前阶段；不要重复建队。新任务调用 `swarm_init(goal, preset_path="presets/default-ultra.yaml")`，随后每次调用都带返回的 `swarm_id`。
2. 默认 `coordinator` 为 agy，`worker_a` 为 Claude Opus，`worker_b` 和只读 `v1` 为 Codex。直接理解用户自然语言，对每个指定的空闲成员调用 `switch_member`。换厂商会清空旧会话，重新派单时从板上提供上下文。例：“opus 主控，两个 worker 用 neon，v1 用 gpt-6.1-sol”：
   - 分别对 `worker_a`、`worker_b` 传 `driver="agy", model="gemini-4-neon-high", effort=null`；
   - 对 `v1` 传 `driver="codex", model="gpt-6.1-sol", effort="high"`；
   - 对 `coordinator` 传 `driver="agy", model="claude-opus-5-5-high", effort=null`。告知用户这只更新台账，MCP 无法热换主会话模型；要实际切换请在客户端换模型或用 `agy --model claude-opus-5-5-high` 重启再续办。
3. `swarm_status` 复核后用 `board_post(stage="DESIGN_BLIND")` 公示编队。定向消息用 `target_id`，正文 @ 不派单。单条正文上限 64 KiB，大材料贴文件路径和摘要。读板按 `next_after_id` 续读，单条预览不足时从原游标提高 `max_bytes` 重读。

建队后及目标、分工变更时，主控更新 `<repo_root>/.x-swarm/plan.json`（UTF-8，≤ 64 KiB）。只写：
- `goal: {title, line?}` 与 `tasks: {成员 ID: 一句话职责}`；
- `threads: [{id, title, goal?, tasks: [成员 ID]}]`，按交付成果分 1~6 条工作线。

运行状态、阻塞、裁决与进度只看消息板，不写入计划，也不增设 narrator。
仅在 Antigravity Desktop App 中且插件已启用运行时，建队或续办首次公示编队可附一次
[X-Swarm](sidecar://x-swarm/xswarm_board/) 打开右侧看板；CLI 不输出。

## 1 · DESIGN_BLIND

复杂或开放问题调用 `swarm_blind_round(blind_group="design-r<N>", prompts={worker_a: ..., worker_b: ...})`。逐份 Brief 要求只读、独立 `blind_submit(stage="DESIGN_BLIND", blind_group="design-r<N>", round=N, content=...)`，不经公开消息传草案。双方交齐后，调用 `blind_reveal`，传同组及完整 `expected_members=["worker_a","worker_b"]` 原子开牌；缺谁补谁，不缩短名单。开牌后从 `after_id=0` 重读。

强耦合任务可只派一名 Worker 用 `swarm_dispatch(readonly=true)` 起稿。主控综合方案、接口、边界和验收条件，`board_post` 落盘定稿后进入预审。

## 2 · PRE_AUDIT

`swarm_dispatch(member_id="v1", readonly=true, prompt=...)`，要求按定稿逐条证伪边界、复杂度、接口冲突并回报证据，不代主控签发裁决。按 Gatekeeper 对每条发现 `cast_verdict(stage="PRE_AUDIT", round=N, ...)`。有 `ACCEPT_FIX` 回阶段 1 修订，递增轮次再预审。全部闭环且已落库该阶段 `APPROVE` 才能施工。

## 3 · EXECUTION

单模块、共享接口强依赖或 1~3 个强关联文件默认只派 **1 名 Worker**。仅在边界无重叠且编队有足够成员时并行派 **2~4 名 Worker**。每份 Brief 写明 `Owned paths`、`Forbidden paths`、验收命令和提交要求，同一文件只归一人。

用 `swarm_dispatch(member_id=..., prompt=..., keepWorktree=true)` 在独立 Worktree 施工。透传用户补充要求时用 `swarm_resume_feedback(member_ids=[...], summary=..., user_verbatim=...)`，保留原话；普通返工用 `swarm_dispatch(resume=true, keepWorktree=true, ...)`。所有已派 Worker 完成提交、自测通过并报告提交号与结果，才进入终审。

## 4 · FINAL_AUDIT

逐一用 `get_worktree_diff(member_id=...)` 核对相对基线的改动与未跟踪文件；有截断时补读真实 Diff。派 `v1`（`readonly=true`）对真实 Diff、需求与测试结果逐项证伪。按 Gatekeeper 逐条 `cast_verdict(stage="FINAL_AUDIT", round=N, ...)`。有 `ACCEPT_FIX` 回阶段 3 原会话返工，取新 Diff、复验并重新终审。确认全部闭环后落库 `FINAL_AUDIT` 的 `APPROVE`。

## 合入与清理红线

在 `swarm_finish` 或任何清理前逐一核对：

1. `swarm_status` 确认无人施工。每个 Worktree 的目标改动均已 `git commit`，核对 `git status --porcelain` 无未暂存、未提交或未跟踪的有效产物。
2. 在用户授权范围内将 `x-swarm/<swarm_id>/<member_id>` 逐个 `git merge` 或 `git cherry-pick` 到目标分支，核对提交和实际 Diff，执行合入后回归。未确认合入严禁清理或强删；决定作废也须用户明确确认后才可人工清理。
3. 两阶段批准、全部合入和回归通过后才调 `swarm_finish`。确认 `COMPLETED`、无残留 Worktree，汇报改动、证据和延后项。Stop 拦截时按原因补项，不得绕过门禁。

## 任一阶段 HALTED：立即交还用户

同阶段 `ACCEPT_FIX` 满 3 个不同轮次即熔断。见 `halted: true` 或 `HALTED` 立即停止派单与写入，不轮询、不再消耗子代理配额。只读 `board_read`、`swarm_status` 汇总三轮分歧、分支和剩余风险。请用户决定：① 拍板后人工重置或新开一轮；② 人工恢复或新建后按指示 `switch_member` 换人重做；③ 放弃并授权人工清理。等待决定，不把熔断当完成。
