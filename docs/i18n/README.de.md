<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Herstellerübergreifendes Multi-Agenten-Schwarm-Orchestrierungs-Plugin für Antigravity</strong><br/>
  Blind-Design · Adversarielles Red-Team-Audit · Isolierte Git-Worktrees · Natives Sidecar-Board · Zero-Token-Leerlauf
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <strong>Deutsch</strong> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Überblick

**X-Swarm** (`v0.10.0`) ist ein [Antigravity](https://antigravity.google)-Plugin samt nativer Sidecar-UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), das herstellerübergreifende Coding-Agenten (**Antigravity CLI `agy`**, **Claude Code `claude`** und **Codex CLI `codex`**) über ein gemeinsames, append-only SQLite-WAL-Message-Board und einen einheitlichen stdio-MCP-Server orchestriert.

Jede Rolle – **Coordinator**, **Workers** und **Verifiers** – lässt sich frei zuweisen oder im laufenden Betrieb herstellerübergreifend austauschen, gestützt auf lokale CLI-Capability-Auto-Discovery, strikte First-Principles-Audit-Gates, isolierte Git-Worktrees sowie `@mention`-basiertes Session-Resuming.

## Hauptfunktionen

- **Herstellerübergreifendes, im laufenden Betrieb wechselbares Roster (`agy` / `claude` / `codex`)**
  - Benannte Worker und Verifier dynamisch bei Bedarf starten (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) mit einem herstellerübergreifenden Worker-Rotationspool oder deklarative YAML-Rosters laden (`.x-swarm/roster.yaml`, `roster.yaml` oder `presets/full-roster.yaml`).
  - Anbieter, Modell oder Reasoning-Effort jedes inaktiven Mitglieds live über MCP oder die Sidecar-UI wechseln (Wechsel innerhalb desselben Anbieters behalten `session_id` bei; herstellerübergreifende Wechsel setzen den Session-Status und inkompatible Effort-Einstellungen sauber zurück).
  - Jeden beliebigen Anbieter (`agy`, `claude` oder `codex`) als **Coordinator** über den eigenständigen CLI-Runner (`npm run coordinate`) oder direkt aus dem Sidecar-Tab **Members** ausführen.
- **Lokale CLI-Auto-Discovery & modellspezifisches Reasoning-Effort-Matching**
  - Erkennt lokale Konfigurationen automatisch, ohne veraltete Modelle fest einzucodieren oder Zugangsdaten offenzulegen:
    - **`agy`**: liest `~/.gemini/antigravity-cli/settings.json` + `agy models` (zwischengespeichert mit Single-Flight-Hintergrundaktualisierung), gruppiert Varianten mit eingebettetem Effort nach Familie (z. B. `gemini-4-neon-*`) und deaktiviert Effort-Steuerungen für nicht-gestufte Modelle (z. B. Orchestrator-Varianten).
    - **`claude`**: reine Whitelist-Extraktion aus `~/.claude/settings.json` (`model`, Alias-Mappings `ANTHROPIC_DEFAULT_*_MODEL` und modellspezifisches `effortLevel`), strikt begrenzt auf die von Claude unterstützten Effort-Stufen (`low`–`max`, niemals `none`). Liest oder exponiert niemals Tokens oder Base-URLs.
    - **`codex`**: liest `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json` und gleicht exakte modellspezifische `supported_reasoning_levels` ab (einschließlich `ultra` und `persistent`, sofern unterstützt).
  - Integrierte Standardwerte lassen Modell und Effort ungesetzt (`null`), sodass jeder Treiber nahtlos Ihre lokale CLI-Konfiguration erbt, sofern sie nicht explizit überschrieben wird.
- **Blind-Design & adversarielles Audit-Gatekeeping**
  - **SQL-erzwungene Blind-Isolation** (`DESIGN_BLIND`): Worker reichen Entwürfe über `blind_submit` (`blind_locked = 1`) ein, die für Peers unsichtbar bleiben, bis alle erwarteten Mitglieder eingereicht haben und der Coordinator ein atomares `blind_reveal` auslöst.
  - **Dual-Mode-Verifiers**:
    - **`readonly` (V1)**: statische First-Principles- & Diff-Falsifikation – keine Schreibvorgänge auf Dateien, keine Shell-Befehle.
    - **`verify` (V2)**: Test-/Regressionsausführung gezielt auf dem Worktree eines bestimmten Workers (`target_member_id`) – blockiert Änderungen an Geschäftsdateien über alle drei CLIs hinweg und erstellt vor/nach der Ausführung Snapshots von `HEAD` + `git status`, um Workspace-Verschmutzung zu erkennen.
  - **Vierstufige Verdicts & 3-Runden-Circuit-Breaker**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` und `APPROVE`. Das Erreichen von 3 verschiedenen `ACCEPT_FIX`-Runden in derselben Phase versetzt den Schwarm automatisch in den Zustand `HALTED` und blockiert alle weiteren Dispatches.
  - **Stop-Hook-Durchsetzung**: `hooks/stop-audit-check.mjs` verhindert einen vorzeitigen Abschluss, wenn `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, eine saubere Worktree-Integration oder `swarm_finish` fehlt.
- **Isolierte parallele Git-Worktrees**
  - Jeder `write`-Worker arbeitet in seinem eigenen Checkout unter `.x-swarm/wt/<swarm_id>/<member_id>` auf dem Branch `x-swarm/<swarm_id>/<member_id>`, wodurch Dateikollisionen bei paralleler Ausführung verhindert werden.
  - `swarm_finish` prüft beide Audit-Freigaben, einen sauberen Worktree-Status sowie die Integration via `git merge` / äquivalentem `git cherry-pick`, bevor Worktrees entfernt und der Status `COMPLETED` gesetzt wird.
- **Zero-Token-Leerlauf & `@mention`-Session-Wiederaufnahme**
  - Kind-Agentenprozesse beenden sich nach jedem Turn sofort (0 Leerlauf-Tokens, keine dauerhaft laufenden Daemon-Schleifen).
  - Setzt exakte frühere Konversationen über `agy --conversation`, `claude --resume` und `codex exec resume` fort.
  - Öffentliche Board-Nachrichten parsen `@member_id`-Erwähnungen (unter Ignorierung von E-Mail-Adressen und Selbsterwähnungen) und können erwähnte Mitglieder über den Sidecar-Composer, `swarm_dispatch(wake_mentions=true)` oder `swarm_wake_mentions` automatisch aufwecken und fortsetzen – begrenzt durch Hop-Limits und `PRE_AUDIT`-Read-Only-Schutzmechanismen.
- **Live-Aktivitäts-Streaming & natives Sidecar-Board**
  - Ein Echtzeit-Streaming-Parser (`src/drivers/activity.ts`) extrahiert Live-Tool-Aktionen (`Reading`, `Editing`, `Running`, `Searching`) sowie Reasoning-Ausschnitte aus `agy`-, `claude`- und `codex`-Streams.
  - Bundlerfreie, nativ gestaltete Sidecar-UI mit 6 Tabs: **Overview** (Pixel-Schwarm-Visualisierung, Phasen-Tracker, Audit-Breaker), **Board** (Suche, Filter, Blind-Entwurfs-Vergleich, Verdicts, `@mention`-Composer), **Members** (Live-Roster-Bearbeitung, lokaler Katalog-Sync, Coordinator-Start), **Graph** (Topologie + schrittweise Timeline-Wiedergabe), **Diff** (Live-Commits je Worktree & Diffs mit Syntax-Highlighting) und **Raw** (segmentierter Read-Only-SQLite-Snapshot).

---

## Architektur

<p align="center">
  <img src="../../assets/architecture.jpg" alt="X-Swarm Architekturübersicht" width="100%" />
</p>

## Vorschau des Sidecar-Boards

Nativ in Antigravitys Side-Pane (`AUX_PANE`) eingebettet, mit Live-SSE-Updates, Pixel-Bienen-Schwarmstatus und 6 interaktiven Ansichten (klicken Sie auf ein Bild für volle 2x-Auflösung):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Tab Overview" width="100%" /><br/>
      <strong>Overview · Phasen &amp; Live-Aktivität</strong><br/>
      <sub>Phasen-Stepper, Streaming-Tool-Telemetrie, Work-Threads &amp; Audit-Gates</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Tab Board" width="100%" /><br/>
      <strong>Board · Blind-Entwürfe &amp; Verdicts</strong><br/>
      <sub>Atomarer Blind-Reveal-Vergleich, <code>@mention</code>-Routing &amp; Red-Team-Entscheidungen</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Tab Members" width="100%" /><br/>
      <strong>Members · Multi-Vendor-Roster</strong><br/>
      <sub>Modi <code>write</code> / <code>readonly</code> / <code>verify</code>, isolierte Worktrees &amp; Live-Sessions</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Lokaler Katalog &amp; Rollen-Standardwerte" width="100%" /><br/>
      <strong>Catalog · Lokale Auto-Discovery</strong><br/>
      <sub>Erkennt automatisch <code>agy</code> / <code>claude</code> / <code>codex</code>-Konfigurationen mit modellspezifischem Effort-Matching</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph Hive &amp; Replay" width="100%" /><br/>
      <strong>Graph · Hive-Topologie &amp; Replay</strong><br/>
      <sub>Hive-/Mentions-Ansichten, Verdict-Verknüpfungen &amp; schrittweiser Timeline-Scrubber</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Diff Worktree Tracker" width="100%" /><br/>
      <strong>Diff · Live-Worktree-Tracker</strong><br/>
      <sub>Branch-bezogene Commit-Historie, +/- Statistiken &amp; Unified-Diffs mit Syntax-Highlighting</sub>
    </td>
  </tr>
</table>

---

## Workflow-Phasen & Gates

| Phase | Zweck | Gate / Garantie |
|---|---|---|
| **1. `DESIGN_BLIND`** | Parallele, unabhängige Entwürfe von herstellerübergreifenden Workern | Entwürfe bleiben in SQLite mit `blind_locked = 1` gesperrt, bis jedes erwartete Mitglied eingereicht hat; ein atomares `blind_reveal` schaltet alle Entwürfe gleichzeitig frei. |
| **2. `PRE_AUDIT`** | Adversarielle Planprüfung, bevor Geschäftslogik geschrieben wird | Der Coordinator erfasst einzelne `cast_verdict`-Entscheidungen (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Schreib-Dispatches bleiben blockiert, bis der Coordinator `PRE_AUDIT APPROVE` erteilt. |
| **3. `EXECUTION`** | Parallele Implementierung in isolierten Git-Worktrees | Ein Worktree pro Write-Worker (`.x-swarm/wt/<swarm_id>/<member_id>`). Benutzer-Feedback wird über `swarm_resume_feedback` unter Verwendung der gespeicherten `session_id` wortgetreu weitergeleitet. |
| **4. `FINAL_AUDIT`** | Reale Diff-Prüfung (`V1`) + Test-Regression im Ziel-Worktree (`V2`) | Verifier prüfen `get_worktree_diff` und/oder führen Tests im Modus `verify` (`target_member_id`) aus. Erfordert `FINAL_AUDIT APPROVE` durch den Coordinator strikt nach `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/Cherry-Pick in den Ziel-Branch, Regressionstest, Bereinigung | `swarm_finish` verifiziert die Branch-Integration und saubere Checkouts, bevor Worktrees/Branches gelöscht werden. Jede Phase mit 3 verschiedenen `ACCEPT_FIX`-Runden hält (`HALTED`) für manuelles Eingreifen an. |

---

## Voraussetzungen

- **Node.js 24+** (getestet unter Node `v25.9.0`; nutzt integriertes TypeScript-Stripping und `node:sqlite`)
- **Git** (mit `git worktree`-Unterstützung)
- **Antigravity** (Desktop-App und/oder `agy` CLI)
- Lokale CLIs, installiert und authentifiziert für die Anbieter, die Sie orchestrieren möchten:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Installation & Deinstallation

### Einzeilige Installation (Empfohlen, ohne Laufzeitabhängigkeiten)

Kein manuelles Klonen oder `npm install` erforderlich – installieren Sie direkt über den offiziellen Antigravity-Plugin-Befehl:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Installation überprüfen:

```bash
agy plugin list
```

> X-Swarm bündelt minimale, reine ESM-Laufzeit-Helfer ohne transitive Abhängigkeiten (`src/vendor/`, siehe [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), sodass `/xswarm`, der Coordinator-MCP-Server, der Stop-Hook und das native Sidecar-Board sofort einsatzbereit sind.

### Plugin aktualisieren

```bash
# Installation erneut ausführen, um die vorhandene Installation automatisch zu aktualisieren
agy plugin install https://github.com/Apparux/x-swarm

# Oder inkrementell aktualisieren (schneller)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Lokale Quellinstallation (Für die Entwicklung)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Installieren Sie Entwicklungsabhängigkeiten nur bei Ausführung von `npm run typecheck` oder `npm test`:

```bash
npm install
```

Weitere lokale Einbindungsoptionen:

```bash
# Workspace-bezogene Installation
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Symlink-Modus (Hinweis: Einige agy-Versionen überspringen Root-übergreifende Symlinks; Standard-Sync-Modus bevorzugen)
node scripts/install-plugin.mjs --mode symlink
```

### Vollständige Deinstallation

#### 1. Plugin deinstallieren

```bash
# Bei Installation über `agy plugin install`:
agy plugin uninstall x-swarm

# Bei Einbindung aus lokalen Quellen über `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Für Workspace-Einbindungen `--scope workspace --target /path/to/your-repo` hinzufügen)
```

> Sie können **X-Swarm** auch direkt über das Panel **Plugins / Customizations** in der Antigravity-Desktop-App deaktivieren oder deinstallieren.

#### 2. (Optional) Persistente lokale Defaults & Modell-Cache entfernen

```bash
# Gespeicherte globale Rollen-Defaults (defaults.json) und agy-Modell-Discovery-Cache entfernen
rm -rf ~/.gemini/config/x-swarm

# Veralteten doppelten Shortcut-Skill entfernen, falls aus älteren Versionen vorhanden
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Optional) Projektbezogenen Schwarm-Status, Worktrees & Branches bereinigen

> ⚠️ **Warnung**: Stellen Sie vor der Bereinigung sicher, dass alle gewünschten Änderungen aus Worker-Branches zusammengeführt wurden.

```bash
cd /path/to/your-git-repo

# Verbliebene x-swarm-Worktrees entfernen
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Verbliebene x-swarm/*-Branches löschen (funktioniert unter macOS und Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Lokale Board-Datenbank, Plan und Laufzeitverzeichnis entfernen
rm -rf .x-swarm
```

#### 4. Saubere Entfernung überprüfen

```bash
agy plugin list --json   # Bestätigen, dass x-swarm nicht mehr aufgeführt ist
```

---

## Verwendung

### 1. Einen Schwarm in Antigravity starten

Rufen Sie in einem beliebigen Git-Repository-Chat innerhalb von Antigravity explizit Folgendes auf:

```text
/xswarm <Aufgabe und Akzeptanzkriterien beschreiben>
```

> **Kontingentschutz (Quota Protection)**: X-Swarm initialisiert sich niemals selbst und startet während normaler Chats keine externen CLIs. Tools werden nur aktiviert, wenn Sie explizit `/xswarm` (oder `/x-swarm:xswarm`) ausführen oder wenn das Repository bereits einen `ACTIVE`-Schwarm in `.x-swarm/board.db` besitzt.

### 2. Standardwerte oder benutzerdefinierte Rosters konfigurieren

- **Dynamisches Roster (Standard)**: Öffnen Sie das **X-Swarm**-Sidecar → Tab **Members**, um lokal erkannte Modelle einzusehen und den Standard-Coordinator, den herstellerübergreifenden Worker-Rotationspool sowie die Verifier-Strategie zu konfigurieren. Einstellungen werden in `~/.gemini/config/x-swarm/defaults.json` gespeichert.
- **Deklarative `roster.yaml`**: Legen Sie eine `.x-swarm/roster.yaml` (oder `roster.yaml`) im Wurzelverzeichnis Ihres Repositories ab oder übergeben Sie `preset_path` (z. B. `presets/full-roster.yaml`) an `swarm_init`.

Beispiel ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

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

### 3. Beliebigen Anbieter als Coordinator über die CLI ausführen

Starten Sie einen eigenständigen Coordinator-Turn mit `claude`, `codex` oder `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Häufige Flags: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Agenten mit `@mention` aufwecken & fortsetzen

- **Über das Sidecar-Board**: Klicken Sie im Tab **Board** auf **Post (发帖)**, wählen Sie `@member`-Chips aus oder tippen Sie `@worker_a ...`, lassen Sie **Auto-wake** aktiviert und senden Sie die Nachricht ab. Erwähnte inaktive Agenten wachen sofort mit ihrer gespeicherten `session_id` auf und beenden sich nach Abschluss.
- **Zwischen Agenten**: Übergeben Sie `wake_mentions: true` in `swarm_dispatch` oder lösen Sie `swarm_wake_mentions(event_id)` manuell über den Coordinator aus.

### 5. Eigenständige Sidecar-Vorschau

Sie können die Sidecar-Web-UI zum Debuggen auch außerhalb von Antigravity starten:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Projektstruktur

```text
x-swarm/
├── plugin.json                  # Antigravity-Plugin-Manifest (v0.10.0)
├── mcp_config.json              # Definition des Coordinator-MCP-Servers
├── hooks.json                   # Registrierung des Stop-Hooks
├── assets/
│   ├── logo.svg                 # Plugin-Icon
│   ├── architecture.jpg         # Architekturübersichtsdiagramm
│   └── screenshots/             # Screenshots der Sidecar-UI-Panels
├── skills/xswarm/SKILL.md       # /xswarm Coordinator-Workflow-Anweisungen
├── rules/gatekeeper.md          # First-Principles-Audit- & Gatekeeper-Regeln
├── hooks/stop-audit-check.mjs   # Stop-Hook für Audit- & Worktree-Abschlussprüfung
├── presets/                     # Integrierte YAML-Presets (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Sidecar-AUX_PANE-Manifest
├── scripts/
│   ├── install-plugin.mjs       # Sicherer Sync-/Symlink-Installer (global & Workspace)
│   └── smoke-test.ts            # Live-End-to-End-Smoke-Test über 3 CLI-Anbieter
├── src/
│   ├── db/                      # SQLite-WAL-Schema & Board-Transaktionen
│   ├── drivers/                 # agy-, claude-, codex-Treiber, Katalog-Discovery & Live-Aktivitäts-Parser
│   ├── mcp/                     # Einheitlicher Member- + Coordinator-stdio-MCP-Server & Tool-Schemas
│   ├── orchestrator/            # Runner, Worktree-Isolation, Rollen-Defaults, Preset-Loader, Coordinator-CLI
│   ├── sidecar/                 # HTTP/SSE-Server, Read-Only-Snapshots, Diff-API & Build-freie Web-UI
│   └── vendor/                  # Minimal gebündelte reine ESM-Laufzeit (zod / yaml) für Zero-Install-Nutzung
├── tests/                       # Native Node-Testsuite (79 Unit- & Integrationstests)
└── docs/                        # Meilenstein-Spezifikationen & Implementierungsnotizen (M1–M3)
```

---

## Entwicklung & Verifizierung

```bash
# Typprüfung mit TypeScript
npm run typecheck

# Vollständige Offline-Unit- & Integrationstest-Suite ausführen (79 Tests, echtes Git + SQLite WAL + MCP + Zero-Dep-Install + HTTP/SSE)
npm test

# Antigravity-Plugin-Manifest strikt validieren
agy plugin validate . --strict --json

# Optional: Live-Cross-Vendor-Smoke-Test ausführen (ruft echte agy / claude / codex CLIs auf)
npm run smoke
```

## Sicherheits- & Schutzgrenzen

- **Loopback-exklusiver Sidecar**: bindet strikt an `127.0.0.1`, validiert Loopback-`Host`/`Origin`-Header, erzwingt `X-Sidecar-Token` bei allen mutierenden `POST`-Routen, begrenzt Anfrage-Payloads und liefert eine strikte CSP ohne `innerHTML`-Sinks aus.
- **Kein Credential-Leak**: Die lokale Katalog-Discovery liest ausschließlich whitelisted Modell-/Effort-Felder und extrahiert oder exponiert niemals API-Keys, Auth-Tokens oder benutzerdefinierte Base-URLs.
- **Sicherer Dateisystemzugriff**: Symlink-resistente Lesevorgänge (`O_NOFOLLOW`, `nlink === 1`), strikte Begrenzung der Worktree-Pfade auf `.x-swarm/wt/` sowie schreibgeschützte `immutable=1`-SQLite-Inspektion, wenn kein aktives WAL existiert.
- **Zerstörungsfreie Bereinigung**: `swarm_finish` verweigert das Entfernen unsauberer oder nicht gemergter Worktrees; das Löschen von Worktrees erfolgt erst nach verifizierter Merge- oder Patch-äquivalenter Cherry-Pick-Integration.
