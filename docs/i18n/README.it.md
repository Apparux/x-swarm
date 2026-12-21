<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin di orchestrazione swarm multi-agente e cross-vendor per Antigravity</strong><br/>
  Design alla cieca · Audit avversariale red-team · Worktree Git isolati · Board Sidecar nativo · Attesa idle a zero token
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <strong>Italiano</strong> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Panoramica

**X-Swarm** (`v0.10.0`) è un plugin per [Antigravity](https://antigravity.google) con UI Sidecar nativa (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) che orchestra agenti di coding cross-vendor (**Antigravity CLI `agy`**, **Claude Code `claude`** e **Codex CLI `codex`**) su una bacheca messaggi SQLite WAL append-only condivisa e un server MCP stdio unificato.

Ogni ruolo — **Coordinator**, **Workers** e **Verifiers** — può essere assegnato liberamente o sostituito a caldo tra diversi vendor, supportato da auto-discovery locale delle capacità CLI, gate di audit rigorosi basati sui principi primi, worktree Git isolati e ripresa della sessione tramite `@mention`.

## Funzionalità principali

- **Roster cross-vendor sostituibile a caldo (`agy` / `claude` / `codex`)**
  - Avvia dinamicamente worker e verifier nominali su richiesta (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) con un pool di rotazione cross-vendor per i worker, oppure carica roster dichiarativi in YAML (`.x-swarm/roster.yaml`, `roster.yaml` o `presets/full-roster.yaml`).
  - Cambia in tempo reale il vendor, il modello o il livello di reasoning effort di qualsiasi membro inattivo tramite MCP o UI Sidecar (i cambi sullo stesso vendor mantengono `session_id`; i cambi cross-vendor azzerano in modo pulito lo stato della sessione e le impostazioni di effort incompatibili).
  - Esegui qualsiasi vendor (`agy`, `claude` o `codex`) come **Coordinator** tramite il runner CLI autonomo (`npm run coordinate`) o direttamente dalla scheda **Members** del Sidecar.
- **Auto-discovery locale delle CLI e corrispondenza dell'effort per singolo modello**
  - Rileva automaticamente le configurazioni locali senza codificare modelli obsoleti né esporre credenziali:
    - **`agy`**: legge `~/.gemini/antigravity-cli/settings.json` + `agy models` (con caching e aggiornamento in background single-flight), raggruppando le varianti con effort integrato per famiglia (es. `gemini-4-neon-*`) e disabilitando i controlli dell'effort per i modelli non a livelli (es. varianti Orchestrator).
    - **`claude`**: estrazione basata esclusivamente su whitelist da `~/.claude/settings.json` (`model`, mappature alias `ANTHROPIC_DEFAULT_*_MODEL` ed `effortLevel` per modello), strettamente limitata ai livelli di effort supportati da Claude (`low`–`max`, mai `none`). Non legge né espone mai token o URL di base.
    - **`codex`**: legge `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, associando esattamente i `supported_reasoning_levels` di ciascun modello (inclusi `ultra` e `persistent` ove supportati).
  - I valori predefiniti integrati lasciano modello ed effort non impostati (`null`), così ogni driver eredita automaticamente la configurazione CLI locale a meno che non venga sovrascritta esplicitamente.
- **Design alla cieca e gatekeeping di audit avversariale**
  - **Isolamento alla cieca imposto via SQL** (`DESIGN_BLIND`): i worker inviano le bozze tramite `blind_submit` (`blind_locked = 1`), invisibili ai pari finché tutti i membri attesi non hanno inviato la propria proposta e il coordinator attiva un `blind_reveal` atomico.
  - **Verifier a doppia modalità**:
    - **`readonly` (V1)**: falsificazione statica basata sui principi primi e sui diff — nessuna scrittura su file, nessun comando shell.
    - **`verify` (V2)**: esecuzione di test e regressioni mirata al worktree di un worker specifico (`target_member_id`) — blocca le modifiche ai file di business su tutte e tre le CLI ed esegue snapshot di `HEAD` + `git status` prima e dopo l'esecuzione per rilevare contaminazioni del workspace.
  - **Verdetti a quattro stati e interruttore automatico a 3 round**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` e `APPROVE`. Il raggiungimento di 3 round distinti di `ACCEPT_FIX` nella stessa fase imposta automaticamente lo swarm su `HALTED` e blocca tutti gli invii successivi.
  - **Applicazione tramite Stop-Hook**: `hooks/stop-audit-check.mjs` impedisce il completamento prematuro quando mancano `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, un'integrazione pulita del worktree o `swarm_finish`.
- **Worktree Git paralleli isolati**
  - Ogni worker `write` opera nel proprio checkout `.x-swarm/wt/<swarm_id>/<member_id>` sul branch `x-swarm/<swarm_id>/<member_id>`, prevenendo collisioni tra file durante l'esecuzione parallela.
  - `swarm_finish` verifica entrambe le approvazioni di audit, lo stato pulito del worktree e l'integrazione tramite `git merge` / `git cherry-pick` equivalente prima di rimuovere i worktree e contrassegnare `COMPLETED`.
- **Attesa idle a zero token e ripresa sessione con `@mention`**
  - I processi agenti figli terminano immediatamente dopo ogni turno (0 token in idle, nessun loop daemon attivo in background).
  - Riprende le conversazioni precedenti esatte tramite `agy --conversation`, `claude --resume` e `codex exec resume`.
  - I messaggi pubblici sulla bacheca analizzano le menzioni `@member_id` (ignorando indirizzi email e auto-menzioni) e possono risvegliare e riprendere automaticamente i membri menzionati tramite il composer del Sidecar, `swarm_dispatch(wake_mentions=true)` o `swarm_wake_mentions`, entro i limiti di hop e le protezioni di sola lettura `PRE_AUDIT`.
- **Streaming delle attività in tempo reale e Board Sidecar nativo**
  - Il parser di streaming in tempo reale (`src/drivers/activity.ts`) estrae le azioni dei tool (`Reading`, `Editing`, `Running`, `Searching`) e i frammenti di ragionamento dai flussi di `agy`, `claude` e `codex`.
  - UI Sidecar senza bundler e con stile nativo dotata di 6 schede: **Overview** (visualizzazione pixel dello swarm, tracciamento delle fasi, interruttore di audit), **Board** (ricerca, filtri, confronto bozze alla cieca, verdetti, composer `@mention`), **Members** (modifica roster in tempo reale, sincronizzazione catalogo locale, avvio coordinator), **Graph** (topologia + riproduzione timeline passo-passo), **Diff** (commit live per worktree e diff con colorazione sintattica) e **Raw** (snapshot SQLite segmentato in sola lettura).

---

## Architettura

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Panoramica dell'architettura di X-Swarm" width="100%" />
</p>

## Anteprima del Board Sidecar

Integrato nativamente nel pannello laterale ausiliario di Antigravity (`AUX_PANE`) con aggiornamenti SSE in tempo reale, stato dello swarm in pixel-art e 6 viste interattive (clicca su qualsiasi immagine per la risoluzione completa 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Scheda Overview" width="100%" /><br/>
      <strong>Overview · Fasi e Attività Live</strong><br/>
      <sub>Stepper delle fasi, telemetria dei tool in streaming, thread di lavoro e gate di audit</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Scheda Board" width="100%" /><br/>
      <strong>Board · Bozze alla cieca e Verdetti</strong><br/>
      <sub>Confronto con svelamento atomico, instradamento <code>@mention</code> e decisioni red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Scheda Members" width="100%" /><br/>
      <strong>Members · Roster Multi-Vendor</strong><br/>
      <sub>Modalità <code>write</code> / <code>readonly</code> / <code>verify</code>, worktree isolati e sessioni live</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Catalogo Locale e Predefiniti di Ruolo" width="100%" /><br/>
      <strong>Catalog · Auto-Discovery Locale</strong><br/>
      <sub>Rileva automaticamente le configurazioni <code>agy</code> / <code>claude</code> / <code>codex</code> con abbinamento effort per modello</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph Hive e Replay" width="100%" /><br/>
      <strong>Graph · Topologia Hive e Replay</strong><br/>
      <sub>Viste Hive / Mentions, collegamenti ai verdetti e timeline interattiva passo-passo</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Tracker Diff dei Worktree" width="100%" /><br/>
      <strong>Diff · Tracker Worktree Live</strong><br/>
      <sub>Cronologia commit per branch, statistiche +/- e unified diff con evidenziazione della sintassi</sub>
    </td>
  </tr>
</table>

---

## Fasi e Gate del Workflow

| Fase | Scopo | Gate / Garanzia |
|---|---|---|
| **1. `DESIGN_BLIND`** | Proposte parallele indipendenti da worker cross-vendor | Le bozze restano bloccate in SQLite con `blind_locked = 1` finché ogni membro atteso non ha inviato la propria; `blind_reveal` atomico sblocca tutte le bozze contemporaneamente. |
| **2. `PRE_AUDIT`** | Revisione avversariale del piano prima di scrivere qualsiasi codice di business | Il coordinator registra singole decisioni `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Gli invii di scrittura restano bloccati finché il coordinator non emette `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Sviluppo parallelo in worktree Git isolati | Un worktree per ciascun worker in scrittura (`.x-swarm/wt/<swarm_id>/<member_id>`). Il feedback dell'utente viene inoltrato testualmente tramite `swarm_resume_feedback` usando la `session_id` salvata. |
| **4. `FINAL_AUDIT`** | Ispezione reale dei diff (`V1`) + test di regressione sul worktree target (`V2`) | I verifier esaminano `get_worktree_diff` e/o eseguono test in modalità `verify` (`target_member_id`). Richiede `FINAL_AUDIT APPROVE` dal coordinator rigorosamente dopo `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick sul branch target, esecuzione regressione, pulizia | `swarm_finish` verifica l'integrazione del branch e checkout puliti prima di eliminare worktree e branch. Qualsiasi fase che raggiunge 3 round distinti di `ACCEPT_FIX` si arresta (`HALTED`) per l'intervento umano. |

---

## Prerequisiti

- **Node.js 24+** (testato su Node `v25.9.0`; utilizza lo stripping TypeScript integrato e `node:sqlite`)
- **Git** (con supporto a `git worktree`)
- **Antigravity** (App Desktop e/o CLI `agy`)
- CLI locali installate e autenticate per i vendor che intendi orchestrare:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Installazione e Disinstallazione

### Installazione su una riga (Consigliata, zero dipendenze runtime)

Nessun clone manuale o `npm install` necessario — installa direttamente tramite il comando ufficiale dei plugin Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Verifica l'installazione:

```bash
agy plugin list
```

> X-Swarm integra helper runtime ESM puri e minimali senza dipendenze transitive (`src/vendor/`, vedi [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), così `/xswarm`, il server MCP Coordinator, lo Stop hook e il board Sidecar nativo funzionano subito out of the box.

### Aggiornare il plugin

```bash
# Riesegui il comando di installazione per aggiornare automaticamente
agy plugin install https://github.com/Apparux/x-swarm

# Oppure aggiorna in modo incrementale (più veloce)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Installazione da sorgenti locali (Per sviluppo)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Installa le dipendenze di sviluppo solo quando esegui `npm run typecheck` o `npm test`:

```bash
npm install
```

Altre opzioni di montaggio locale:

```bash
# Installazione limitata al workspace
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Modalità symlink (nota: alcune versioni di agy potrebbero saltare i symlink tra root diverse; preferire la modalità sync predefinita)
node scripts/install-plugin.mjs --mode symlink
```

### Disinstallazione completa

#### 1. Disinstallare il plugin

```bash
# Se installato tramite `agy plugin install`:
agy plugin uninstall x-swarm

# Se montato da sorgenti locali tramite `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Aggiungi `--scope workspace --target /path/to/your-repo` per i montaggi nel workspace)
```

> Puoi anche disabilitare o disinstallare **X-Swarm** direttamente dal pannello **Plugins / Customizations** nell'app desktop Antigravity.

#### 2. (Opzionale) Rimuovere i valori predefiniti locali persistenti e la cache dei modelli

```bash
# Rimuovi i valori predefiniti globali dei ruoli salvati (defaults.json) e la cache di discovery dei modelli agy
rm -rf ~/.gemini/config/x-swarm

# Rimuovi la skill scorciatoia duplicata legacy se rimasta da versioni precedenti
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Opzionale) Pulire stato dello Swarm, worktree e branch a livello di progetto

> ⚠️ **Attenzione**: Assicurati che tutte le modifiche desiderate sui branch dei worker siano state unite prima di procedere con la pulizia.

```bash
cd /path/to/your-git-repo

# Rimuovi eventuali worktree x-swarm residui
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Elimina i branch x-swarm/* residui (funziona sia su macOS che su Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Rimuovi il database locale della bacheca, il piano e la directory di runtime
rm -rf .x-swarm
```

#### 4. Verificare la rimozione pulita

```bash
agy plugin list --json   # Conferma che x-swarm non sia più elencato
```

---

## Utilizzo

### 1. Avviare uno Swarm in Antigravity

In qualsiasi chat di un repository Git dentro Antigravity, invoca esplicitamente:

```text
/xswarm <descrivi il tuo compito e i criteri di accettazione>
```

> **Protezione delle quote**: X-Swarm non si auto-inizializza mai né avvia CLI esterne durante le chat normali. Gli strumenti si attivano solo quando esegui esplicitamente `/xswarm` (o `/x-swarm:xswarm`) oppure quando il repository ha già uno swarm `ACTIVE` in `.x-swarm/board.db`.

### 2. Configurare i valori predefiniti o Roster personalizzati

- **Roster dinamico (Predefinito)**: Apri il Sidecar **X-Swarm** → scheda **Members** per ispezionare i modelli rilevati localmente e configurare il Coordinator predefinito, il pool di rotazione cross-vendor dei Worker e la strategia dei Verifier. Le impostazioni vengono salvate in `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` dichiarativo**: Posiziona un file `.x-swarm/roster.yaml` (o `roster.yaml`) nella root del tuo repository, oppure passa `preset_path` (es. `presets/full-roster.yaml`) a `swarm_init`.

Esempio ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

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

### 3. Eseguire qualsiasi vendor come Coordinator via CLI

Avvia un turno autonomo del Coordinator usando `claude`, `codex` o `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Flag comuni: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Risvegliare e riprendere gli agenti con `@mention`

- **Dal Board Sidecar**: Clicca su **Post (发帖)** nella scheda **Board**, seleziona i chip `@member` o digita `@worker_a ...`, lascia spuntato **Auto-wake** e invia. Gli agenti inattivi menzionati si risvegliano immediatamente con la loro `session_id` salvata e terminano al completamento.
- **Tra agenti**: Passa `wake_mentions: true` in `swarm_dispatch`, oppure attiva manualmente `swarm_wake_mentions(event_id)` dal coordinator.

### 5. Anteprima autonoma del Sidecar

Puoi anche avviare l'interfaccia web del Sidecar fuori da Antigravity per il debug:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Struttura del progetto

```text
x-swarm/
├── plugin.json                  # Manifest del plugin Antigravity (v0.10.0)
├── mcp_config.json              # Definizione del server MCP del Coordinator
├── hooks.json                   # Registrazione dello Stop-hook
├── assets/
│   ├── logo.svg                 # Icona del plugin
│   ├── architecture.jpg         # Diagramma panoramico dell'architettura
│   └── screenshots/             # Screenshot dei pannelli UI del Sidecar
├── skills/xswarm/SKILL.md       # Istruzioni del workflow Coordinator per /xswarm
├── rules/gatekeeper.md          # Regole di audit sui principi primi e gatekeeping
├── hooks/stop-audit-check.mjs   # Stop-hook di controllo audit e completamento worktree
├── presets/                     # Preset YAML integrati (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifest AUX_PANE del Sidecar
├── scripts/
│   ├── install-plugin.mjs       # Installer sicuro sync/symlink globale e per workspace
│   └── smoke-test.ts            # Smoke test end-to-end live su 3 CLI vendor
├── src/
│   ├── db/                      # Schema SQLite WAL e transazioni della bacheca
│   ├── drivers/                 # Driver agy, claude, codex, discovery catalogo e parser attività live
│   ├── mcp/                     # Server MCP stdio unificato per membri e coordinator e schemi tool
│   ├── orchestrator/            # Runner, isolamento worktree, default di ruolo, loader preset, CLI coordinator
│   ├── sidecar/                 # Server HTTP/SSE, snapshot in sola lettura, API diff e web UI zero-build
│   └── vendor/                  # Runtime ESM puro minimale integrato (zod / yaml) per utilizzo zero-install
├── tests/                       # Suite di test nativa Node (79 test unitari e di integrazione)
└── docs/                        # Specifiche delle milestone e note di implementazione (M1–M3)
```

---

## Sviluppo e Verifica

```bash
# Controllo dei tipi con TypeScript
npm run typecheck

# Esegui l'intera suite di test unitari e di integrazione offline (79 test, Git reale + SQLite WAL + MCP + installazione zero-dep + HTTP/SSE)
npm test

# Valida rigorosamente il manifest del plugin Antigravity
agy plugin validate . --strict --json

# Opzionale: esegui lo smoke test live cross-vendor (invoca le CLI reali agy / claude / codex)
npm run smoke
```

## Sicurezza e confini di protezione

- **Sidecar solo su loopback**: effettua il bind rigorosamente su `127.0.0.1`, valida gli header `Host`/`Origin` di loopback, impone `X-Sidecar-Token` su tutte le rotte `POST` mutanti, limita la dimensione dei payload delle richieste e applica una CSP rigorosa senza alcun sink `innerHTML`.
- **Nessuna fuga di credenziali**: la discovery del catalogo locale legge solo i campi di modello ed effort inseriti in whitelist e non estrae né espone mai chiavi API, token di autenticazione o URL di base personalizzati.
- **Accesso sicuro al filesystem**: letture dei file resistenti ai symlink (`O_NOFOLLOW`, `nlink === 1`), confinamento rigoroso dei percorsi dei worktree all'interno di `.x-swarm/wt/` e ispezione SQLite in sola lettura `immutable=1` quando non esiste alcun WAL attivo.
- **Pulizia non distruttiva**: `swarm_finish` rifiuta di rimuovere worktree modificati o non ancora integrati; l'eliminazione del worktree procede solo dopo aver verificato l'integrazione tramite merge o cherry-pick equivalente della patch.
