<p align="center">
  <img src="assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Cross-vendor multi-agent swarm orchestration plugin for Antigravity</strong><br/>
  Blind design · Adversarial red-team audit · Isolated Git worktrees · Native Sidecar board · Zero-token idle waiting
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <a href="docs/i18n/README.zh-TW.md">繁體中文</a> | <strong>English</strong> | <a href="docs/i18n/README.ja.md">日本語</a> | <a href="docs/i18n/README.tr.md">Türkçe</a> | <a href="docs/i18n/README.vi.md">Tiếng Việt</a> | <a href="docs/i18n/README.ko.md">한국어</a> | <a href="docs/i18n/README.pt-BR.md">Português (BR)</a> | <a href="docs/i18n/README.ru.md">Русский</a> | <a href="docs/i18n/README.es.md">Español</a> | <a href="docs/i18n/README.de.md">Deutsch</a> | <a href="docs/i18n/README.fr.md">Français</a> | <a href="docs/i18n/README.id.md">Bahasa Indonesia</a> | <a href="docs/i18n/README.th.md">ไทย</a> | <a href="docs/i18n/README.it.md">Italiano</a> | <a href="docs/i18n/README.pl.md">Polski</a> | <a href="docs/i18n/README.ar.md">العربية</a> | <a href="docs/i18n/README.uk.md">Українська</a> | <a href="docs/i18n/README.he.md">עברית</a> | <a href="docs/i18n/README.ms.md">Bahasa Melayu</a>
</p>

---

## Overview

**X-Swarm** (`v0.10.0`) is an [Antigravity](https://antigravity.google) plugin + native Sidecar UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) that orchestrates cross-vendor coding agents (**Antigravity CLI `agy`**, **Claude Code `claude`**, and **Codex CLI `codex`**) over a shared SQLite WAL append-only message board and unified stdio MCP server.

Every role—**Coordinator**, **Workers**, and **Verifiers**—can be freely assigned or hot-swapped across vendors, backed by local CLI capability auto-discovery, strict first-principles audit gates, isolated Git worktrees, and `@mention` session-resuming wakeups.

## Key Features

- **Cross-Vendor Hot-Swappable Roster (`agy` / `claude` / `codex`)**
  - Dynamically spawn named workers and verifiers on demand (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) with a cross-vendor worker rotation pool, or load declarative YAML rosters (`.x-swarm/roster.yaml`, `roster.yaml`, or `presets/full-roster.yaml`).
  - Switch any idle member's vendor, model, or reasoning effort live via MCP or the Sidecar UI (same-vendor switches keep `session_id`; cross-vendor switches cleanly reset session state and incompatible effort settings). Member reasoning effort is strictly locked to the user's configured profile/member setting across all drivers (`codex`, `claude`, `agy`, and any other agent): `profile_id` assignments lock driver/model/effort, and dispatch tools (`swarm_dispatch`, `swarm_blind_round`, `swarm_resume_feedback`) forbid transient per-dispatch `effort` overrides or silent downgrades.
  - Run any vendor (`agy`, `claude`, or `codex`) as the **Coordinator** via the standalone CLI runner (`npm run coordinate` from the source repo, or `node <plugin_dir>/src/orchestrator/coordinator.ts` after `agy plugin install`) or directly from the Sidecar `Members` pane.
- **Local CLI Auto-Discovery & Per-Model Reasoning Effort Matching**
  - Automatically probes local configurations without hardcoding stale models or exposing credentials:
    - **`agy`**: reads `~/.gemini/antigravity-cli/settings.json` + `agy models` (cached with single-flight background refresh), grouping embedded-effort variants by family (e.g., `gemini-4-neon-*`) and disabling effort controls for non-tiered models (e.g., Orchestrator variants).
    - **`claude`**: whitelist-only extraction from `~/.claude/settings.json` (`model`, alias mappings `ANTHROPIC_DEFAULT_*_MODEL`, and per-model `effortLevel`), strictly scoped to Claude's supported efforts (`low`–`max`, never `none`). Never reads or exposes tokens or base URLs.
    - **`codex`**: reads `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, matching exact per-model `supported_reasoning_levels` (including `ultra` and `persistent` where supported).
  - Built-in defaults leave model and effort unset (`null`) so every driver seamlessly inherits your local CLI configuration unless explicitly overridden.
- **Blind Design, Dual-Mode Verifiers & Configurable Circuit Breaker**
  - **SQL-enforced blind isolation** (`DESIGN_BLIND`): workers submit drafts via `blind_submit` (`blind_locked = 1`), invisible to peers until all expected members submit and the coordinator triggers an atomic `blind_reveal`.
  - **Dual-mode Verifiers with clear boundaries**:
    - **`readonly` (V1 static red-team)**: targets production code/plan defects, contract/API violations, security/concurrency/data-loss bugs with concrete file/line/repro evidence—no file writes, no shell commands.
    - **`verify` (V2 regression verifier)**: targets a specific worker's worktree (`target_member_id`) to run real test/build/typecheck commands, blocks business file edits across all three CLIs, and verifies zero workspace pollution (`workspace_modified: false`) via before/after snapshots. When production code has zero confirmed defects and all tests pass, pure test-hardening or coverage/mutation suggestions must be labeled `Suggestion`/`Minor` and routed to `DEFER` without blocking `APPROVE`.
  - **Four-State Verdicts, Same-Round Batching & Circuit Breaker**: Coordinator issues `ACCEPT_FIX` (verified `Critical`/`Blocking`), `REJECT_OVERENGINEERING`, `DEFER` (valid `Suggestion`/`Minor`, zero breaker cost), and `APPROVE`. V1 + V2 findings on the same diff share one `round` (counted as 1 round). Reaching a stage's `ACCEPT_FIX` distinct-round limit (default `3`, optionally configurable at `swarm_init` via `pre_audit_max_rounds` / `final_audit_max_rounds` in `1..10`, while never bypassing real-defect halts) automatically sets `HALTED` and blocks further dispatches.
  - **Stop-Hook Enforcement**: `hooks/stop-audit-check.mjs` prevents premature completion when `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, clean worktree integration, or `swarm_finish` is missing.
- **Isolated Parallel Git Worktrees & Version-Agnostic Cross-Vendor Sandboxes**
  - Each `write` worker operates in its own `.x-swarm/wt/<swarm_id>/<member_id>` checkout on branch `x-swarm/<swarm_id>/<member_id>`, preventing file collisions during parallel execution. Both Codex (via runtime capability probing and fail-closed auto-fallback) and OS-sandboxed Claude Code automatically grant minimal linked-worktree Git metadata write paths (`.git/worktrees/<wt>`, `.git/objects`, and scoped branch ref/reflog only—never the main worktree, `.git/hooks`, `.git/config`, or `refs/heads/main`) plus loopback testing so workers can run `git add`, `git commit`, and localhost tests directly inside isolated worktrees.
  - `swarm_finish` verifies both audit approvals, clean worktree state, and `git merge` / equivalent `git cherry-pick` integration before removing worktrees and marking `COMPLETED`.
- **Zero-Token Idle Waiting, Multi-Member `swarm_wait` & `@mention` Session Resumption**
  - Child agent processes exit immediately after each turn (0 idle tokens, no long-running daemon loops).
  - Long dispatches support `async: true` or segmented `wait_ms <= 120000` ms, with single-call multi-member `swarm_wait(member_ids=[...], mode="any"|"all", timeout_ms<=120000)` (plus backward-compatible single `member_id`) to eliminate host serialization and head-of-line blocking during parallel runs.
  - Resumes exact prior conversations via `agy --conversation`, `claude --resume`, and `codex exec resume`.
  - Public board messages parse `@member_id` mentions (ignoring emails and self-mentions) and can automatically wake and resume mentioned members via the Sidecar composer, `swarm_dispatch(wake_mentions=true)`, or `swarm_wake_mentions`, bounded by hop limits and `PRE_AUDIT` read-only guards.
- **Live Activity Streaming & Native Sidecar Board**
  - Real-time streaming parser (`src/drivers/activity.ts`) extracts live tool actions (`Reading`, `Editing`, `Running`, `Searching`) and reasoning snippets from `agy`, `claude`, and `codex` streams.
  - Zero-bundler, native-styled Sidecar UI with 6 tabs: **Overview** (pixel swarm visual, stage tracker, audit breaker), **Board** (search, filters, blind-draft comparison, verdicts, `@mention` composer), **Members** (live roster editing, local catalog sync, coordinator run), **Graph** (topology + step-by-step timeline replay), **Diff** (live per-worktree commits & syntax-colored diffs), and **Raw** (segmented read-only SQLite snapshot).

---

## Architecture

<p align="center">
  <img src="assets/architecture.jpg" alt="X-Swarm Architecture Overview" width="100%" />
</p>

## Sidecar Board Preview

Natively embedded in Antigravity's auxiliary side pane (`AUX_PANE`) with live SSE updates, pixel-bee swarm status, and 6 interactive views (click any image for full 2x resolution):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/overview.png" alt="Overview tab" width="100%" /><br/>
      <strong>Overview · Stages &amp; Live Activity</strong><br/>
      <sub>Phase stepper, streaming tool telemetry, work threads &amp; audit gates</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/board.png" alt="Board tab" width="100%" /><br/>
      <strong>Board · Blind Drafts &amp; Verdicts</strong><br/>
      <sub>Atomic blind reveal comparison, <code>@mention</code> routing &amp; red-team rulings</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/members.png" alt="Members tab" width="100%" /><br/>
      <strong>Members · Multi-Vendor Roster</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> modes, isolated worktrees &amp; live sessions</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/defaults.png" alt="Local Catalog &amp; Role Defaults" width="100%" /><br/>
      <strong>Catalog · Local Auto-Discovery</strong><br/>
      <sub>Auto-probes <code>agy</code> / <code>claude</code> / <code>codex</code> configs with per-model effort matching</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/graph.png" alt="Graph Hive &amp; Replay" width="100%" /><br/>
      <strong>Graph · Hive Topology &amp; Replay</strong><br/>
      <sub>Hive / Mentions views, verdict links &amp; step-by-step timeline scrubber</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/diff.png" alt="Diff Worktree Tracker" width="100%" /><br/>
      <strong>Diff · Live Worktree Tracker</strong><br/>
      <sub>Per-branch commit history, +/- stats &amp; syntax-colored unified diffs</sub>
    </td>
  </tr>
</table>

---

## Workflow Stages & Gates

| Stage | Purpose | Gate / Guarantee |
|---|---|---|
| **1. `DESIGN_BLIND`** | Parallel independent proposals from cross-vendor workers | Drafts stay `blind_locked = 1` in SQLite until every expected member submits; runs strictly with each member's locked reasoning effort and supports multi-member `swarm_wait(member_ids=[...])`; atomic `blind_reveal` unlocks all drafts at once. |
| **2. `PRE_AUDIT`** | Adversarial plan review before any business code is written | V1 red-team reports severity-tagged findings; coordinator records individual `cast_verdict` decisions (batched per round, non-blocking `Suggestion`/`Minor` ruled `DEFER` with zero breaker cost). Write dispatches stay blocked until coordinator issues `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Parallel coding in isolated Git worktrees | One worktree per write worker (`.x-swarm/wt/<swarm_id>/<member_id>`, with version-agnostic Codex sandbox auto-fallback & Claude Code OS sandbox support for linked-worktree Git commits and loopback tests); collect parallel runs via `swarm_wait(member_ids=[...], mode="any")`. User feedback is relayed verbatim via `swarm_resume_feedback`. |
| **4. `FINAL_AUDIT`** | Static red-team (`V1`) + worktree test regression (`V2`) | V1 falsifies production/contract/security defects; V2 runs real tests in `verify` mode (`target_member_id`) with zero-pollution verification (zero-prod-defect test-hardening suggestions are `Suggestion`/`Minor` -> `DEFER`, non-blocking). V1 + V2 on the same diff share one `round`; requires coordinator `FINAL_AUDIT APPROVE` strictly after `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick to target branch, run regression, clean up | `swarm_finish` verifies branch integration and clean checkouts before deleting worktrees/branches. Any stage reaching its distinct `ACCEPT_FIX` round limit (default `3`, configurable via `pre_audit_max_rounds`/`final_audit_max_rounds`) halts (`HALTED`) for human intervention. |

---

## Prerequisites

- **Node.js 24+** (tested on Node `v25.9.0`; uses built-in TypeScript stripping and `node:sqlite`)
- **Git** (with `git worktree` support)
- **Antigravity** (Desktop App and/or `agy` CLI)
- Local CLIs installed and authenticated for the vendors you want to orchestrate:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Installation & Uninstallation

### One-Line Install (Recommended, Zero Runtime Dependencies)

No manual clone or `npm install` needed—install directly via the official Antigravity plugin command:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Verify installation:

```bash
agy plugin list
```

> X-Swarm bundles minimal, zero-transitive-dependency pure ESM runtime helpers (`src/vendor/`, see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)), so `/xswarm`, the Coordinator MCP server, the Stop hook, and the native Sidecar board work immediately out of the box.

### Update Plugin

```bash
# Re-run install to replace the existing installation automatically
agy plugin install https://github.com/Apparux/x-swarm

# Or pull incrementally (faster)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Local Source Install (For Development)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Install dev dependencies only when running `npm run typecheck` or `npm test`:

```bash
npm install
```

Other local mount options:

```bash
# Workspace-scoped installation
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Symlink mode (note: some agy versions may skip cross-root symlinks; prefer default sync mode)
node scripts/install-plugin.mjs --mode symlink
```

### Complete Uninstallation

#### 1. Uninstall the Plugin

```bash
# If installed via `agy plugin install`:
agy plugin uninstall x-swarm

# If mounted from local source via `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Add `--scope workspace --target /path/to/your-repo` for workspace mounts)
```

> You can also disable or uninstall **X-Swarm** directly from the **Plugins / Customizations** panel in the Antigravity desktop app.

#### 2. (Optional) Remove Persistent Local Defaults & Model Cache

```bash
# Remove saved global role defaults (defaults.json) and agy model discovery cache
rm -rf ~/.gemini/config/x-swarm

# Remove legacy duplicate shortcut skill if left over from older versions
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Optional) Clean Up Project-Level Swarm State, Worktrees & Branches

> ⚠️ **Warning**: Ensure all desired worker branch changes are merged before cleaning up.

```bash
cd /path/to/your-git-repo

# Remove any leftover x-swarm worktrees
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Delete leftover x-swarm/* branches (works on both macOS and Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Remove local board database, plan, and runtime directory
rm -rf .x-swarm
```

#### 4. Verify Clean Removal

```bash
agy plugin list --json   # Confirm x-swarm is no longer listed
```

---

## Usage

### 1. Start a Swarm inside Antigravity

In any Git repository chat inside Antigravity, explicitly invoke:

```text
/xswarm <describe your task and acceptance criteria>
```

> **Quota Protection**: X-Swarm never self-initializes or spawns external CLIs during normal chats. Tools only activate when you explicitly run `/xswarm` (or `/x-swarm:xswarm`) or when the repository already has an `ACTIVE` swarm in `.x-swarm/board.db`.

### 2. Configure Defaults or Custom Rosters

- **Dynamic Roster (Default)**: Open the **X-Swarm** Sidecar → **Members** tab to inspect locally discovered models and configure the default Coordinator, Worker cross-vendor rotation pool, and Verifier strategy. Settings persist to `~/.gemini/config/x-swarm/defaults.json`.
- **Declarative `roster.yaml`**: Place a `.x-swarm/roster.yaml` (or `roster.yaml`) in your repository root, or pass `preset_path` (e.g., `presets/full-roster.yaml`) to `swarm_init`.

Example ([`presets/full-roster.yaml`](presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = inherit local CLI default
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

### 3. Run Any Vendor as Coordinator via CLI

Launch a standalone Coordinator turn using `claude`, `codex`, or `agy`:

```bash
# When installed via `agy plugin install` (default global plugin directory):
node ~/.gemini/config/plugins/x-swarm/src/orchestrator/coordinator.ts \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml

# (For custom or workspace installs, use `node <plugin_dir>/src/orchestrator/coordinator.ts`)

# Or from a cloned source repository:
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Common flags: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Wake & Resume Agents with `@mention`

- **From Sidecar Board**: Click **Post (发帖)** on the **Board** tab, click `@member` chips or type `@worker_a ...`, keep **Auto-wake** checked, and send. Mentioned idle agents wake immediately with their saved `session_id` and exit when finished.
- **Between Agents**: Pass `wake_mentions: true` in `swarm_dispatch`, or manually trigger `swarm_wake_mentions(event_id)` from the coordinator.

### 5. Standalone Sidecar Preview

You can also run the Sidecar web UI outside Antigravity for debugging:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Project Structure

```text
x-swarm/
├── plugin.json                  # Antigravity plugin manifest (v0.10.0)
├── mcp_config.json              # Coordinator MCP server definition
├── hooks.json                   # Stop-hook registration
├── assets/
│   ├── logo.svg                 # Plugin icon
│   ├── architecture.jpg         # Architecture overview diagram
│   └── screenshots/             # Sidecar UI panel screenshots
├── skills/xswarm/SKILL.md       # /xswarm coordinator workflow instructions
├── rules/gatekeeper.md          # First-principles audit & gatekeeper rules
├── hooks/
│   ├── stop-audit-check.mjs     # Stop-hook audit & worktree completion gate (auto-wake aware)
│   └── pre-tool-guard.mjs       # PreToolUse coordinator edit & worktree owned_paths guard
├── presets/                     # Built-in YAML presets (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE manifest
├── scripts/
│   ├── install-plugin.mjs       # Safe sync/symlink global & workspace installer
│   ├── verify-mcp.mjs           # Standalone stdio MCP handshake & annotation check
│   ├── smoke-sidecar-ui.mjs     # Sidecar HTTP/SSE/CSP/security-guard smoke check
│   └── smoke-test.ts            # Live end-to-end 3-vendor CLI smoke test
├── .github/workflows/ci.yml     # Read-only CI (typecheck / test / verify:mcp / smoke:ui)
├── src/
│   ├── db/                      # SQLite WAL schema & board transactions
│   ├── drivers/                 # agy, claude, codex drivers, catalog discovery & live activity parser
│   ├── mcp/                     # Zero-dep unified member + coordinator stdio MCP server & schemas
│   ├── orchestrator/            # Runner, worktree isolation, role defaults, preset loader, coordinator CLI
│   ├── sidecar/                 # HTTP/SSE server, read-only snapshots, diff API & zero-build web UI
│   └── vendor/                  # Minimal bundled pure ESM runtime (zod / yaml) for zero-install usage
├── tests/                       # Node native automated test suite (unit & integration tests)
└── docs/                        # Milestone specs & implementation notes (M1–M3)
```

---

## Development & Verification

```bash
# Type-check with TypeScript
npm run typecheck

# Run full offline automated test suite (real Git, SQLite WAL, MCP, sandbox permissions, zero-dep install & HTTP/SSE)
npm test

# Validate Antigravity plugin manifest strictly
agy plugin validate . --strict --json

# Standalone stdio MCP handshake & Sidecar security/routes smoke checks
npm run verify:mcp
npm run smoke:ui

# Optional: run live cross-vendor smoke test (invokes real agy / claude / codex CLIs)
npm run smoke
```

## Security & Safety Boundaries

- **Explicit Trust Boundaries**:
  - **OS-level enforcement**: Codex v2 Seatbelt/Landlock + `network_proxy` and Claude Code OS sandboxing enforce real filesystem/network isolation (falling back fail-closed to `legacy` when `network_proxy` cannot be positively verified).
  - **Host-assisted workflow guardrails**: the `PreToolUse` coordinator/write-scope guard ([hooks/pre-tool-guard.mjs](hooks/pre-tool-guard.mjs)) and `Stop` audit gate enforce workflow discipline at the host layer (`force_ask` defers final approval to the user).
  - **Out of scope**: this plugin does not defend against same-account local processes that already hold arbitrary shell or disk-write privileges tampering with plugin files or SQLite state.
- **Diagnostics, Merge Safety, Wake & Observability**:
  - `swarm_doctor` / header **体检** checks Node/Git, manifests, CLI/Codex sandbox mode, SQLite `quick_check`, worktree residue, and wake readiness with allowlisted safe fixes only; `worktree_preflight` uses non-destructive `git merge-tree --write-tree` with confirmation-token-bound Squash/Merge and receipt-based safe GC.
  - Optional `agentapi` Lead auto-wake (`swarm_bind_lead` / `lead_conversation_id`) batches settled member notifications when the Sidecar wake consumer is healthy; otherwise `swarm_wait` remains the automatic fallback.
  - Tracks Token / prompt cache hit rate / estimated cost (with optional budget alerts), redacted structured member transcripts (strictly redacted while blind-locked) with a double-`Esc` maximized reader, optional `plan.json` `task_meta` (`blocked_by`, `owned_paths`, `artifact_paths`) and `board_post` `artifact_paths`, muted-alert persistence, and Swarm archiving/cleanup.

- **Loopback-only Sidecar**: binds strictly to `127.0.0.1`, validates loopback `Host`/`Origin` headers, enforces `X-Sidecar-Token` on all mutating `POST` routes, caps request payloads, and ships a strict CSP with zero `innerHTML` sinks.
- **No Credential Leakage**: local catalog discovery only reads whitelisted model/effort fields and never extracts or exposes API keys, auth tokens, or custom base URLs.
- **Safe Filesystem Access**: symlink-resistant file reads (`O_NOFOLLOW`, `nlink === 1`), strict worktree path containment inside `.x-swarm/wt/`, and read-only `immutable=1` SQLite inspection when no live WAL exists.
- **Non-destructive Cleanup**: `swarm_finish` refuses to remove dirty or unmerged worktrees; worktree deletion only proceeds after verifying merge or patch-equivalent cherry-pick integration.
- **Version-Agnostic Codex Sandbox Probing & Fail-Closed Auto-Fallback**:
  - **Zero-semver runtime capability detection** (`XSWARM_CODEX_SANDBOX_COMPAT=auto|v2|legacy`, default `auto`): dynamically probes the installed `codex` binary via the `codex features` config loader (cached per binary) and enables v2 permissions only when loopback-only `network_proxy` is positively verified active. If active `network_proxy` cannot be positively confirmed, `x-swarm` **fails closed** to `legacy` so it never accidentally opens unrestricted outbound internet.
  - **Scoped v2 boundaries**: `write` mode grants only the worker's worktree plus minimal linked-worktree Git metadata write paths (`.git/worktrees/<wt>`, `.git/objects`, and scoped branch ref/reflog—keeping the main worktree, `.git/hooks`, `.git/config`, and `refs/heads/main` blocked) alongside loopback-only binding (`127.0.0.1` / `localhost`, `mode="limited"`, `allow_local_binding=true`) while blocking outbound internet; `verify` mode stays OS read-only with loopback-only binding, outbound internet blocked, and post-run zero-pollution snapshot checks; `readonly` mode enforces strict OS read-only with network disabled.
  - **Runtime reactive fallback & routing tip**: in `auto` mode, if an older or future Codex CLI rejects v2 flags/config at startup before producing output, `x-swarm` automatically retries once in `legacy` mode (preserving linked-worktree Git commits in `write` mode via `sandbox_workspace_write.writable_roots`) and caches the fallback. Whenever Codex falls back to `legacy` (older or changed CLI without active `network_proxy`), route loopback-dependent V2 `verify` tasks to `claude` or `agy` profiles instead.
- **Claude Code OS Sandbox & AGY CLI Compatibility**:
  - **Claude Code**: `write` and `verify` modes pass additive `--settings` JSON (`sandbox.network.allowLocalBinding: true`, plus minimal linked-worktree `.git` paths in `sandbox.filesystem.allowWrite` for `write`) without forcing `sandbox.enabled`, so users who enable Claude Code's OS sandbox in `~/.claude/settings.json` also get seamless worktree Git commits and localhost testing. If an older or newer Claude CLI rejects `--settings`, `x-swarm` automatically retries once without `--settings` and caches the fallback.
  - **Antigravity CLI (`agy`)**: `readonly` mode explicitly denies `write_file(*)`, `edit_file(*)`, and `command(*)` (matching `verify`'s explicit file-mutation deny list), and gracefully retries without `--effort` if an older `agy` CLI lacks that flag.
