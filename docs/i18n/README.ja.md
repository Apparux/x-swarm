<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Antigravity 向けクロスベンダー・マルチエージェント・スウォームオーケストレーションプラグイン</strong><br/>
  ブラインド設計 · アドバーサリアルレッドチーム監査 · 独立 Git Worktree 分離 · ネイティブ Sidecar ボード · ゼロトークン待機
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <strong>日本語</strong> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## 概要

**X-Swarm**（`v0.10.0`）は、[Antigravity](https://antigravity.google) 向けのカスタムプラグインおよびネイティブ Sidecar UI（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）です。**共有 SQLite WAL アペンドオンリーメッセージボード**と**統合 stdio MCP サーバー**を介して、**Antigravity CLI（`agy`）**、**Claude Code（`claude`）**、**Codex CLI（`codex`）** の 3 社のエージェントを一貫した開発コラボレーションワークフローへと統合します。

**Coordinator（統括）**、**Worker（並列実装）**、**Verifier（対抗検証）** の全ロールをベンダー横断で自由に割り当て・ホットスワップでき、ローカル CLI のモデル・推論強度（reasoning effort）の自動検出、SQL レベルのブラインド隔離、独立した `git worktree` 分離、`@mention` によるセッション再開ウェイクアップ、および 2 段階監査の Stop フックゲートを備えています。

## 主な機能

- **全ロールのクロスベンダー自由割り当て & ホットスワップ（`agy` / `claude` / `codex`）**
  - **動的オンデマンド編成**（`swarm_init(dynamic=true)` + `add_member` / `remove_member`）および Worker のクロスベンダーローテーションプールに対応しつつ、宣言的な YAML ロスター設定（`.x-swarm/roster.yaml`、`roster.yaml`、または組み込みの `presets/full-roster.yaml`）とも互換性があります。
  - 待機中（idle）の任意メンバーについて、MCP または Sidecar UI からベンダー・モデル・推論強度をリアルタイムに切り替えられます（同一ベンダー内の切り替えでは `session_id` を維持し、異なるベンダーへの切り替えでは古いセッションと非互換な推論強度を自動的にリセットします）。
  - **Coordinator** 自身も任意のベンダー（`agy`、`claude`、`codex`）で実行可能です。スタンドアロン CLI ランナー（`npm run coordinate`）または Sidecar の `Members` タブから直接起動できます。
- **ローカル CLI 設定の自動検出 & モデル単位の推論強度マッチング**
  - 古いモデル名をハードコードしたり認証情報を露出したりすることなく、ローカル環境を自動検出します：
    - **`agy`**：`~/.gemini/antigravity-cli/settings.json` と `agy models` を読み取り（ディスクキャッシュ＋ single-flight バックグラウンド非同期更新により初期表示をブロックしません）、埋め込み強度バリアントをモデルファミリー別にグループ化し（例：`gemini-4-neon-*` で強度を変更すると対応するモデル ID も自動連動）、強度段階を持たないモデル（Orchestrator 系など）では強度選択を自動で無効化します。
    - **`claude`**：`~/.claude/settings.json` からホワイトリスト方式で `model`、`ANTHROPIC_DEFAULT_*_MODEL` エイリアスマッピング、モデル別の `effortLevel` のみを抽出し、推論強度は `low`–`max` に厳密制限します（未対応の `none` を除外）。トークンやベース URL は一切読み取り・出力しません。
    - **`codex`**：`$CODEX_HOME/config.toml` と `$CODEX_HOME/models_cache.json` を読み取り、**各モデル**固有の `supported_reasoning_levels`（対応モデルの `ultra`、`persistent` などを含む）に正確に一致させます。
  - 組み込みのデフォルトポリシーではモデル・強度ともに未指定（`null`）となっており、明示的に上書きしない限りローカル各 CLI の最新設定をそのまま継承します。
- **ブラインド設計・デュアルモード検証器・3 ラウンドサーキットブレーカー**
  - **SQL レベルのブラインド隔離（`DESIGN_BLIND`）**：Worker は `blind_submit` で設計案を提出し（`blind_locked = 1`）、全員分が揃うまで他メンバーからは不可視となります。全員提出後に Coordinator が `blind_reveal` を実行してアトミックに一斉公開します。
  - **デュアルモード Verifier（対抗検証器）**：
    - **`readonly`（V1 静的反証）**：第一原理および Diff に基づくアーキテクチャレビュー。ファイル書き込み・シェルコマンド実行を全面禁止します。
    - **`verify`（V2 テスト回帰検証）**：`target_member_id` を指定して特定 Worker の Worktree を直接対象に単体／結合回帰テストを実行します。3 社すべての CLI レイヤーで業務コードの編集を禁止し、実行前後に `HEAD` と `git status` のスナップショットを取得してワークスペースの意図しない汚染を自動検知します。
  - **4 状態裁定 & 3 ラウンド自動遮断**：Coordinator は項目ごとに `ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER` / `APPROVE` を発行します。同一ステージで異なるラウンドの `ACCEPT_FIX` が累計 3 回に達すると自動的に `HALTED` 状態となり、以降のディスパッチをすべてブロックします。
  - **Stop Hook 強制ゲート**：[hooks/stop-audit-check.mjs](../../hooks/stop-audit-check.mjs) により、`PRE_AUDIT APPROVE`、`FINAL_AUDIT APPROVE`、Worktree のクリーンな統合、または `swarm_finish` を欠いたままの早期終了を阻止します。
- **独立 Git Worktree による並列分離と安全な統合**
  - 各 `write` 担当 Worker は専用の `.x-swarm/wt/<swarm_id>/<member_id>` 作業ツリーと `x-swarm/<swarm_id>/<member_id>` ブランチ上で作業し、並列コーディング時のファイル競合を排除します。
  - `swarm_finish` は両段階の監査承認、クリーンな Worktree 状態、およびターゲットブランチへの `git merge` またはパッチ等価な `git cherry-pick` の完了を検証したうえで Worktree を削除し、`COMPLETED` として確定します。
- **ゼロトークン待機 & `@mention` セッション再開**
  - サブエージェントのプロセスは各ターン完了後に即座に終了します（アイドル時のトークン消費ゼロ、常駐ポーリングデーモン不要）。再開時は保存済みの `session_id`（`agy --conversation` / `claude --resume` / `codex exec resume`）で元のコンテキストを正確に引き継ぎます。
  - パブリックボードのメッセージから `@member_id` を自動抽出し（メールアドレスや送信者自身への言及は除外）、Sidecar からの投稿時の自動ウェイク、`swarm_dispatch(wake_mentions=true)`、または `swarm_wake_mentions` によってメンションされたメンバーを起動・再開できます（最大ホップ数制限と `PRE_AUDIT` 読み取り専用ガードで保護されます）。
- **リアルタイムアクティビティ配信 & ネイティブ Sidecar ボード**
  - ストリーミングパーサー（`src/drivers/activity.ts`）が `agy` / `claude` / `codex` の出力からツール実行（ファイル読み書き、コマンド実行、検索）と思考要約をリアルタイムに抽出します。
  - フロントエンドビルド不要のネイティブスタイル Sidecar UI に 6 つのタブを搭載：**Overview**（ピクセルスウォーム表示、ステージ進捗、監査サーキットブレーカー）、**Board**（検索・フィルタ、ブラインド案比較、裁定ストリーム、`@mention` 投稿ウェイク）、**Members**（メンバー追加・削除、クロスベンダー切り替え、ローカル設定同期、Coordinator 実行）、**Graph**（協働トポロジー＋ステップ単位のタイムライン再生）、**Diff**（Worktree ごとのコミット履歴とシンタックスハイライト付き Diff）、**Raw**（セグメント別読み取り専用 SQLite スナップショット）。

---

## アーキテクチャ概要

<p align="center">
  <img src="../../assets/architecture.jpg" alt="X-Swarm アーキテクチャ概要" width="100%" />
</p>

## Sidecar ボードプレビュー

Antigravity の右サイドペイン（`AUX_PANE`）にネイティブ統合され、リアルタイム SSE 更新、ピクセル蜂群ステータス、6 つのインタラクティブビューを提供します（画像をクリックすると 2x 高解像度で表示できます）：

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Overview タブ" width="100%" /><br/>
      <strong>Overview · ステージ進捗とリアルタイム活動</strong><br/>
      <sub>フェーズステッパー、ストリーミングツールテレメトリ、ワークスレッド &amp; 監査ゲート監視</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Board タブ" width="100%" /><br/>
      <strong>Board · ブラインド設計案と裁定ストリーム</strong><br/>
      <sub>2 案のアトミック一斉公開比較、<code>@mention</code> ルーティング &amp; レッドチーム裁定</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Members タブ" width="100%" /><br/>
      <strong>Members · マルチベンダー編成</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> モード、独立 Worktree &amp; ライブセッション追跡</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="ローカルカタログとロールデフォルト" width="100%" /><br/>
      <strong>Catalog · ローカルモデル自動検出</strong><br/>
      <sub>ローカルの <code>agy</code> / <code>claude</code> / <code>codex</code> 設定を自動検出しモデル別に強度を連動</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph ハイブトポロジーと再生" width="100%" /><br/>
      <strong>Graph · ハイブ協働グラフとタイムライン再生</strong><br/>
      <sub>Hive / Mentions ビュー切替、裁定リンク &amp; ステップ再生スライダー</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Diff Worktree 変更トラッカー" width="100%" /><br/>
      <strong>Diff · Worktree コミットと差分表示</strong><br/>
      <sub>ブランチ別コミット履歴、増減行数統計 &amp; シンタックスハイライト付き統合 Diff</sub>
    </td>
  </tr>
</table>

---

## 4 段階ワークフローとゲート

| ステージ | 目的 | 強制ゲートと保証 |
|---|---|---|
| **1. `DESIGN_BLIND`** | クロスベンダー Worker による並列ブラインド設計 | 設計案は SQLite 上で `blind_locked = 1` のまま保持され、全員が提出するまで他者から見えません。全員完了後、`blind_reveal` によりアトミックに一斉公開されます。 |
| **2. `PRE_AUDIT`** | 実装前の対抗的プラン事前監査 | Coordinator が第一原理に基づき個別に `cast_verdict`（`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`）を記録します。`PRE_AUDIT APPROVE` が発行されるまで書き込みタスクのディスパッチは禁止されます。 |
| **3. `EXECUTION`** | 独立 Git Worktree での並列コーディング | 各 `write` メンバーが `.x-swarm/wt/<swarm_id>/<member_id>` を専有します。ユーザーの追加フィードバックは `swarm_resume_feedback` 経由で原文のまま渡され、保存済みの `session_id` で会話が再開されます。 |
| **4. `FINAL_AUDIT`** | 実 Diff レビュー（V1）+ 対象 Worktree 回帰テスト（V2） | Verifier が `get_worktree_diff` を検査し、`verify` モードでは `target_member_id` を指定して対象 Worktree 上で直接テストを実行します。有効な `PRE_AUDIT APPROVE` の後に Coordinator の `FINAL_AUDIT APPROVE` が必要です。 |
| **5. `COMPLETED`** | ターゲットブランチへの統合・回帰実行・クリーンアップ | `swarm_finish` が統合済みブランチとクリーンな状態を検証してから Worktree／ブランチを削除します。いずれかのステージで異なるラウンドの `ACCEPT_FIX` が 3 回に達すると `HALTED` となり、人の判断へ引き渡されます。 |

---

## 前提条件

- **Node.js 24+**（Node `v25.9.0` で動作確認済み。組み込みの TypeScript 実行と `node:sqlite` を使用）
- **Git**（`git worktree` 対応）
- **Antigravity**（デスクトップアプリおよび／または `agy` CLI）
- 連携させたい各ベンダーのローカル CLI をインストール・認証済みであること：
  - `agy`（Antigravity CLI）
  - `claude`（Claude Code CLI）
  - `codex`（OpenAI Codex CLI）

---

## インストールとアンインストール

### ワンラインインストール（推奨・依存関係ゼロで即利用可能）

事前のリポジトリクローンや `npm install` は不要で、Antigravity 公式のプラグインコマンドから直接インストールできます：

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

インストール後に有効化を確認します：

```bash
agy plugin list
```

> X-Swarm は外部推移的依存関係を持たない最小限の純粋 ESM ランタイムヘルパー（`src/vendor/`、詳細は [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md) を参照）を同梱しているため、`/xswarm`、Coordinator MCP サーバー、Stop フック、ネイティブ Sidecar ボードがインストール直後からそのまま動作します。

### プラグインの更新

```bash
# インストールコマンドを再実行すると自動で上書き更新されます
agy plugin install https://github.com/Apparux/x-swarm

# または差分プルで高速更新
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### ローカルソースからのマウント（開発・カスタマイズ向け）

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

`npm run typecheck` や `npm test` など開発用テストや静的型チェックを実行する場合のみ、開発依存関係をインストールしてください：

```bash
npm install
```

その他のローカルマウントオプション：

```bash
# 特定のワークスペースのみにインストール
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# シンボリックリンクモード（一部の agy バージョンではクロスルート symlink がスキップされるため、通常はデフォルトの sync モードを推奨）
node scripts/install-plugin.mjs --mode symlink
```

### 完全アンインストール

#### 1. プラグイン本体のアンインストール

```bash
# `agy plugin install` でインストールした場合：
agy plugin uninstall x-swarm

# `scripts/install-plugin.mjs` でローカルソースからマウントした場合：
node scripts/install-plugin.mjs --uninstall
# （ワークスペース単位でマウントした場合は `--scope workspace --target /path/to/your-repo` を追加）
```

> Antigravity デスクトップアプリの **Plugins / Customizations** パネルから **X-Swarm** を見つけて直接無効化またはアンインストールすることもできます。

#### 2. （任意）ローカルのデフォルト設定とモデルキャッシュの削除

```bash
# 保存済みのグローバルロール設定（defaults.json）と agy モデル検出キャッシュを削除
rm -rf ~/.gemini/config/x-swarm

# 旧バージョンから残っている重複ショートカットスキルを削除（存在する場合）
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. （任意）プロジェクト側の Swarm 状態・Worktree・ブランチのクリーンアップ

> ⚠️ **注意**：クリーンアップする前に、必要な Worker ブランチの変更がすべてターゲットブランチにマージ済みであることを確認してください。

```bash
cd /path/to/your-git-repo

# 残存する x-swarm worktree を削除（存在する場合）
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# 残存する x-swarm/* ブランチを削除（macOS・Linux 両対応）
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# ローカルのボードデータベース・計画・ランタイムディレクトリを削除
rm -rf .x-swarm
```

#### 4. 完全削除の確認

```bash
agy plugin list --json   # x-swarm が一覧に含まれていないことを確認
```

---

## クイックスタート

### 1. Antigravity 内で Swarm を起動する

任意の Git リポジトリのチャット内で明示的にコマンドを入力します：

```text
/xswarm <開発目標と受け入れ基準を記述>
```

> **クォータ保護**：通常の単一エージェント会話では、X-Swarm が自己初期化したり外部 CLI を起動したりすることは決してありません。`/xswarm`（または `/x-swarm:xswarm`）を明示的に呼び出した場合、あるいは対象リポジトリの `.x-swarm/board.db` に既に `ACTIVE` な Swarm が存在する場合のみ有効化されます。

### 2. デフォルトポリシーまたはカスタム `roster.yaml` の設定

- **動的ロスター（デフォルト推奨）**：右側の **X-Swarm** Sidecar → **Members** タブを開き、ローカル環境から自動検出されたモデルと推論強度を確認して、デフォルトの Coordinator、Worker クロスベンダーローテーションプール、Verifier 戦略を設定します（設定は `~/.gemini/config/x-swarm/defaults.json` に永続化されます）。
- **宣言的 `roster.yaml`**：リポジトリルートに `.x-swarm/roster.yaml` または `roster.yaml` を配置する（自動検出）か、`swarm_init` 時に `preset_path`（例：`presets/full-roster.yaml`）を指定します。

プリセット例（[`presets/full-roster.yaml`](../../presets/full-roster.yaml)）：

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null はローカル CLI のデフォルト設定を継承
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

### 3. CLI から任意のベンダーを Coordinator として実行する

`claude`、`codex`、または `agy` を使用してスタンドアロンの Coordinator ターンを起動します：

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "機能 X を実装しテストを整備する" \
  --driver claude \
  --preset presets/full-roster.yaml
```

主なフラグ：`--driver agy|claude|codex`、`--model <id>`、`--effort <level>`、`--dynamic`、`--preset <path>`、`--resume`、`--prompt "<指示内容>"`、`--allow-merge`。

### 4. `@mention` でメンバーをウェイクアップ＆会話再開

- **Sidecar ボードから**：**Board** タブで **投稿（Post）** をクリックし、クイック `@member` チップを選択するか `@worker_a ...` と入力して **自動ウェイク（Auto-wake）** をチェックしたまま送信します。メンションされた待機中メンバーは保存済みの `session_id` で即座に起動・再開し、完了後に終了します。
- **エージェント間連携**：Coordinator が `swarm_dispatch` に `wake_mentions: true` を渡すか、`swarm_wake_mentions(event_id)` を手動で呼び出します。

### 5. Sidecar ボードのスタンドアロン起動

Antigravity を使わずにローカルで Web UI をデバッグ起動することもできます：

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## ディレクトリ構成

```text
x-swarm/
├── plugin.json                  # Antigravity プラグインマニフェスト (v0.10.0)
├── mcp_config.json              # Coordinator MCP サーバー設定
├── hooks.json                   # Stop フック登録マニフェスト
├── assets/
│   ├── logo.svg                 # プラグインアイコン
│   ├── architecture.jpg         # アーキテクチャ概要図
│   └── screenshots/             # Sidecar UI 各パネルのスクリーンショット
├── skills/xswarm/SKILL.md       # /xswarm Coordinator ワークフロー指示書
├── rules/gatekeeper.md          # 第一原理監査およびゲートキーパールール
├── hooks/stop-audit-check.mjs   # Stop フック 2 段階監査・完了ゲートチェッカー
├── presets/                     # 組み込み YAML プリセット (default / default-ultra / full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE マニフェスト
├── scripts/
│   ├── install-plugin.mjs       # 安全な sync/symlink グローバル＆ワークスペースインストーラー
│   └── smoke-test.ts            # 3 社実 CLI オンライン E2E スモークテスト
├── src/
│   ├── db/                      # SQLite WAL スキーマおよびメッセージボードトランザクション
│   ├── drivers/                 # agy/claude/codex ドライバー、ローカル設定検出、ライブ活動パーサー
│   ├── mcp/                     # メンバー／Coordinator 統合 stdio MCP サーバーとツール検証
│   ├── orchestrator/            # ディスパッチオーケストレーター、Worktree 分離、デフォルト戦略、Coordinator CLI
│   ├── sidecar/                 # HTTP/SSE サーバー、読み取り専用スナップショット、Diff API、ビルド不要 Web UI
│   └── vendor/                  # ゼロインストール利用向けの最小同梱純粋 ESM ランタイム（zod / yaml）
├── tests/                       # Node ネイティブテストスイート（79 件のユニット・結合テスト）
└── docs/                        # マイルストーン仕様書と実装記録（M1–M3）
```

---

## 開発と検証

```bash
# TypeScript 静的型チェック
npm run typecheck

# 全オフラインテストスイートを実行（79 件：実 Git、SQLite WAL、MCP、ゼロ依存インストール、HTTP/SSE を網羅）
npm test

# Antigravity プラグイン構成の厳格バリデーション
agy plugin validate . --strict --json

# 任意：3 社実 CLI オンライン E2E スモークテスト（実際に agy / claude / codex を呼び出します）
npm run smoke
```

## セキュリティと境界保護

- **ループバック限定の Sidecar**：`127.0.0.1` のみにバインドし、`Host`/`Origin` ヘッダーの厳格検証、すべての更新系 `POST` ルートでの `X-Sidecar-Token` 必須化、リクエストボディサイズ制限を実施。フロントエンドには厳格な CSP を適用し、`innerHTML` シンクを一切使用していません。
- **認証情報の漏洩ゼロ**：ローカル設定の検出ではモデルおよび推論強度に関するホワイトリスト項目のみを読み取り、API キー・認証トークン・カスタムベース URL を取得・露出することは一切ありません。
- **ファイルシステムと SQLite の安全性**：シンボリックリンク耐性のあるファイル読み取り（`O_NOFOLLOW`、`nlink === 1`）、`.x-swarm/wt/` 配下への厳格な Worktree パス制限、およびアクティブな WAL がない場合の `immutable=1` 読み取り専用アクセスによりディスク汚染を防ぎます。
- **非破壊的なクリーンアップ**：`swarm_finish` は未コミットの変更があるディレクトリや未マージのブランチの削除を拒否し、`merge` またはパッチ等価な `cherry-pick` による統合を確認した後にのみ Worktree とブランチを削除します。
