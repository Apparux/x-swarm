<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Wieloagentowa wtyczka orkiestracji roju (cross-vendor) dla Antigravity</strong><br/>
  Ślepe projektowanie · Kontradyktoryjny audyt red-team · Izolowane drzewa robocze Git · Natywny panel Sidecar · Oczekiwanie w bezczynności przy zerowym zużyciu tokenów
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <strong>Polski</strong> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Przegląd

**X-Swarm** (`v0.10.0`) to wtyczka do [Antigravity](https://antigravity.google) wraz z natywnym interfejsem Sidecar UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), która orkiestruje agentów programistycznych różnych dostawców (**Antigravity CLI `agy`**, **Claude Code `claude`** oraz **Codex CLI `codex`**) poprzez współdzieloną tablicę wiadomości SQLite WAL (append-only) oraz zunifikowany serwer MCP stdio.

Każdą rolę — **Coordinator**, **Workers** oraz **Verifiers** — można dowolnie przypisywać lub przełączać na gorąco między dostawcami, korzystając z lokalnego automatycznego wykrywania możliwości CLI, rygorystycznych bramek audytu opartych na pierwszych zasadach (first-principles), izolowanych drzew roboczych Git (`git worktree`) oraz wznawiania sesji przez `@mention`.

## Kluczowe funkcje

- **Skład zespołu przełączany na gorąco między dostawcami (`agy` / `claude` / `codex`)**
  - Dynamicznie uruchamiaj nazwanych workerów i weryfikatorów na żądanie (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) z pulą rotacji workerów między dostawcami lub wczytuj deklaratywne składy YAML (`.x-swarm/roster.yaml`, `roster.yaml` lub `presets/full-roster.yaml`).
  - Przełączaj na żywo dostawcę, model lub poziom wysiłku wnioskowania (reasoning effort) dowolnego bezczynnego członka przez MCP lub Sidecar UI (zmiany w obrębie tego samego dostawcy zachowują `session_id`; przełączenia między dostawcami czysto resetują stan sesji oraz niezgodne ustawienia effort).
  - Uruchamiaj dowolnego dostawcę (`agy`, `claude` lub `codex`) w roli **Coordinator** przez samodzielny runner CLI (`npm run coordinate`) lub bezpośrednio z zakładki **Members** w Sidecar.
- **Lokalne auto-wykrywanie CLI i dopasowanie wysiłku wnioskowania per model**
  - Automatycznie sonduje lokalne konfiguracje bez wpisywania przestarzałych modeli na sztywno ani ujawniania poświadczeń:
    - **`agy`**: odczytuje `~/.gemini/antigravity-cli/settings.json` + `agy models` (buforowane z odświeżaniem w tle typu single-flight), grupując warianty z wbudowanym effort według rodziny (np. `gemini-4-neon-*`) i wyłączając kontrolki effort dla modeli bez poziomów (np. wariantów Orchestrator).
    - **`claude`**: ekstrakcja wyłącznie z białej listy z `~/.claude/settings.json` (`model`, mapowania aliasów `ANTHROPIC_DEFAULT_*_MODEL` oraz `effortLevel` per model), ściśle ograniczona do poziomów effort obsługiwanych przez Claude (`low`–`max`, nigdy `none`). Nigdy nie odczytuje ani nie ujawnia tokenów ani bazowych adresów URL.
    - **`codex`**: odczytuje `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, dopasowując dokładnie `supported_reasoning_levels` dla każdego modelu (w tym `ultra` i `persistent`, jeśli są obsługiwane).
  - Wbudowane wartości domyślne pozostawiają model i effort nieustawione (`null`), dzięki czemu każdy sterownik płynnie dziedziczy lokalną konfigurację CLI, o ile nie zostanie ona jawnie nadpisana.
- **Ślepe projektowanie i kontradyktoryjna bramka audytu**
  - **Ślepa izolacja wymuszona przez SQL** (`DESIGN_BLIND`): workerzy przesyłają szkice przez `blind_submit` (`blind_locked = 1`), pozostające niewidoczne dla innych, dopóki wszyscy oczekiwani członkowie nie prześlą propozycji, a coordinator nie wywoła atomowego `blind_reveal`.
  - **Weryfikatory dwutrybowe**:
    - **`readonly` (V1)**: statyczna falsyfikacja first-principles i diffów — bez zapisu plików, bez poleceń powłoki.
    - **`verify` (V2)**: wykonywanie testów/regresji ukierunkowane na drzewo robocze konkretnego workera (`target_member_id`) — blokuje modyfikacje plików biznesowych we wszystkich trzech CLI i wykonuje migawki `HEAD` + `git status` przed i po uruchomieniu w celu wykrycia zanieczyszczenia przestrzeni roboczej.
  - **Czterostanowe werdykty i wyłącznik awaryjny po 3 rundach**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` oraz `APPROVE`. Osiągnięcie 3 odrębnych rund `ACCEPT_FIX` na tym samym etapie automatycznie przełącza rój w stan `HALTED` i blokuje wszelkie dalsze zlecenia.
  - **Egzekwowanie przez Stop-Hook**: `hooks/stop-audit-check.mjs` zapobiega przedwczesnemu zakończeniu, gdy brakuje `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, czystej integracji drzewa roboczego lub `swarm_finish`.
- **Izolowane równoległe drzewa robocze Git (`git worktree`)**
  - Każdy worker `write` działa we własnej kopii roboczej `.x-swarm/wt/<swarm_id>/<member_id>` na gałęzi `x-swarm/<swarm_id>/<member_id>`, zapobiegając kolizjom plików podczas równoległego wykonywania zadań.
  - `swarm_finish` weryfikuje oba zatwierdzenia audytu, czysty stan drzewa roboczego oraz integrację przez `git merge` / równoważne `git cherry-pick` przed usunięciem drzew roboczych i oznaczeniem `COMPLETED`.
- **Oczekiwanie w bezczynności bez tokenów i wznawianie sesji przez `@mention`**
  - Procesy potomne agentów kończą działanie natychmiast po każdej turze (0 tokenów w bezczynności, brak stale działających pętli demona).
  - Wznawia dokładnie te same wcześniejsze konwersacje poprzez `agy --conversation`, `claude --resume` oraz `codex exec resume`.
  - Publiczne wiadomości na tablicy parsują wzmianki `@member_id` (ignorując adresy e-mail i wzmianki o samym sobie) i mogą automatycznie wybudzać oraz wznawiać wskazanych członków poprzez edytor Sidecar, `swarm_dispatch(wake_mentions=true)` lub `swarm_wake_mentions`, z ograniczeniem liczby skoków (hop limits) i zabezpieczeniami tylko do odczytu w `PRE_AUDIT`.
- **Strumieniowanie aktywności na żywo i natywna tablica Sidecar**
  - Parser strumieniowy czasu rzeczywistego (`src/drivers/activity.ts`) wyodrębnia akcje narzędzi na żywo (`Reading`, `Editing`, `Running`, `Searching`) oraz fragmenty rozumowania ze strumieni `agy`, `claude` i `codex`.
  - Natywnie stylizowany Sidecar UI bez bundlera z 6 zakładkami: **Overview** (pikselowa wizualizacja roju, śledzenie etapów, wyłącznik audytu), **Board** (wyszukiwanie, filtry, porównanie ślepych szkiców, werdykty, edytor `@mention`), **Members** (edycja składu na żywo, synchronizacja lokalnego katalogu, uruchamianie coordinatora), **Graph** (topologia + odtwarzanie osi czasu krok po kroku), **Diff** (commity na żywo per worktree i diffy z kolorowaniem składni) oraz **Raw** (segmentowana migawka SQLite tylko do odczytu).

---

## Architektura

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Przegląd architektury X-Swarm" width="100%" />
</p>

## Podgląd tablicy Sidecar

Natywnie osadzona w pomocniczym panelu bocznym Antigravity (`AUX_PANE`) z aktualizacjami SSE na żywo, statusem roju w stylu pixel-bee i 6 interaktywnymi widokami (kliknij dowolny obraz, aby wyświetlić pełną rozdzielczość 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Zakładka Overview" width="100%" /><br/>
      <strong>Overview · Etapy i Aktywność na żywo</strong><br/>
      <sub>Stepper faz, telemetria narzędzi w strumieniu, wątki robocze i bramki audytu</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Zakładka Board" width="100%" /><br/>
      <strong>Board · Ślepe szkice i Werdykty</strong><br/>
      <sub>Atomowe porównanie po odkryciu, routing <code>@mention</code> i orzeczenia red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Zakładka Members" width="100%" /><br/>
      <strong>Members · Skład Multi-Vendor</strong><br/>
      <sub>Tryby <code>write</code> / <code>readonly</code> / <code>verify</code>, izolowane worktree i sesje na żywo</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Lokalny katalog i domyślne ustawienia ról" width="100%" /><br/>
      <strong>Catalog · Lokalne Auto-wykrywanie</strong><br/>
      <sub>Automatyczne sondowanie konfiguracji <code>agy</code> / <code>claude</code> / <code>codex</code> z dopasowaniem effort per model</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph Hive i Replay" width="100%" /><br/>
      <strong>Graph · Topologia Hive i Replay</strong><br/>
      <sub>Widoki Hive / Mentions, powiązania werdyktów i suwak osi czasu krok po kroku</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Śledzenie Diff Worktree" width="100%" /><br/>
      <strong>Diff · Śledzenie Worktree na żywo</strong><br/>
      <sub>Historia commitów per gałąź, statystyki +/- i zunifikowane diffy z kolorowaniem składni</sub>
    </td>
  </tr>
</table>

---

## Etapy i bramki przepływu pracy

| Etap | Cel | Bramka / Gwarancja |
|---|---|---|
| **1. `DESIGN_BLIND`** | Równoległe, niezależne propozycje od workerów różnych dostawców | Szkice pozostają zablokowane w SQLite (`blind_locked = 1`), dopóki każdy oczekiwany członek nie prześle propozycji; atomowe `blind_reveal` odblokowuje wszystkie szkice jednocześnie. |
| **2. `PRE_AUDIT`** | Kontradyktoryjny przegląd planu przed napisaniem jakiegokolwiek kodu biznesowego | Coordinator rejestruje indywidualne decyzje `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Zlecenia zapisu pozostają zablokowane do czasu wydania `PRE_AUDIT APPROVE` przez coordinatora. |
| **3. `EXECUTION`** | Równoległe kodowanie w izolowanych drzewach roboczych Git | Jedno drzewo robocze na workera z prawem zapisu (`.x-swarm/wt/<swarm_id>/<member_id>`). Uwagi użytkownika są przekazywane dosłownie przez `swarm_resume_feedback` z użyciem zapisanego `session_id`. |
| **4. `FINAL_AUDIT`** | Rzeczywista inspekcja diffów (`V1`) + testy regresyjne w docelowym worktree (`V2`) | Weryfikatory sprawdzają `get_worktree_diff` i/lub uruchamiają testy w trybie `verify` (`target_member_id`). Wymaga `FINAL_AUDIT APPROVE` od coordinatora ściśle po `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick do gałęzi docelowej, uruchomienie regresji, sprzątanie | `swarm_finish` weryfikuje integrację gałęzi i czyste kopie robocze przed usunięciem worktree i gałęzi. Każdy etap osiągający 3 odrębne rundy `ACCEPT_FIX` zatrzymuje się (`HALTED`), oczekując na interwencję człowieka. |

---

## Wymagania wstępne

- **Node.js 24+** (przetestowano na Node `v25.9.0`; wykorzystuje wbudowane usuwanie typów TypeScript oraz `node:sqlite`)
- **Git** (z obsługą `git worktree`)
- **Antigravity** (aplikacja desktopowa i/lub CLI `agy`)
- Lokalne narzędzia CLI zainstalowane i uwierzytelnione dla dostawców, których chcesz orkiestrować:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Instalacja i deinstalacja

### Instalacja jednowierszowa (Zalecana, zero zależności uruchomieniowych)

Nie wymaga ręcznego klonowania ani `npm install` — zainstaluj bezpośrednio za pomocą oficjalnego polecenia wtyczek Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Zweryfikuj instalację:

```bash
agy plugin list
```

> X-Swarm zawiera minimalne, czyste moduły pomocnicze ESM bez zależności przechodnich (`src/vendor/`, zobacz [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), dzięki czemu `/xswarm`, serwer MCP Coordinatora, Stop hook oraz natywna tablica Sidecar działają od razu po instalacji.

### Aktualizacja wtyczki

```bash
# Uruchom ponownie polecenie instalacji, aby automatycznie zaktualizować wtyczkę
agy plugin install https://github.com/Apparux/x-swarm

# Lub pobierz zmiany przyrostowo (szybciej)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Instalacja ze źródeł lokalnych (Dla programistów)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Zależności deweloperskie zainstaluj tylko wtedy, gdy uruchamiasz `npm run typecheck` lub `npm test`:

```bash
npm install
```

Pozostałe opcje lokalnego montowania:

```bash
# Instalacja w zakresie obszaru roboczego (workspace)
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Tryb dowiązania symbolicznego (uwaga: niektóre wersje agy mogą pomijać symlinki między różnymi katalogami głównymi; zalecany domyślny tryb sync)
node scripts/install-plugin.mjs --mode symlink
```

### Całkowita deinstalacja

#### 1. Odinstaluj wtyczkę

```bash
# Jeśli zainstalowano przez `agy plugin install`:
agy plugin uninstall x-swarm

# Jeśli zamontowano ze źródeł lokalnych przez `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Dodaj `--scope workspace --target /path/to/your-repo` dla montowań w obszarze roboczym)
```

> Możesz także wyłączyć lub odinstalować **X-Swarm** bezpośrednio z panelu **Plugins / Customizations** w aplikacji desktopowej Antigravity.

#### 2. (Opcjonalnie) Usuń trwałe lokalne ustawienia domyślne i pamięć podręczną modeli

```bash
# Usuń zapisane globalne ustawienia domyślne ról (defaults.json) oraz pamięć podręczną odkrywania modeli agy
rm -rf ~/.gemini/config/x-swarm

# Usuń starszy zduplikowany skill skrótu, jeśli pozostał ze starszych wersji
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Opcjonalnie) Wyczyść stan roju, worktree i gałęzie na poziomie projektu

> ⚠️ **Ostrzeżenie**: Przed czyszczeniem upewnij się, że wszystkie pożądane zmiany z gałęzi workerów zostały scalone.

```bash
cd /path/to/your-git-repo

# Usuń wszelkie pozostałe worktree x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Usuń pozostałe gałęzie x-swarm/* (działa zarówno na macOS, jak i Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Usuń lokalną bazę danych tablicy, plan i katalog uruchomieniowy
rm -rf .x-swarm
```

#### 4. Zweryfikuj czyste usunięcie

```bash
agy plugin list --json   # Potwierdź, że x-swarm nie znajduje się już na liście
```

---

## Użycie

### 1. Uruchomienie roju w Antigravity

W dowolnym czacie repozytorium Git wewnątrz Antigravity wywołaj jawnie:

```text
/xswarm <opisz swoje zadanie i kryteria akceptacji>
```

> **Ochrona limitów (Quota Protection)**: X-Swarm nigdy nie inicjalizuje się samoczynnie ani nie uruchamia zewnętrznych narzędzi CLI podczas zwykłych rozmów. Narzędzia aktywują się wyłącznie po jawnym wywołaniu `/xswarm` (lub `/x-swarm:xswarm`), albo gdy repozytorium ma już `ACTIVE` rój w `.x-swarm/board.db`.

### 2. Konfiguracja ustawień domyślnych lub własnych składów

- **Dynamiczny skład (Domyślnie)**: Otwórz panel Sidecar **X-Swarm** → zakładkę **Members**, aby przejrzeć lokalnie wykryte modele i skonfigurować domyślnego Coordinatora, między­dostawczą pulę rotacji Workerów oraz strategię Weryfikatorów. Ustawienia zapisują się w `~/.gemini/config/x-swarm/defaults.json`.
- **Deklaratywny `roster.yaml`**: Umieść plik `.x-swarm/roster.yaml` (lub `roster.yaml`) w katalogu głównym repozytorium albo przekaż `preset_path` (np. `presets/full-roster.yaml`) do `swarm_init`.

Przykład ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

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

### 3. Uruchomienie dowolnego dostawcy jako Coordinator przez CLI

Uruchom samodzielną turę Coordinatora za pomocą `claude`, `codex` lub `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Popularne flagi: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Wybudzanie i wznawianie agentów przez `@mention`

- **Z tablicy Sidecar**: Kliknij **Post (发帖)** w zakładce **Board**, kliknij tagi `@member` lub wpisz `@worker_a ...`, pozostaw zaznaczone **Auto-wake** i wyślij. Wskazani bezczynni agenci wybudzą się natychmiast z zapisanym `session_id` i zakończą pracę po ukończeniu zadania.
- **Między agentami**: Przekaż `wake_mentions: true` w `swarm_dispatch` albo wywołaj ręcznie `swarm_wake_mentions(event_id)` z poziomu coordinatora.

### 5. Samodzielny podgląd Sidecar

Możesz także uruchomić interfejs WWW Sidecar poza Antigravity do debugowania:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Struktura projektu

```text
x-swarm/
├── plugin.json                  # Manifest wtyczki Antigravity (v0.10.0)
├── mcp_config.json              # Definicja serwera MCP Coordinatora
├── hooks.json                   # Rejestracja Stop-hooka
├── assets/
│   ├── logo.svg                 # Ikona wtyczki
│   ├── architecture.jpg         # Diagram przeglądu architektury
│   └── screenshots/             # Zrzuty ekranu paneli Sidecar UI
├── skills/xswarm/SKILL.md       # Instrukcje przepływu pracy Coordinatora dla /xswarm
├── rules/gatekeeper.md          # Reguły audytu first-principles i gatekeepingu
├── hooks/stop-audit-check.mjs   # Stop-hook weryfikacji audytu i ukończenia worktree
├── presets/                     # Wbudowane presety YAML (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifest AUX_PANE panelu Sidecar
├── scripts/
│   ├── install-plugin.mjs       # Bezpieczny instalator sync/symlink (globalny i workspace)
│   └── smoke-test.ts            # Test dymny end-to-end na żywo dla 3 dostawców CLI
├── src/
│   ├── db/                      # Schemat SQLite WAL i transakcje tablicy
│   ├── drivers/                 # Sterowniki agy, claude, codex, odkrywanie katalogu i parser aktywności na żywo
│   ├── mcp/                     # Zunifikowany serwer MCP stdio dla członków i coordinatora oraz schematy narzędzi
│   ├── orchestrator/            # Runner, izolacja worktree, domyślne ustawienia ról, loader presetów, CLI coordinatora
│   ├── sidecar/                 # Serwer HTTP/SSE, migawki tylko do odczytu, API diff i web UI bez budowania
│   └── vendor/                  # Minimalne wbudowane czyste środowisko ESM (zod / yaml) do użycia bez instalacji
├── tests/                       # Natywny zestaw testów Node (79 testów jednostkowych i integracyjnych)
└── docs/                        # Specyfikacje kamieni milowych i notatki implementacyjne (M1–M3)
```

---

## Rozwój i weryfikacja

```bash
# Sprawdzanie typów za pomocą TypeScript
npm run typecheck

# Uruchomienie pełnego zestawu testów jednostkowych i integracyjnych offline (79 testów, prawdziwy Git + SQLite WAL + MCP + instalacja zero-dep + HTTP/SSE)
npm test

# Ścisła walidacja manifestu wtyczki Antigravity
agy plugin validate . --strict --json

# Opcjonalnie: uruchomienie testu dymnego cross-vendor na żywo (wywołuje prawdziwe CLI agy / claude / codex)
npm run smoke
```

## Bezpieczeństwo i granice ochrony

- **Sidecar wyłącznie na pętli zwrotnej (loopback)**: wiąże się ściśle z `127.0.0.1`, weryfikuje nagłówki `Host`/`Origin` pętli zwrotnej, wymusza `X-Sidecar-Token` na wszystkich mutujących trasach `POST`, ogranicza rozmiar żądań i dostarcza rygorystyczną politykę CSP bez żadnych ujść `innerHTML`.
- **Brak wycieków poświadczeń**: lokalne wykrywanie katalogu odczytuje wyłącznie pola modeli i poziomów effort znajdujące się na białej liście i nigdy nie wyodrębnia ani nie ujawnia kluczy API, tokenów uwierzytelniających ani niestandardowych bazowych adresów URL.
- **Bezpieczny dostęp do systemu plików**: odczyt plików odporny na dowiązania symboliczne (`O_NOFOLLOW`, `nlink === 1`), ścisłe ograniczenie ścieżek drzew roboczych do `.x-swarm/wt/` oraz inspekcja SQLite tylko do odczytu z `immutable=1`, gdy nie istnieje aktywny plik WAL.
- **Nieniszczące sprzątanie**: `swarm_finish` odmawia usunięcia zanieczyszczonych lub niescalonych drzew roboczych; usunięcie worktree następuje dopiero po zweryfikowaniu integracji przez merge lub równoważny łatce cherry-pick.
