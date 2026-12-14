# M2 实施记录 · feat/m2-plugin

## 1. 范围与行数

相对 `main` 的 `b155f26`，按新增文件 `wc -l`、已有文件 `git diff --numstat` 统计，以下不计本记录本身。

| 范围 | 文件与行数 |
| --- | --- |
| 插件配置与预设 | `plugin.json` 7、`hooks.json` 11、`mcp_config.json` 14、`presets/default-ultra.yaml` 26 |
| 指令 | `skills/xswarm/SKILL.md` 50、`rules/gatekeeper.md` 30 |
| 脚本 | `hooks/stop-audit-check.mjs` 82、`scripts/install-plugin.mjs` 119 |
| M1 补丁 | `src/mcp/server.ts` +170/−15、`src/mcp/tools.ts` +6/−3、`src/db/board.ts` +31/−5、`src/db/schema.sql` +1/−1 |
| 回归 | `tests/stop-hook.test.ts` 102、`tests/coordinator-mcp.test.ts` 162、`tests/plugin-install.test.ts` 92 |

新增核心文件 8 个；脚本与 TS/SQL 新增行（含空行、注释）共 409 行。主控复用 M1 tools/runner → board/drivers，Hook 与安装器直用 Node 内置模块。未增加依赖，未改驱动、编排器、M1 测试或全局配置。

## 2. 验收

- Node v25.9.0，`npx tsc --noEmit`：退出 0，0 错误。
- `node --test tests/*.test.ts`：退出 0，31/31 通过（M1 19、M2 12），失败/跳过均为 0。使用真实临时 Git 仓库、SQLite/WAL、stdio MCP 和 Hook 子进程。
- 聚焦复核后补强忽略文件保护、分支锁失败重试和安装文件防覆盖。`node --test tests/coordinator-mcp.test.ts tests/plugin-install.test.ts tests/mcp-tools.test.ts`：退出 0，9/9，0 跳过；复跑类型检查退出 0。
- 按 §9.4 离线验收。未跑 `node scripts/smoke-test.ts`，本轮未验证三家在线 CLI 的实际派单和续聊，不沿用 M1 历史冒烟结果。

## 3. 本地挂载

`agy 1.5.30`，隔离临时 HOME。`agy plugin validate . --strict --json` 退出 0：Hook、MCP、Rule、Skill 各 1，0 error、0 warning；仅通用图标 note。`node scripts/install-plugin.mjs` 后 `agy plugin list --json` 列出 `x-swarm` 0.2.0、`enabled: true`；重复安装、`--uninstall` 和重复卸载通过，插件及托管短入口无残留。workspace 模式实测 sync ↔ symlink 切换及卸载；软链创建成功不代表运行时会加载，默认用实体轻壳。

另用 `node src/mcp/server.ts --coordinator` 在临时仓库初始化，Stop 首次返回 `continue` 并列出两阶段缺项。未安装到真实用户 HOME，未运行在线 `agy -p` 验证斜杠展开。临时仓库、测试进程与挂载已清理。

## 4. 评审注意

- 无 WAL 的已关闭数据库使用 `readOnly` + `immutable=1`，避免 SQLite 自行创建 `-wal`/`-shm`；已有 WAL 时读事务取一致快照。按 §6 以最新 Swarm 为准：两次批准后仍为 ACTIVE 会提示 `swarm_finish`。同缺项拦 3 次，第 4 次放行并请求人工介入，不修改 Swarm 状态。
- `swarm_finish` 不复用 M1 的强制丢弃清理。两阶段均需批准且不能有更新的待修裁决；核对分支、干净状态（包括忽略文件）及目标 HEAD。cherry-pick 需补丁等价且改动路径最终内容一致；冲突改写或后续同路径修改会保留现场，需人工核实。仅分支删除失败时可重试。
- 按 §1.2 零迁移：新库支持 `DEFER`，已有 M1 库的旧 CHECK 不会被 `CREATE TABLE IF NOT EXISTS` 改写。`board_read` 按序列化事件数组的 UTF-8 字节计费；超大首条返回可解析预览并推进游标，取详情需用原游标增大预算。
- 安装器按上次写入的内容指纹识别托管文件，避免重装、切换模式或卸载时破坏用户编辑。源码和 Hook 通过绝对路径引用，移动仓库或修改静态文件后需重新挂载。
