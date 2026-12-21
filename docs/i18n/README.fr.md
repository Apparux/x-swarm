<p align="center">
  <img src="../../assets/logo.svg" alt="Logo X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin d'orchestration d'essaim multi-agents interfournisseurs pour Antigravity</strong><br/>
  Conception à l'aveugle · Audit adversarial red-team · Worktrees Git isolés · Tableau Sidecar natif · Attente inactive à zéro jeton
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <strong>Français</strong> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Présentation

**X-Swarm** (`v0.10.0`) est un plugin [Antigravity](https://antigravity.google) doté d'une interface Sidecar native (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) qui orchestre des agents de développement de différents fournisseurs (**Antigravity CLI `agy`**, **Claude Code `claude`** et **Codex CLI `codex`**) via un tableau de messages partagé en mode append-only sur SQLite WAL et un serveur MCP stdio unifié.

Chaque rôle — **Coordinator**, **Workers** et **Verifiers** — peut être attribué librement ou permuté à chaud entre fournisseurs, avec découverte automatique locale des capacités CLI, sas d'audit stricts fondés sur les premiers principes, worktrees Git isolés et réveils avec reprise de session par `@mention`.

## Fonctionnalités clés

- **Équipe interfournisseurs permutable à chaud (`agy` / `claude` / `codex`)**
  - Instanciez dynamiquement des workers et des verifiers nommés à la demande (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) avec un pool de rotation interfournisseurs, ou chargez des configurations YAML déclaratives (`.x-swarm/roster.yaml`, `roster.yaml` ou `presets/full-roster.yaml`).
  - Basculez à chaud le fournisseur, le modèle ou le niveau d'effort de raisonnement de n'importe quel membre inactif via MCP ou l'interface Sidecar (les bascules chez un même fournisseur conservent le `session_id` ; les changements interfournisseurs réinitialisent proprement l'état de session et les réglages d'effort incompatibles).
  - Exécutez n'importe quel fournisseur (`agy`, `claude` ou `codex`) en tant que **Coordinator** via le lanceur CLI autonome (`npm run coordinate`) ou directement depuis l'onglet `Members` du Sidecar.
- **Découverte automatique des CLI locales et adaptation de l'effort de raisonnement par modèle**
  - Sonde automatiquement les configurations locales sans coder en dur des modèles obsolètes ni exposer d'identifiants sensibles :
    - **`agy`** : lit `~/.gemini/antigravity-cli/settings.json` + `agy models` (mis en cache avec rafraîchissement single-flight en arrière-plan), regroupe par famille les variantes à effort intégré (p. ex. `gemini-4-neon-*`) et désactive les contrôles d'effort pour les modèles sans paliers (p. ex. variantes Orchestrator).
    - **`claude`** : extraction stricte par liste blanche depuis `~/.claude/settings.json` (`model`, correspondances d'alias `ANTHROPIC_DEFAULT_*_MODEL` et `effortLevel` par modèle), strictement bornée aux niveaux pris en charge par Claude (`low`–`max`, jamais `none`). Ne lit ni n'expose jamais de jetons ni d'URL de base.
    - **`codex`** : lit `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json` et fait correspondre exactement les `supported_reasoning_levels` par modèle (y compris `ultra` et `persistent` lorsqu'ils sont pris en charge).
  - Les valeurs par défaut intégrées laissent le modèle et l'effort non définis (`null`), afin que chaque pilote hérite automatiquement de votre configuration CLI locale sauf surcharge explicite.
- **Conception à l'aveugle et sas de contrôle par audit adversarial**
  - **Isolation à l'aveugle imposée par SQL** (`DESIGN_BLIND`) : les workers soumettent leurs ébauches via `blind_submit` (`blind_locked = 1`), invisibles pour leurs pairs jusqu'à ce que tous les membres attendus aient soumis et que le coordinator déclenche un `blind_reveal` atomique.
  - **Verifiers bimodes** :
    - **`readonly` (V1)** : réfutation statique des diffs et par les premiers principes — aucune écriture de fichier, aucune commande shell.
    - **`verify` (V2)** : exécution de tests et de régressions ciblant le worktree d'un worker précis (`target_member_id`) — bloque toute modification des fichiers métier sur les trois CLI et capture des instantanés `HEAD` + `git status` avant/après exécution pour détecter toute pollution de l'espace de travail.
  - **Verdicts à quatre états et disjoncteur à 3 tours** : `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` et `APPROVE`. Atteindre 3 tours distincts avec `ACCEPT_FIX` dans une même étape fait automatiquement passer l'essaim à `HALTED` et bloque tout nouvel envoi.
  - **Application par Stop-Hook** : `hooks/stop-audit-check.mjs` empêche toute clôture prématurée lorsqu'il manque `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, une intégration propre des worktrees ou `swarm_finish`.
- **Worktrees Git parallèles et isolés**
  - Chaque worker `write` travaille dans son propre checkout `.x-swarm/wt/<swarm_id>/<member_id>` sur la branche `x-swarm/<swarm_id>/<member_id>`, évitant toute collision de fichiers lors de l'exécution en parallèle.
  - `swarm_finish` vérifie les deux approbations d'audit, la propreté des worktrees et l'intégration par `git merge` ou `git cherry-pick` équivalent avant de supprimer les worktrees et de passer à `COMPLETED`.
- **Attente inactive à zéro jeton et reprise de session par `@mention`**
  - Les processus enfants des agents se terminent immédiatement après chaque tour (0 jeton consommé en attente, aucune boucle daemon persistante).
  - Reprend exactement les conversations précédentes via `agy --conversation`, `claude --resume` et `codex exec resume`.
  - Les messages publics du tableau analysent les mentions `@member_id` (en ignorant les adresses e-mail et les auto-mentions) et peuvent réveiller et reprendre automatiquement les membres mentionnés via le compositeur du Sidecar, `swarm_dispatch(wake_mentions=true)` ou `swarm_wake_mentions`, dans la limite de sauts configurée et des garde-fous en lecture seule de `PRE_AUDIT`.
- **Flux d'activité en direct et tableau Sidecar natif**
  - L'analyseur de flux en temps réel (`src/drivers/activity.ts`) extrait les actions d'outils en direct (`Reading`, `Editing`, `Running`, `Searching`) et les extraits de raisonnement depuis les flux de `agy`, `claude` et `codex`.
  - Interface Sidecar sans bundler et au style natif, dotée de 6 onglets : **Overview** (visuel pixel de l'essaim, suivi des étapes, disjoncteur d'audit), **Board** (recherche, filtres, comparaison des ébauches à l'aveugle, verdicts, compositeur `@mention`), **Members** (édition en direct de l'équipe, synchronisation du catalogue local, lancement du coordinator), **Graph** (topologie + relecture chronologique pas à pas), **Diff** (commits en direct par worktree et diffs colorisés) et **Raw** (instantané SQLite segmenté en lecture seule).

---

## Architecture

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Vue d'ensemble de l'architecture X-Swarm" width="100%" />
</p>

## Aperçu du tableau Sidecar

Intégré nativement dans le panneau latéral auxiliaire d'Antigravity (`AUX_PANE`) avec mises à jour SSE en direct, état de l'essaim en abeilles pixelisées et 6 vues interactives (cliquez sur une image pour l'afficher en résolution 2x complète) :

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Onglet Overview" width="100%" /><br/>
      <strong>Overview · Étapes et activité en direct</strong><br/>
      <sub>Suivi des phases, télémétrie des outils en flux continu, fils d'exécution et sas d'audit</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Onglet Board" width="100%" /><br/>
      <strong>Board · Ébauches à l'aveugle et verdicts</strong><br/>
      <sub>Comparaison atomique après révélation à l'aveugle, routage <code>@mention</code> et décisions red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Onglet Members" width="100%" /><br/>
      <strong>Members · Équipe multifournisseurs</strong><br/>
      <sub>Modes <code>write</code> / <code>readonly</code> / <code>verify</code>, worktrees isolés et sessions en direct</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Catalogue local et valeurs par défaut des rôles" width="100%" /><br/>
      <strong>Catalog · Découverte automatique locale</strong><br/>
      <sub>Sondage automatique des configs <code>agy</code> / <code>claude</code> / <code>codex</code> avec effort par modèle</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Topologie Hive et relecture" width="100%" /><br/>
      <strong>Graph · Topologie Hive et relecture</strong><br/>
      <sub>Vues Hive / Mentions, liens de verdicts et curseur chronologique pas à pas</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Suivi des worktrees Diff" width="100%" /><br/>
      <strong>Diff · Suivi des worktrees en direct</strong><br/>
      <sub>Historique des commits par branche, statistiques +/- et diffs unifiés colorisés</sub>
    </td>
  </tr>
</table>

---

## Étapes et sas du workflow

| Étape | Objectif | Sas / Garantie |
|---|---|---|
| **1. `DESIGN_BLIND`** | Propositions parallèles indépendantes de workers interfournisseurs | Les ébauches restent à `blind_locked = 1` dans SQLite tant que chaque membre attendu n'a pas soumis la sienne ; un `blind_reveal` atomique déverrouille toutes les ébauches d'un coup. |
| **2. `PRE_AUDIT`** | Revue adversariale du plan avant l'écriture du moindre code métier | Le coordinator enregistre des décisions `cast_verdict` individuelles (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Les envois en écriture restent bloqués jusqu'à l'émission de `PRE_AUDIT APPROVE` par le coordinator. |
| **3. `EXECUTION`** | Développement parallèle dans des worktrees Git isolés | Un worktree par worker `write` (`.x-swarm/wt/<swarm_id>/<member_id>`). Les retours utilisateur sont transmis mot pour mot via `swarm_resume_feedback` avec le `session_id` enregistré. |
| **4. `FINAL_AUDIT`** | Inspection réelle du diff (`V1`) + régression de tests sur le worktree cible (`V2`) | Les verifiers inspectent `get_worktree_diff` et/ou exécutent les tests en mode `verify` (`target_member_id`). Exige `FINAL_AUDIT APPROVE` du coordinator strictement après `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick vers la branche cible, régression et nettoyage | `swarm_finish` vérifie l'intégration des branches et la propreté des checkouts avant de supprimer worktrees et branches. Toute étape atteignant 3 tours distincts avec `ACCEPT_FIX` passe à `HALTED` pour intervention humaine. |

---

## Prérequis

- **Node.js 24+** (testé sur Node `v25.9.0` ; utilise le stripping TypeScript natif et `node:sqlite`)
- **Git** (avec prise en charge de `git worktree`)
- **Antigravity** (application de bureau et/ou `agy` CLI)
- CLI locales installées et authentifiées pour les fournisseurs que vous souhaitez orchestrer :
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Installation et désinstallation

### Installation en une ligne (Recommandée, zéro dépendance d'exécution)

Aucun clonage manuel ni `npm install` requis — installez directement via la commande officielle de plugin Antigravity :

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Vérifier l'installation :

```bash
agy plugin list
```

> X-Swarm embarque des utilitaires d'exécution minimaux en ESM pur sans aucune dépendance transitive (`src/vendor/`, voir [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), afin que `/xswarm`, le serveur MCP du Coordinator, le Stop hook et le tableau Sidecar natif fonctionnent immédiatement prêts à l'emploi.

### Mettre à jour le plugin

```bash
# Relancez la commande d’installation pour mettre à jour automatiquement
agy plugin install https://github.com/Apparux/x-swarm

# Ou mettez à jour de façon incrémentale (plus rapide)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Installation depuis les sources locales (Pour le développement)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

N'installez les dépendances de développement que pour exécuter `npm run typecheck` ou `npm test` :

```bash
npm install
```

Autres options de montage local :

```bash
# Installation limitée à un espace de travail
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Mode symlink (remarque : certaines versions d'agy peuvent ignorer les liens symboliques inter-racines ; préférez le mode sync par défaut)
node scripts/install-plugin.mjs --mode symlink
```

### Désinstallation complète

#### 1. Désinstaller le plugin

```bash
# Si installé via `agy plugin install` :
agy plugin uninstall x-swarm

# Si monté depuis les sources locales via `scripts/install-plugin.mjs` :
node scripts/install-plugin.mjs --uninstall
# (Ajoutez `--scope workspace --target /path/to/your-repo` pour les montages par espace de travail)
```

> Vous pouvez également désactiver ou désinstaller **X-Swarm** directement depuis le panneau **Plugins / Customizations** dans l'application de bureau Antigravity.

#### 2. (Optionnel) Supprimer les valeurs par défaut locales persistantes et le cache des modèles

```bash
# Supprimer les valeurs par défaut globales des rôles (defaults.json) et le cache de découverte des modèles agy
rm -rf ~/.gemini/config/x-swarm

# Supprimer l'ancienne skill raccourci en double si présente depuis d'anciennes versions
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Optionnel) Nettoyer l'état de l'essaim, les worktrees et les branches au niveau du projet

> ⚠️ **Avertissement** : Assurez-vous que toutes les modifications souhaitées des branches des workers sont fusionnées avant de nettoyer.

```bash
cd /path/to/your-git-repo

# Supprimer tout worktree x-swarm restant
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Supprimer les branches x-swarm/* restantes (fonctionne sur macOS et Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Supprimer la base de données locale du tableau, le plan et le répertoire d'exécution
rm -rf .x-swarm
```

#### 4. Vérifier la suppression complète

```bash
agy plugin list --json   # Confirmer que x-swarm n'est plus listé
```

---

## Utilisation

### 1. Démarrer un essaim dans Antigravity

Dans n'importe quelle conversation d'un dépôt Git dans Antigravity, invoquez explicitement :

```text
/xswarm <décrivez votre tâche et vos critères d'acceptation>
```

> **Protection des quotas** : X-Swarm ne s'auto-initialise jamais et ne lance jamais de CLI externes lors des conversations ordinaires. Les outils ne s'activent que lorsque vous exécutez explicitement `/xswarm` (ou `/x-swarm:xswarm`) ou lorsque le dépôt contient déjà un essaim `ACTIVE` dans `.x-swarm/board.db`.

### 2. Configurer les valeurs par défaut ou des équipes personnalisées

- **Équipe dynamique (par défaut)** : ouvrez le Sidecar **X-Swarm** → onglet **Members** pour inspecter les modèles découverts localement et configurer le Coordinator par défaut, le pool de rotation interfournisseurs des Workers et la stratégie des Verifiers. Les réglages sont enregistrés dans `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` déclaratif** : placez un fichier `.x-swarm/roster.yaml` (ou `roster.yaml`) à la racine de votre dépôt, ou passez `preset_path` (p. ex. `presets/full-roster.yaml`) à `swarm_init`.

Exemple ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)) :

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = hérite de la valeur par défaut de la CLI locale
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

### 3. Exécuter n'importe quel fournisseur en Coordinator via CLI

Lancez un tour autonome de Coordinator avec `claude`, `codex` ou `agy` :

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Options courantes : `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Réveiller et reprendre des agents avec `@mention`

- **Depuis le tableau Sidecar** : cliquez sur **Post** dans l'onglet **Board**, cliquez sur les pastilles `@member` ou saisissez `@worker_a ...`, laissez **Auto-wake** coché et envoyez. Les agents inactifs mentionnés se réveillent immédiatement avec leur `session_id` enregistré et se terminent une fois leur tâche achevée.
- **Entre agents** : passez `wake_mentions: true` dans `swarm_dispatch`, ou déclenchez manuellement `swarm_wake_mentions(event_id)` depuis le coordinator.

### 5. Aperçu autonome du Sidecar

Vous pouvez également exécuter l'interface web Sidecar hors d'Antigravity pour le débogage :

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Structure du projet

```text
x-swarm/
├── plugin.json                  # Manifeste du plugin Antigravity (v0.10.0)
├── mcp_config.json              # Définition du serveur MCP du Coordinator
├── hooks.json                   # Enregistrement du Stop-hook
├── assets/
│   ├── logo.svg                 # Icône du plugin
│   ├── architecture.jpg         # Schéma général d'architecture
│   └── screenshots/             # Captures d'écran des panneaux de l'UI Sidecar
├── skills/xswarm/SKILL.md       # Instructions du workflow /xswarm du coordinator
├── rules/gatekeeper.md          # Règles d'audit par premiers principes et gatekeeper
├── hooks/stop-audit-check.mjs   # Stop-hook d'audit et sas d'achèvement des worktrees
├── presets/                     # Préréglages YAML intégrés (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifeste AUX_PANE du Sidecar
├── scripts/
│   ├── install-plugin.mjs       # Installateur sûr sync/symlink global et par workspace
│   └── smoke-test.ts            # Test smoke de bout en bout en direct sur les 3 CLI
├── src/
│   ├── db/                      # Schéma SQLite WAL et transactions du tableau
│   ├── drivers/                 # Pilotes agy, claude, codex, découverte du catalogue et analyseur d'activité en direct
│   ├── mcp/                     # Serveur MCP stdio unifié membres + coordinator et schémas d'outils
│   ├── orchestrator/            # Runner, isolation des worktrees, valeurs par défaut des rôles, chargeur de presets, CLI coordinator
│   ├── sidecar/                 # Serveur HTTP/SSE, instantanés en lecture seule, API de diff et UI web sans build
│   └── vendor/                  # Runtime minimal embarqué en ESM pur (zod / yaml) pour une utilisation sans installation
├── tests/                       # Suite de tests native Node (79 tests unitaires et d'intégration)
└── docs/                        # Spécifications des jalons et notes d'implémentation (M1–M3)
```

---

## Développement et vérification

```bash
# Vérification des types avec TypeScript
npm run typecheck

# Exécuter toute la suite de tests unitaires et d'intégration hors ligne (79 tests, Git réel + SQLite WAL + MCP + installation sans dépendance + HTTP/SSE)
npm test

# Valider strictement le manifeste du plugin Antigravity
agy plugin validate . --strict --json

# Optionnel : exécuter le test smoke en direct interfournisseurs (invoque les vraies CLI agy / claude / codex)
npm run smoke
```

## Sécurité et limites de protection

- **Sidecar limité au loopback** : écoute strictement sur `127.0.0.1`, valide les en-têtes `Host`/`Origin` loopback, impose `X-Sidecar-Token` sur toutes les routes `POST` mutantes, plafonne la taille des requêtes et applique une CSP stricte sans aucun sink `innerHTML`.
- **Aucune fuite d'identifiants** : la découverte du catalogue local ne lit que les champs autorisés de modèle/effort et n'extrait ni n'expose jamais de clés API, de jetons d'authentification ou d'URL de base personnalisées.
- **Accès sûr au système de fichiers** : lectures de fichiers protégées contre les liens symboliques (`O_NOFOLLOW`, `nlink === 1`), confinement strict des chemins de worktree dans `.x-swarm/wt/` et inspection SQLite en lecture seule `immutable=1` lorsqu'aucun WAL actif n'existe.
- **Nettoyage non destructif** : `swarm_finish` refuse de supprimer des worktrees sales ou non fusionnés ; la suppression des worktrees n'intervient qu'après vérification de l'intégration par merge ou cherry-pick équivalent en patch.
