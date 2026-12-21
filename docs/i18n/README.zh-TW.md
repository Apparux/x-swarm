<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>專為 Antigravity 打造的跨廠商多 Agent 編排外掛程式</strong><br/>
  盲思設計 · 紅隊對抗驗證 · 獨立 Git Worktree 隔離 · 原生 Sidecar 看板 · 零 Token 閒置等待
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <strong>繁體中文</strong> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## 專案簡介

**X-Swarm**（`v0.10.0`）是一款為 [Antigravity](https://antigravity.google) 打造的客製化外掛程式與原生側邊欄看板（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）。它透過**共用 SQLite WAL 附加式（append-only）訊息板**與**統一 stdio MCP Server**，將 **Antigravity CLI（`agy`）**、**Claude Code（`claude`）** 與 **Codex CLI（`codex`）** 三方 Agent 組織進同一個嚴謹的工程協作閉環。

無論是 **主控領隊（Coordinator）**、**並行實作者（Worker）** 還是 **對抗式驗證器（Verifier）**，所有角色皆支援跨廠商自由指派與線上熱切換，並具備本機 CLI 模型／思考強度自動偵測、SQL 層級盲思隔離、獨立 `git worktree` 隔離、`@mention` 精準續聊喚醒，以及兩階段稽核 Stop 門禁。

## 核心特性

- **全角色跨廠商自由指派與熱切換（`agy` / `claude` / `codex`）**
  - 支援**動態按需編隊**（`swarm_init(dynamic=true)` + `add_member` / `remove_member`）與 Worker 跨廠商輪替池，同時相容宣告式編隊設定（專案層級 `.x-swarm/roster.yaml`、`roster.yaml` 或內建 `presets/full-roster.yaml`）。
  - 可在側邊欄或 MCP 中針對任意閒置成員即時切換廠商、模型與思考強度（同廠商切換保留 `session_id`；跨廠商切換自動清除舊工作階段與不相容的思考強度）。
  - 主控（Coordinator）同樣支援以任意廠商實際運行：既可透過獨立啟動器 `npm run coordinate` 以 `claude` / `codex` / `agy` 領隊，也能在側邊欄 `Members` 分頁一鍵觸發由目前主控執行。
- **本機 CLI 設定自動偵測 & 依模型精準匹配思考強度**
  - 不再寫死過時模型或三家共用同一套強度清單，直接讀取本機真實環境：
    - **`agy`**：讀取 `~/.gemini/antigravity-cli/settings.json` 與 `agy models`（附帶磁碟快取與 single-flight 背景非同步更新，不阻塞首屏），自動依模型家族歸納內嵌強度變體（如 `gemini-4-neon-*` 改選強度時自動同步切換對應模型 ID），對無強度分級的模型（如 Orchestrator 系列）自動停用強度選項。
    - **`claude`**：僅依白名單擷取 `~/.claude/settings.json` 中的預設模型、`ANTHROPIC_DEFAULT_*_MODEL` 別名對應與各模型 `effortLevel`（絕不讀取或外洩 Token 與 Base URL），思考強度嚴格限定為 `low`–`max`（過濾不支援的 `none`）。
    - **`codex`**：讀取 `$CODEX_HOME/config.toml` 與 `$CODEX_HOME/models_cache.json`，精準對應**每個模型**真實的 `supported_reasoning_levels`（例如支援 `ultra`、`persistent`）。
  - 內建預設策略將模型與強度皆留空（`null`），預設直接跟隨你本機各 CLI 的最新設定。
- **盲思設計、雙模對抗驗證器與 3 輪熔斷門禁**
  - **SQL 層級盲思隔離（`DESIGN_BLIND`）**：Worker 透過 `blind_submit` 提交草案（`blind_locked = 1`），全員交齊前同伴無法查看；全員繳交完畢後由主控呼叫 `blind_reveal` 進行原子揭露。
  - **雙模式對抗式驗證器（Verifier）**：
    - **`readonly`（V1 靜態證偽）**：第一性原理與 Diff 架構審閱，禁止寫入檔案、禁止執行命令。
    - **`verify`（V2 測試回歸驗證）**：可傳入 `target_member_id` 直接瞄準指定 Worker 的 Worktree 執行單元／整合回歸測試，同時在三方 CLI 層面禁止編輯業務程式碼，並在執行前後快照 `HEAD` 與 `git status`，自動偵測工作區是否遭到意外污染。
  - **四態裁決 & 3 輪自動熔斷**：主控逐條簽發 `ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER` / `APPROVE`；同一階段累計 3 個不同輪次的 `ACCEPT_FIX` 會自動設為 `HALTED` 並阻斷一切後續派工。
  - **Stop Hook 強制門禁**：[hooks/stop-audit-check.mjs](../../hooks/stop-audit-check.mjs) 會攔截缺少 `PRE_AUDIT APPROVE`、`FINAL_AUDIT APPROVE`、未清理 Worktree 或未呼叫 `swarm_finish` 的提前結束行為。
- **獨立 Git Worktree 並行隔離與安全合入**
  - 每個 `write` 實作者獨占 `.x-swarm/wt/<swarm_id>/<member_id>` 目錄與 `x-swarm/<swarm_id>/<member_id>` 分支，並行開發零衝突。
  - `swarm_finish` 強制驗證兩階段主控核准、工作區乾淨，以及分支已 `git merge` 或補丁等價 `git cherry-pick` 至目標分支，確認無誤後才清理 Worktree 並標記為 `COMPLETED`。
- **零 Token 閒置等待 & `@mention` 精準續聊**
  - 子代理單輪完成即結束程序（0 閒置 Token、無常駐輪詢背景服務），透過 `session_id`（`agy --conversation` / `claude --resume` / `codex exec resume`）精準接續原對話脈絡。
  - 公開訊息板自動解析內文 `@member_id`（忽略電子郵件與發送者自身），支援側邊欄發帖勾選自動喚醒、`swarm_dispatch(wake_mentions=true)` 接力喚醒或 `swarm_wake_mentions` 手動喚醒，並受最大跳數上限與預審唯讀門禁保護。
- **即時串流活動追蹤 & 原生風格 Sidecar 看板**
  - `src/drivers/activity.ts` 即時解析三方 CLI 的工具呼叫（讀／寫檔案、執行命令、搜尋）與思考摘要，看板即時呈現成員工作狀態。
  - 零前端打包建置鏈的原生風格 Sidecar 看板，內建 6 大視圖：**Overview**（像素蜂群總覽、階段與熔斷監控）、**Board**（搜尋／篩選、盲思對照、裁決流、`@mention` 發帖喚醒）、**Members**（動態增刪、跨廠商熱切換、本機設定同步、主控執行）、**Graph**（協作關係拓樸 + 時間軸逐步回放）、**Diff**（各 Worktree 提交清單與語法著色 Diff）、**Raw**（分段唯讀快照與一鍵複製）。

---

## 架構總覽

<p align="center">
  <img src="../../assets/architecture.jpg" alt="X-Swarm 全角色自由指派架構總覽" width="100%" />
</p>

## 側邊欄看板預覽

原生嵌入 Antigravity 右側欄（`AUX_PANE`），支援即時 SSE 同步、像素蜂群狀態與 6 大視圖（點擊圖片可檢視 2x 高解析度大圖）：

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Overview 總覽" width="100%" /><br/>
      <strong>Overview · 任務總覽與即時活動流</strong><br/>
      <sub>階段進度條、即時工具執行摘要、工作執行緒與稽核門禁監控</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Board 訊息板" width="100%" /><br/>
      <strong>Board · 盲思對照與紅隊裁決流</strong><br/>
      <sub>雙稿原子揭露對比、<code>@mention</code> 路由、四態裁決與發帖喚醒</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Members 成員編隊" width="100%" /><br/>
      <strong>Members · 跨廠商成員與雙模驗證器</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> 分層編隊、獨立 Worktree 與工作階段追蹤</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="本機設定自動偵測與預設策略" width="100%" /><br/>
      <strong>Catalog · 本機模型偵測與輪替池</strong><br/>
      <sub>自動讀取本機 <code>agy</code> / <code>claude</code> / <code>codex</code> 設定，依模型連動思考強度</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph 蜂巢協作圖譜與回放" width="100%" /><br/>
      <strong>Graph · 蜂巢協作圖譜與時間軸回放</strong><br/>
      <sub>Hive / Mentions 雙視圖切換、紅隊裁決連線與逐步復盤滑桿</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Diff 即時 Worktree 異動追蹤" width="100%" /><br/>
      <strong>Diff · Worktree 即時提交與程式碼對比</strong><br/>
      <sub>依分支彙整提交紀錄、增刪行統計與語法著色統一 Diff</sub>
    </td>
  </tr>
</table>

---

## 四階段工作流與門禁

| 階段 | 目標 | 強制門禁與保障 |
|---|---|---|
| **1. `DESIGN_BLIND`** | 跨廠商並行盲思獨立起草 | 草案在 SQLite 中保持 `blind_locked = 1`，全員交齊前同伴不可見；齊稿後以原子 `blind_reveal` 一次揭露。 |
| **2. `PRE_AUDIT`** | 撰寫程式碼前進行對抗式方案預審 | 主控依第一性原理逐條 `cast_verdict`（`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`），未獲主控 `PRE_AUDIT APPROVE` 前禁止派發寫入任務。 |
| **3. `EXECUTION`** | 獨立 Git Worktree 並行編碼 | 每名寫入成員獨占 `.x-swarm/wt/<swarm_id>/<member_id>`；使用者補充意見透過 `swarm_resume_feedback` 逐字傳遞並沿用原 `session_id` 續聊。 |
| **4. `FINAL_AUDIT`** | 真實 Diff 審閱（V1）+ 測試回歸（V2） | 驗證器審閱 `get_worktree_diff`，並在 `verify` 模式下傳入 `target_member_id` 直接於目標 Worktree 執行測試；必須在有效預審核准之後簽發主控 `FINAL_AUDIT APPROVE`。 |
| **5. `COMPLETED`** | 合入目標分支、執行回歸並清理 | `swarm_finish` 驗證兩階段核准、分支已合併且工作區乾淨後再清理 Worktree；任一階段 `ACCEPT_FIX` 滿 3 輪自動進入 `HALTED` 交由人工決策。 |

---

## 環境需求

- **Node.js 24+**（已於 Node `v25.9.0` 驗證；使用原生 TypeScript 執行與內建 `node:sqlite`）
- **Git**（支援 `git worktree`）
- **Antigravity**（桌面端 App 與／或 `agy` CLI）
- 依需求安裝並登入欲參與協作的本機 CLI：
  - `agy`（Antigravity CLI）
  - `claude`（Claude Code CLI）
  - `codex`（OpenAI Codex CLI）

---

## 安裝與解除安裝

### 一鍵安裝（推薦，零依賴開箱即用）

無需預先複製儲存庫或執行 `npm install`，直接透過 Antigravity 官方外掛命令安裝即可：

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

安裝完成後驗證是否生效：

```bash
agy plugin list
```

> X-Swarm 內建精簡無外部傳遞依賴的純 ESM 執行時期（`src/vendor/`，詳見 [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)），安裝後即可直接在 Antigravity 中使用 `/xswarm`、Coordinator MCP Server、Stop Hook 與原生側邊欄看板。

### 更新外掛

```bash
# 重新執行安裝指令即可自動覆蓋更新
agy plugin install https://github.com/Apparux/x-swarm

# 或直接增量拉取（更快）
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### 從原始碼本機掛載（開發／二次修改）

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

如需開發測試或靜態型別檢查（`npm run typecheck` / `npm test`），再依需求安裝開發依賴：

```bash
npm install
```

其他本機掛載選項：

```bash
# 僅掛載至指定工作區
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# 符號連結模式（部分 agy 版本可能會略過跨根目錄符號連結，建議使用預設 sync 模式）
node scripts/install-plugin.mjs --mode symlink
```

### 完整解除安裝

#### 1. 解除安裝外掛本體

```bash
# 透過 `agy plugin install` 安裝的：
agy plugin uninstall x-swarm

# 透過 `scripts/install-plugin.mjs` 本機掛載的：
node scripts/install-plugin.mjs --uninstall
# （工作區掛載請加上：--scope workspace --target /path/to/your-repo）
```

> 也可以在 Antigravity 桌面端的 **Plugins / Customizations** 面板中找到 **X-Swarm** 直接停用或解除安裝。

#### 2. （選用）徹底清理本機策略設定與快取

```bash
# 刪除右側欄儲存的全域預設角色策略（defaults.json）與 agy 模型偵測快取
rm -rf ~/.gemini/config/x-swarm

# 清理早期版本可能遺留的重複短入口（如存在）
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. （選用）清理業務儲存庫中的歷史看板、Worktree 與分支

> ⚠️ **注意**：清理前請確認所有需要的 Worker 分支變動已合併至目標分支。

```bash
cd /path/to/your-git-repo

# 移除殘留的 x-swarm worktree（如有）
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# 刪除殘留的 x-swarm/* 臨時分支（相容 macOS 與 Linux）
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# 刪除儲存庫內的訊息板資料庫、計畫與執行時期目錄
rm -rf .x-swarm
```

#### 4. 驗證已徹底解除安裝

```bash
agy plugin list --json   # 確認輸出中已不再包含 x-swarm
```

---

## 快速上手

### 1. 在 Antigravity 中啟動 Swarm

在任意 Git 專案對話中明確輸入：

```text
/xswarm <描述你的開發目標與驗收標準>
```

> **配額保護**：在一般單 Agent 對話中絕不會自行初始化或啟動外部 CLI；僅在明確觸發 `/xswarm`（或 `/x-swarm:xswarm`）或目前儲存庫 `.x-swarm/board.db` 已存在 `ACTIVE` Swarm 時才會啟用。

### 2. 設定預設角色策略或自訂 `roster.yaml`

- **動態編隊（預設推薦）**：開啟右側 **X-Swarm** 看板 → **Members** 分頁，檢視本機自動偵測到的三方模型與思考強度，自訂預設 Coordinator、Worker 跨廠商輪替池與 Verifier 策略（持久化儲存於 `~/.gemini/config/x-swarm/defaults.json`）。
- **宣告式 `roster.yaml`**：在業務儲存庫根目錄放置 `.x-swarm/roster.yaml` 或 `roster.yaml`（自動探索），或在 `swarm_init` 時傳入 `preset_path`（例如 `presets/full-roster.yaml`）。

預設範例（[`presets/full-roster.yaml`](../../presets/full-roster.yaml)）：

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null 表示沿用本機 CLI 預設設定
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

### 3. 透過命令列自由指派任意廠商擔任主控領隊

使用 `claude`、`codex` 或 `agy` 直接啟動主控領隊輪次：

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "實作功能 X 並補齊測試" \
  --driver claude \
  --preset presets/full-roster.yaml
```

常用參數：`--driver agy|claude|codex`、`--model <id>`、`--effort <level>`、`--dynamic`、`--preset <path>`、`--resume`、`--prompt "<本輪指令>"`、`--allow-merge`。

### 4. 使用 `@mention` 喚醒並續聊成員

- **側邊欄發帖**：切至 **Board** 分頁點擊 **發帖（Post）**，點選快捷 `@成員` 標籤或輸入 `@worker_a ...`，保持勾選 **自動喚醒 @成員** 後發送。被 `@` 的閒置成員會自動攜帶原 `session_id` 喚醒續聊，完成後立即結束。
- **Agent 間連動**：主控呼叫 `swarm_dispatch` 時傳入 `wake_mentions: true`，或依訊息編號呼叫 `swarm_wake_mentions(event_id)` 喚醒。

### 5. 獨立執行 Sidecar 看板預覽

亦可脫離 Antigravity 單獨啟動本機看板進行除錯：

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## 目錄結構

```text
x-swarm/
├── plugin.json                  # Antigravity 外掛清單 (v0.10.0)
├── mcp_config.json              # 主控 MCP Server 設定
├── hooks.json                   # Stop Hook 註冊清單
├── assets/
│   ├── logo.svg                 # 外掛圖示
│   ├── architecture.jpg         # 全角色自由指派架構總覽圖
│   └── screenshots/             # Sidecar 6 大核心面板實拍圖
├── skills/xswarm/SKILL.md       # /xswarm 主控工作流指令
├── rules/gatekeeper.md          # 第一性原理稽核與門禁規則
├── hooks/stop-audit-check.mjs   # Stop Hook 雙階段稽核與收尾攔截器
├── presets/                     # 內建編隊預設 (default / default-ultra / full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE 清單
├── scripts/
│   ├── install-plugin.mjs       # 全域／工作區安全安裝與解除安裝腳本
│   └── smoke-test.ts            # 三方真實 CLI 線上端到端冒煙測試
├── src/
│   ├── db/                      # SQLite WAL Schema 與訊息板交易核心
│   ├── drivers/                 # agy/claude/codex 驅動、本機能力偵測與即時活動流解析
│   ├── mcp/                     # 成員／主控統一 stdio MCP Server 與工具驗證
│   ├── orchestrator/            # 派工編排器、Worktree 隔離、預設策略、預設載入與主控 CLI
│   ├── sidecar/                 # HTTP/SSE 服務、唯讀快照、Diff 介面與零建置前端看板
│   └── vendor/                  # 內建精簡純 ESM 執行時期（zod / yaml），支援零 npm install 開箱即用
├── tests/                       # Node 原生測試套件（79 項單元與整合測試）
└── docs/                        # 里程碑規格與實作紀錄（M1–M3）
```

---

## 開發與驗證

```bash
# TypeScript 靜態型別檢查
npm run typecheck

# 執行全量離線測試套件（79 項，涵蓋真實 Git、SQLite WAL、MCP、零依賴安裝與 HTTP/SSE）
npm test

# 嚴格驗證 Antigravity 外掛結構
agy plugin validate . --strict --json

# 選用：執行三方真實 CLI 線上端到端冒煙測試（會實際呼叫 agy / claude / codex）
npm run smoke
```

## 安全與邊界保障

- **僅監聽本機迴路**：Sidecar 僅綁定 `127.0.0.1`，嚴格驗證 `Host`/`Origin`、全部寫入操作 `POST` 路由強制校驗 `X-Sidecar-Token`、限制請求主體大小，前端採用嚴格 CSP 且零 `innerHTML` 注入點。
- **憑證零外洩**：本機設定偵測僅依白名單讀取模型與思考強度相關鍵值，絕不讀取或暴露 API Key、Auth Token 或自訂代理位址。
- **檔案系統與 SQLite 安全**：防符號連結安全讀取（`O_NOFOLLOW`、`nlink === 1`），Worktree 路徑嚴格限制於 `.x-swarm/wt/` 內部，無活躍 WAL 時以唯讀 `immutable=1` 開啟以避免污染磁碟。
- **非破壞性清理**：`swarm_finish` 拒絕清理髒目錄或未合入分支，僅在驗證 `merge` 或補丁等價 `cherry-pick` 後才會移除 Worktree 與分支。
