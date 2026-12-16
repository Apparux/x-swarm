# M3 实施记录 · feat/m3-sidecar（`v0.3.0-m3` 历史归档）

> **历史快照说明**：本文仅记录 `v0.3.0-m3` 初版只读看板封板时的实现数据（9 文件 / 1,034 行、61 项单测）；当前主干已演进至 `v0.4.0+`（6 Tab 面板、Sidecar 本地控制面、时间轴回放、像素蜜蜂、Diff/Catalog/Defaults 面板），现行基线以 [M3_SPEC.md](./M3_SPEC.md) 顶部 §0 及根目录 [README.md](../README.md) 为准。

## 1. 范围与行数

相对 `main` 的 `3f82b34`，新增核心 **9 文件 / 991 行**（`wc -l`，含空行、注释和前端），新增第三方依赖 **0**。

| 范围 | 文件与行数 |
| --- | --- |
| 插件 | `sidecars/xswarm_board/sidecar.json` 18、`assets/logo.svg` 6 |
| 服务 | `src/sidecar/snapshot.ts` 206、`src/sidecar/sse.ts` 83、`src/sidecar/server.ts` 111 |
| 页面 | `src/sidecar/web/` 下 `index.html` 49、`styles.css` 89、`app.js` 339、`graph.js` 90 |
| 既有文件最小适配 | `plugin.json` +2/−1、`scripts/install-plugin.mjs` +8/−2、`skills/xswarm/SKILL.md` +8/−0 |
| 测试与交付 | 新增 `tests/sidecar-snapshot.test.ts`、`tests/sidecar-http.test.ts` 和本记录；补充 `tests/plugin-install.test.ts` |

## 2. 验收

- `node --test tests/*.test.ts`：退出 0，M1/M2 39 + M3 13 = **52/52**，0 失败、0 跳过。安装用例在临时 HOME 执行 `node scripts/install-plugin.mjs` 默认 sync、`--mode symlink` 与 `--uninstall`，验证清单入口、logo、严格校验、托管保护和卸载。
- `npx tsc --noEmit`：首次 HTTP 测试请求头联合类型报 TS2345；分开缺失与错误 token 两条断言后退出 0，0 错误。`node --test --test-name-pattern='multiple workspaces' tests/sidecar-http.test.ts` 1/1 通过。
- `agy plugin validate . --strict --json`（1.5.30）：退出 0，`sidecars: 1`，`findings: []`，0 error / warning / note。

## 3. 实测

- Node v25.9.0：`node src/sidecar/server.ts --repo-root <临时仓库绝对路径> --port 0` 监听 `127.0.0.1:50342`。Chrome 360px 实际加载四页，`/api/swarm` 初始 `NO_BOARD`，建库后 SSE 自动点亮。Board 单稿锁定，开牌后双稿窄屏堆叠，标签样文本原样显示；Members 跨厂商切换提示清空会话；暗色 Graph 选中节点显示点名和裁决计数；Raw 按需可读。进程 SIGTERM 退出 0。补验 360px 跨层箭头绕开中间成员、键盘 End 切页和 680px 筛选盲思后并列对照，浏览器无报错。
- 临时 SQLite + HTTP：`/api/swarm/messages` 分页、`/raw` 最新 500 条及锁态脱敏、`/events` 首帧及 WAL/计划变更 2 秒内到达、`POST /api/swarm/member` 落库及双客户端即时广播、400/401/403/404/409/413 和第 33 路 SSE 拒绝均有覆盖。Node 与本机 Antigravity Helper（`ELECTRON_RUN_AS_NODE=1` + `register_loader.js`）从清单目录启动，后者提供真实 `/preload.js`；持有 SSE 时分别收到 SIGTERM/SIGINT，均 2 秒内正常退出。

- 本机四成员临时库、单订阅、预热一次后：版本探测 100 次 P95 0.127 ms；从发起 POST 到收到 SSE 帧 20 次 P95 1.173 ms。仅代表本次本地样本。Chrome 注入开牌后首次 `/messages` 503，第二次请求恢复双稿。

## 4. 审查取舍

- 聚焦审查后，读侧拒绝仓库归属不匹配的 Swarm；发现 WAL 缺 SHM 时先显示空态，等写端恢复，不以 immutable 忽略 WAL。积压客户端断开回收，消息请求瞬时失败最多自动重试两次。`node --test tests/sidecar-*.test.ts` 13/13，随后全量复验通过。

- 目录发现 Sidecar，sync 只复制轻壳并重写入口，依赖源码目录保持可用。未安装到真实用户 HOME 或重启 Antigravity；Desktop 内胶囊、宿主工作区推送与主题切换仍需按规格 §9.4 人工验收。
- 保持 M1 内核、表结构和 M2 Hook 不变。只读使用一致快照，无 WAL 时走 immutable；热切复用 M1 schema 与事务。开牌前以 worker 名单提示预期成员，开牌后以 `blind_revealed.expected_members` 为准。`plan.json` 只描述目标与分工，不存运行状态。
- SSE 按工作区候选和可选 Swarm ID 共享探测，最后一条连接关闭即停。仅推概览，消息计数或锁态变化时重读分页，Raw 不随流推送。无前端构建链、额外数据库或常驻监听进程。

## 5. 第 1 轮返工（基线 `7ae3125`）

- **CR-01 / CR-03**：Sidecar 直接打开已有库，不初始化 schema 或切换日志模式；读写等锁上限 500 ms，忙态返回 503。写事务内核验主控绑定，角色错 403、成员缺失 404，拒绝时不改成员和事件。真实文件 WAL 持锁时 POST 返回 `DATABASE_BUSY`，SIGTERM 后子进程在 2 秒内以 0 退出。
- **CR-02 / CR-04**：换厂商清空未编辑模型，切回恢复，保留手输值；仅最新 Swarm 读取不早于建队时间的计划，概览和 Raw 同步降级，保留版本探测。
- **CR-05**：只在 Board / Graph 读消息，同队单轮分页、合并在途更新、按游标续读；换队作废旧响应，锁数变化全量重读。Chrome 实测 Overview / Members 零消息请求，首轮游标 `0 → 500`，追加从 `502` 续读，开牌从 `0` 重读。
- **G-01 / G-02 / P-01 / P-02**：Chrome 实测浅色 `color(srgb …)`、深色 Display-P3、宿主查询串与工作区未就绪时的 Raw。删去热切对计划软链的无关检查（读侧仍拒绝）及图谱 `user_feedback` 死分支。
- **最终验收**：`npx tsc --noEmit` 退出 0；`node --test tests/*.test.ts` **59/59**（新增 7 条），0 失败、0 跳过；`agy plugin validate . --strict --json` 退出 0，`sidecars: 1`、`findings: []`。`wc -l` 核心 **9 文件 / 1,033 行**（`snapshot.ts` 221、`app.js` 366，其他行数同 §1），净增 42 行，无新增依赖，未改 M1、M2 Hook 或规格。

## 6. 第 2 轮封板收口（基线 `40d60f1`）

- **CR-06**：同队瞬时空页复用有限重试并保留全量标记，切队后静默丢弃旧响应。Chrome 模拟开牌后首个 `/messages` 返回 `NO_BOARD`，无需新 SSE，游标 `0 → 0` 自动恢复双稿。
- **CR-07**：同队快照不重建 Board 消息节点。Chrome 实测仅更新计划时原长稿节点保持展开，随后从游标 `3` 续读并显示新消息。
- **验收**：`npx tsc --noEmit` 退出 0；`node --test tests/*.test.ts` **61/61**（新增 2 条），0 失败、0 跳过；`agy plugin validate . --strict --json` 退出 0，`sidecars: 1`、`findings: []`。核心 **9 文件 / 1,034 行**（`wc -l`）；生产代码仅 `src/sidecar/web/app.js`，净增 1 行至 367 行。
