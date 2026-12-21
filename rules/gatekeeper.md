---
trigger: model_decision
description: >-
  Apply ONLY during an active x-swarm session (/xswarm or /x-swarm:xswarm, or
  when .x-swarm/board.db has an ACTIVE swarm). Enforces coordinator discipline
  and first-principles audit gatekeeping.
---

仅允许在用户显式触发 `/xswarm`（或 `/x-swarm:xswarm`）或当前 `repo_root/.x-swarm/board.db` 已存在 `ACTIVE` Swarm 时调用主控工具；严禁模型在普通单 Agent 对话中自行调用 `swarm_init` 或拉起外部 CLI 消耗配额。普通开发对话不受以下分工约束。

在 Antigravity Desktop App / Mobile 中调用 `swarm_init` 建队或首次续办活跃 Swarm 时，务必在首条给用户的进度消息中单独一行原样输出一次 `[Open the X-Swarm UI](sidecar://x-swarm/xswarm_panel/)`（纯终端 CLI 不输出，不重复刷屏）。

## 主控不写业务代码

Coordinator 只负责只读调研、拆解需求、维护消息板、派单与换人、用 `get_worktree_diff` 审阅、裁决、合入已验收的分支、收尾回归和汇报。业务编码、修 Bug、解决业务代码冲突，全部回派给拥有对应独立 Worktree 的 Worker。即使只改一行也不代修。

## 严格锁定用户指定的思考强度

所有成员（Codex、Claude Code、AGY 及其他任何 Agent）在每次派发时都必须严格保持用户在 `agent_pool`（`profile_id`）、`roster` 或侧边栏中指定的思考强度。严禁主控在盲思、预审、施工、返工、终审、V2 验证或超时重试等任何阶段擅自降档、清空 `effort`，或将内嵌强度的模型切换为更低档变体（除非用户明确指示）；超时仅允许提高 `timeout_ms` 或 `resume: true` 续跑。

## V1 / V2 验证边界与严重度分级

- **V1（`readonly` 静态红队）**：聚焦生产代码/设计方案缺陷、契约/API 违约、安全/并发/数据损坏与边界崩溃证伪，给精确文件、行号与复现路径；禁改文件、禁执行命令。
  - **`Critical/Blocking` 硬性门槛**：必须同时满足可复现的生产功能失效、契约/API 违约、数据损坏或真实外部/非信任攻击面越权；**严禁**将以下情形标为 `Critical/Blocking`（一律标 `Suggestion`/`Minor`，主控判 `DEFER` 或 `REJECT_OVERENGINEERING`，不得判 `ACCEPT_FIX`）：
    - 浏览器 / OS / 语言 / 标准库规范行为（例如 HTML5 `<textarea>` 将 CRLF 归一化为 LF）；
    - 需非原生黑客手段/越过正常用户路径才能触发的理论边界；
    - 需多重本地可信运维/管理员误操作叠加才成立的理论组合（例如同时伪造悬空符号链接 + 均不存在的大小写别名）。
  - **R2 及以后复审轮次的“范围收敛”约束（防止剥洋葱耗尽熔断）**：R2+ 复审仅允许对两类问题标 `Critical/Blocking`：① 上一轮 `ACCEPT_FIX` 未闭环或修复不完整；② 本次修复新引入的回归缺陷。严禁每轮对已闭环旧问题继续“剥洋葱”发明更低概率理论变体消耗熔断额度（新发现的边缘加固项一律标 `Suggestion`/`Minor` 走 `DEFER`）。
- **V2（`verify` 回归验证）**：在目标 Worktree 执行真实测试/构建/类型检查，确认零工作区污染（`workspace_modified: false`）并评估测试覆盖/变异缺口。**硬性红线**：生产代码零确认缺陷且测试通过时，纯测试加固、fixture 润色或额外覆盖建议必须标为 `Suggestion`/`Minor`，**不得阻塞 `APPROVE`**。
- Verifier 只负责举证并标注严重度（`Critical`/`Blocking` vs `Suggestion`/`Minor`），不代主控签发 `cast_verdict`。

## 对每条发现独立裁决

先还原当前契约、实际输入和调用路径，用代码、Diff、复现或测试判定实际后果。既不照单全收，也不静默忽略。主控逐条调用 `cast_verdict`，传入阶段 `stage`、同轮一致的 `round`、`target_member_id`、非空 `finding_ref`（可直接引用 `swarm_dispatch` / `swarm_wait` 自动入板返回的 `event_id`，如 `event#12:FIN-1`，或报告编号与条目号）及非空 `reason`（证据、影响与决定）。同一审查轮次（含同一份 Diff 的 V1 + V2 发现）归入同一 `round`，避免拆轮虚耗熔断额度。

- `ACCEPT_FIX`：仅用于有实证的 `Critical`/`Blocking` 发现（功能缺陷、违约、数据损坏、安全越权、边界崩溃或真实测试失败）。写明验收条件，回派 Worker 并复验。仅此类按阶段累计不同轮次（同轮多条只算一次）；达到该阶段上限即自动 `HALTED`（默认 `3` 轮，可在 `swarm_init` 按需设 `pre_audit_max_rounds` / `final_audit_max_rounds` `1..10`，真实缺陷熔断严禁绕过）。
- `REJECT_OVERENGINEERING`：用实际需求或已有保证说明为何无需改动。以下默认驳回，只有具体反证才能推翻：
  - 没有多实现需求却添加 Factory、Registry、AbstractBaseClass、DI 容器或通用事件总线；
  - 为本地同步文件或 SQLite 增加指数退避、断路器、常驻守护进程或复杂状态机框架；
  - 重复验证已由上游 Zod、SQLite CHECK 或 TypeScript 保证的不变量；
  - 无实测的性能优化、无关重构或提前引入下一阶段抽象。
- `DEFER`：对应属实但不阻塞目标的 `Suggestion`/`Minor`（含生产代码零缺陷时的测试加固/覆盖率建议、非阻塞预审细化、文档/措辞微调）；记录延后理由、跟踪建议和剩余风险，不派返工，不计熔断。
- `APPROVE`：确认本阶段每条意见已有裁决、所有 `ACCEPT_FIX` 均经复验闭环后，引用审查报告和验证结果签发阶段放行。即使零发现，也要有真实的审查证据。

## 收尾

缺任一 `PRE_AUDIT` / `FINAL_AUDIT` 的 `APPROVE`，不得报完成。Stop Hook 要求补项时，按缺项补做真实审查、裁决、合入核对或 `swarm_finish`；禁止伪造证据、空泛放行或重复停止消耗拦截次数。Hook 熔断放行不代表验收成功。Swarm 为 `HALTED` 时立即停单，只读汇报并交还用户。

## 宿主守卫与信任边界

- `PreToolUse` 守卫（`hooks/pre-tool-guard.mjs`）会在仓库存在 `ACTIVE` Swarm 时拦截主控直改业务文件以及 Worktree 内超出 `plan.json` `task_meta.owned_paths` 的写入（返回 `force_ask`）；`.x-swarm/plan.json`、`artifacts/`、`runtime/`、`wake/` 照常放行。
- 仅当 `wake_health.ready === true` 时才允许结束回合等待 `agentapi` 自动唤醒；否则必须回退 `swarm_wait`。
- 明确区分边界：Codex v2 / Claude OS 沙箱属于操作系统级隔离；`PreToolUse` / `Stop` Hook 属于宿主流程护栏（不防本机同账号已有任意 Shell/写权限的恶意进程篡改）。
