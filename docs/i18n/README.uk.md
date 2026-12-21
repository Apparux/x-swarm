<p align="center">
  <img src="../../assets/logo.svg" alt="Логотип X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Крос-вендорний плагін оркестрації мультиагентних роїв для Antigravity</strong><br/>
  Сліпе проєктування · Змагальний red-team аудит · Ізольовані Git worktree · Нативна дошка Sidecar · Нульові витрати токенів у простої
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <strong>Українська</strong> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Огляд

**X-Swarm** (`v0.10.0`) — це плагін для [Antigravity](https://antigravity.google) з нативним інтерфейсом Sidecar UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), що оркеструє крос-вендорних агентів кодування (**Antigravity CLI `agy`**, **Claude Code `claude`** та **Codex CLI `codex`**) поверх спільної append-only дошки повідомлень на базі SQLite WAL і єдиного stdio MCP-сервера.

Кожну роль — **Coordinator**, **Workers** та **Verifiers** — можна вільно призначати або гаряче замінювати між вендорами завдяки автовиявленню можливостей локальних CLI, суворим шлюзам аудиту з перших принципів, ізольованим Git worktree та пробудженню з відновленням сесії через `@mention`.

## Ключові можливості

- **Крос-вендорний склад із гарячою заміною (`agy` / `claude` / `codex`)**
  - Динамічно створюйте іменованих воркерів і верифікаторів за вимогою (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) із пулом крос-вендорної ротації воркерів або завантажуйте декларативні YAML-ростери (`.x-swarm/roster.yaml`, `roster.yaml` або `presets/full-roster.yaml`).
  - Змінюйте вендора, модель або рівень зусиль міркування (reasoning effort) будь-якого вільного учасника наживо через MCP або Sidecar UI (перемикання в межах одного вендора зберігає `session_id`; крос-вендорне перемикання коректно скидає стан сесії та несумісні налаштування зусиль).
  - Запускайте будь-якого вендора (`agy`, `claude` або `codex`) у ролі **Coordinator** через автономний CLI-раннер (`npm run coordinate`) або безпосередньо з вкладки `Members` у Sidecar.
- **Автовиявлення локальних CLI та зіставлення зусиль міркування для кожної моделі**
  - Автоматично опитує локальні конфігурації без жорстко прописаних застарілих моделей і без розкриття облікових даних:
    - **`agy`**: читає `~/.gemini/antigravity-cli/settings.json` + `agy models` (кешується з фоновим оновленням у режимі single-flight), групуючи варіанти з вбудованим рівнем зусиль за сімействами (наприклад, `gemini-4-neon-*`) і вимикаючи керування зусиллями для нерівневих моделей (наприклад, варіантів Orchestrator).
    - **`claude`**: вибірка виключно за білим списком із `~/.claude/settings.json` (`model`, зіставлення аліасів `ANTHROPIC_DEFAULT_*_MODEL` та `effortLevel` для кожної моделі), суворо обмежена підтримуваними Claude рівнями (`low`–`max`, ніколи `none`). Ніколи не читає й не передає назовні токени чи base URL.
    - **`codex`**: читає `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, точно зіставляючи `supported_reasoning_levels` для кожної моделі (включно з `ultra` та `persistent`, де це підтримується).
  - Вбудовані значення за замовчуванням залишають модель і рівень зусиль незаданими (`null`), щоб кожен драйвер безшовно наслідував вашу локальну конфігурацію CLI, якщо їх не перевизначено явно.
- **Сліпе проєктування та змагальний аудит**
  - **Сліпа ізоляція на рівні SQL** (`DESIGN_BLIND`): воркери подають чернетки через `blind_submit` (`blind_locked = 1`), невидимі для колег, доки всі очікувані учасники не надішлють свої пропозиції й координатор не запустить атомарний `blind_reveal`.
  - **Дворежимні верифікатори**:
    - **`readonly` (V1)**: статична фальсифікація з перших принципів та перевірка diff — без запису файлів і без shell-команд.
    - **`verify` (V2)**: запуск тестів і регресій на цільовому worktree конкретного воркера (`target_member_id`) — блокує зміни бізнес-файлів в усіх трьох CLI та знімає знімок `HEAD` + `git status` до й після виконання для виявлення забруднення робочої області.
  - **Чотиристанові вердикти та запобіжник на 3 раунди**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` та `APPROVE`. Досягнення 3 окремих раундів `ACCEPT_FIX` на одному етапі автоматично переводить рій у стан `HALTED` і блокує всі подальші відправлення завдань.
  - **Примусовий контроль через Stop-Hook**: `hooks/stop-audit-check.mjs` запобігає передчасному завершенню роботи за відсутності `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, чистої інтеграції worktree або виклику `swarm_finish`.
- **Ізольовані паралельні Git worktree**
  - Кожен воркер у режимі `write` працює у власній копії `.x-swarm/wt/<swarm_id>/<member_id>` на гілці `x-swarm/<swarm_id>/<member_id>`, що запобігає колізіям файлів під час паралельного виконання.
  - `swarm_finish` перевіряє обидва схвалення аудиту, чистий стан worktree та інтеграцію через `git merge` / еквівалентний `git cherry-pick` перед видаленням worktree і переведенням у `COMPLETED`.
- **Нульові витрати токенів у простої та відновлення сесій за `@mention`**
  - Дочірні процеси агентів завершуються одразу після кожного ходу (0 токенів у простої, без довгоживучих фонових циклів).
  - Точно продовжує попередні діалоги через `agy --conversation`, `claude --resume` та `codex exec resume`.
  - Публічні повідомлення на дошці розпізнають згадки `@member_id` (ігноруючи email-адреси та самозгадки) й можуть автоматично пробуджувати та відновлювати згаданих учасників через редактор Sidecar, `swarm_dispatch(wake_mentions=true)` або `swarm_wake_mentions`, з обмеженням глибини переходів (hop limits) та захистом режиму лише читання на етапі `PRE_AUDIT`.
- **Потокова трансляція активності та нативна дошка Sidecar**
  - Потоковий парсер у реальному часі (`src/drivers/activity.ts`) витягує поточні дії інструментів (`Reading`, `Editing`, `Running`, `Searching`) та фрагменти міркувань із потоків `agy`, `claude` і `codex`.
  - Інтерфейс Sidecar UI без збирача у нативному стилі з 6 вкладками: **Overview** (піксельна візуалізація рою, трекер етапів, запобіжник аудиту), **Board** (пошук, фільтри, порівняння сліпих чернеток, вердикти, редактор `@mention`), **Members** (живе редагування складу, синхронізація локального каталогу, запуск координатора), **Graph** (топологія + покрокове відтворення таймлайну), **Diff** (коміти по кожному worktree наживо та diff із підсвічуванням синтаксису) і **Raw** (сегментований read-only знімок SQLite).

---

## Архітектура

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Огляд архітектури X-Swarm" width="100%" />
</p>

## Попередній перегляд дошки Sidecar

Нативно вбудована у допоміжну бічну панель Antigravity (`AUX_PANE`) із живими оновленнями через SSE, статусом рою з піксельними бджолами та 6 інтерактивними представленнями (натисніть будь-яке зображення для повної роздільної здатності 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Вкладка Overview" width="100%" /><br/>
      <strong>Overview · Етапи та жива активність</strong><br/>
      <sub>Покроковий індикатор фаз, потокова телеметрія інструментів, робочі потоки та шлюзи аудиту</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Вкладка Board" width="100%" /><br/>
      <strong>Board · Сліпі чернетки та вердикти</strong><br/>
      <sub>Атомарне розкриття сліпих пропозицій, маршрутизація <code>@mention</code> та рішення red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Вкладка Members" width="100%" /><br/>
      <strong>Members · Мультивендорний склад</strong><br/>
      <sub>Режими <code>write</code> / <code>readonly</code> / <code>verify</code>, ізольовані worktree та живі сесії</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Локальний каталог і стандартні налаштування ролей" width="100%" /><br/>
      <strong>Catalog · Локальне автовиявлення</strong><br/>
      <sub>Автоопитування конфігурацій <code>agy</code> / <code>claude</code> / <code>codex</code> із зіставленням зусиль для кожної моделі</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Топологія рою та відтворення" width="100%" /><br/>
      <strong>Graph · Топологія рою та відтворення</strong><br/>
      <sub>Подання Hive / Mentions, зв’язки вердиктів і покроковий повзунок таймлайну</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Трекер diff по worktree" width="100%" /><br/>
      <strong>Diff · Живий трекер Worktree</strong><br/>
      <sub>Історія комітів за гілками, статистика +/- та unified diff із підсвічуванням синтаксису</sub>
    </td>
  </tr>
</table>

---

## Етапи робочого процесу та шлюзи

| Етап | Призначення | Шлюз / Гарантія |
|---|---|---|
| **1. `DESIGN_BLIND`** | Паралельні незалежні пропозиції від воркерів різних вендорів | Чернетки зберігаються в SQLite з `blind_locked = 1`, доки кожен очікуваний учасник не подасть свою пропозицію; атомарний `blind_reveal` розблоковує всі чернетки водночас. |
| **2. `PRE_AUDIT`** | Змагальна перевірка плану до написання будь-якого бізнес-коду | Координатор фіксує індивідуальні рішення `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Відправлення завдань у режимі `write` заблоковано, доки координатор не видасть `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Паралельне програмування в ізольованих Git worktree | По одному worktree на кожного воркера в режимі `write` (`.x-swarm/wt/<swarm_id>/<member_id>`). Відгук користувача передається дослівно через `swarm_resume_feedback` із використанням збереженого `session_id`. |
| **4. `FINAL_AUDIT`** | Інспекція реального diff (`V1`) + тестування регресій у цільовому worktree (`V2`) | Верифікатори перевіряють `get_worktree_diff` та/або запускають тести в режимі `verify` (`target_member_id`). Потрібен `FINAL_AUDIT APPROVE` від координатора суворо після `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick у цільову гілку, прогін регресії, очищення | `swarm_finish` перевіряє інтеграцію гілок і чистоту робочих копій перед видаленням worktree/гілок. Будь-який етап, що досягає 3 окремих раундів `ACCEPT_FIX`, зупиняється (`HALTED`) для втручання людини. |

---

## Передумови

- **Node.js 24+** (протестовано на Node `v25.9.0`; використовує вбудований TypeScript stripping та `node:sqlite`)
- **Git** (із підтримкою `git worktree`)
- **Antigravity** (десктопний застосунок та/або `agy` CLI)
- Встановлені та авторизовані локальні CLI для вендорів, яких ви плануєте оркеструвати:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Встановлення та видалення

### Встановлення однією командою (рекомендовано, без залежностей часу виконання)

Ручне клонування або `npm install` не потрібні — встановлюйте напряму через офіційну команду плагінів Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Перевірка встановлення:

```bash
agy plugin list
```

> X-Swarm постачається з мінімальними чистими ESM-хелперами часу виконання без транзитивних залежностей (`src/vendor/`, див. [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), тож `/xswarm`, MCP-сервер координатора, Stop-hook і нативна дошка Sidecar працюють одразу «з коробки».

### Оновлення плагіна

```bash
# Повторний запуск інсталяції автоматично оновить наявний плагін
agy plugin install https://github.com/Apparux/x-swarm

# Або виконайте інкрементальний pull (швидше)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Локальне встановлення з вихідного коду (для розробки)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Встановлюйте dev-залежності лише для запуску `npm run typecheck` або `npm test`:

```bash
npm install
```

Інші варіанти локального підключення:

```bash
# Встановлення в межах робочого простору (workspace)
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Режим символічних посилань (примітка: деякі версії agy можуть пропускати міжкореневі symlink; надавайте перевагу стандартному режиму sync)
node scripts/install-plugin.mjs --mode symlink
```

### Повне видалення

#### 1. Видалення плагіна

```bash
# Якщо встановлено через `agy plugin install`:
agy plugin uninstall x-swarm

# Якщо підключено з локального вихідного коду через `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Додайте `--scope workspace --target /path/to/your-repo` для підключень рівня workspace)
```

> Ви також можете вимкнути або видалити **X-Swarm** безпосередньо на панелі **Plugins / Customizations** у десктопному застосунку Antigravity.

#### 2. (Опціонально) Видалення постійних локальних налаштувань за замовчуванням і кешу моделей

```bash
# Видалити збережені глобальні налаштування ролей (defaults.json) і кеш виявлення моделей agy
rm -rf ~/.gemini/config/x-swarm

# Видалити застарілий дублікат швидкої навички (skill), якщо він залишився від попередніх версій
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Опціонально) Очищення стану рою, worktree та гілок на рівні проєкту

> ⚠️ **Попередження**: перед очищенням переконайтеся, що всі потрібні зміни з гілок воркерів уже злито (merged).

```bash
cd /path/to/your-git-repo

# Видалити залишкові worktree x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Видалити залишкові гілки x-swarm/* (працює як на macOS, так і на Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Видалити локальну базу даних дошки, план і директорію середовища виконання
rm -rf .x-swarm
```

#### 4. Перевірка чистого видалення

```bash
agy plugin list --json   # Переконайтеся, що x-swarm більше немає у списку
```

---

## Використання

### 1. Запуск рою всередині Antigravity

У будь-якому чаті Git-репозиторію в Antigravity явно викличте:

```text
/xswarm <опишіть ваше завдання та критерії прийняття>
```

> **Захист квот**: X-Swarm ніколи не самоініціалізується й не запускає зовнішні CLI під час звичайних чатів. Інструменти активуються лише тоді, коли ви явно запускаєте `/xswarm` (або `/x-swarm:xswarm`), або коли в репозиторії вже є рій зі статусом `ACTIVE` у `.x-swarm/board.db`.

### 2. Налаштування параметрів за замовчуванням або власних складів

- **Динамічний склад (за замовчуванням)**: відкрийте **X-Swarm** Sidecar → вкладка **Members**, щоб переглянути локально виявлені моделі й налаштувати Coordinator за замовчуванням, крос-вендорний пул ротації Worker та стратегію Verifier. Налаштування зберігаються у `~/.gemini/config/x-swarm/defaults.json`.
- **Декларативний `roster.yaml`**: розмістіть `.x-swarm/roster.yaml` (або `roster.yaml`) у корені репозиторію або передайте `preset_path` (наприклад, `presets/full-roster.yaml`) до `swarm_init`.

Приклад ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = наслідувати локальне налаштування CLI за замовчуванням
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

### 3. Запуск будь-якого вендора в ролі Coordinator через CLI

Запустіть автономний хід Coordinator за допомогою `claude`, `codex` або `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Поширені прапорці: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Пробудження та відновлення агентів за допомогою `@mention`

- **З дошки Sidecar**: натисніть **Post (发帖)** на вкладці **Board**, виберіть теги `@member` або введіть `@worker_a ...`, залиште позначеним **Auto-wake** і надішліть. Згадані вільні агенти миттєво прокинуться зі своїм збереженим `session_id` і завершать роботу після виконання.
- **Між агентами**: передайте `wake_mentions: true` у `swarm_dispatch` або вручну викличте `swarm_wake_mentions(event_id)` від імені координатора.

### 5. Автономний попередній перегляд Sidecar

Ви також можете запустити веб-інтерфейс Sidecar поза Antigravity для налагодження:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Структура проєкту

```text
x-swarm/
├── plugin.json                  # Маніфест плагіна Antigravity (v0.10.0)
├── mcp_config.json              # Конфігурація MCP-сервера координатора
├── hooks.json                   # Реєстрація Stop-hook
├── assets/
│   ├── logo.svg                 # Іконка плагіна
│   ├── architecture.jpg         # Оглядова схема архітектури
│   └── screenshots/             # Скриншоти панелей Sidecar UI
├── skills/xswarm/SKILL.md       # Інструкції робочого процесу координатора /xswarm
├── rules/gatekeeper.md          # Правила аудиту з перших принципів і gatekeeper
├── hooks/stop-audit-check.mjs   # Stop-hook перевірки аудиту та завершення worktree
├── presets/                     # Вбудовані YAML-пресети (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Маніфест Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # Безпечний інсталятор sync/symlink для global та workspace
│   └── smoke-test.ts            # Живий наскрізний smoke-тест для 3 вендорів CLI
├── src/
│   ├── db/                      # Схема SQLite WAL і транзакції дошки
│   ├── drivers/                 # Драйвери agy, claude, codex, виявлення каталогу та парсер живої активності
│   ├── mcp/                     # Єдиний stdio MCP-сервер учасників і координатора та схеми інструментів
│   ├── orchestrator/            # Раннер, ізоляція worktree, налаштування ролей, завантажувач пресетів, CLI координатора
│   ├── sidecar/                 # HTTP/SSE-сервер, read-only знімки, API diff і вебінтерфейс без збірки
│   └── vendor/                  # Мінімальне вбудоване чисте ESM-середовище (zod / yaml) для роботи без встановлення залежностей
├── tests/                       # Нативний набір тестів Node (79 модульних та інтеграційних тестів)
└── docs/                        # Специфікації етапів і нотатки з реалізації (M1–M3)
```

---

## Розробка та перевірка

```bash
# Перевірка типів за допомогою TypeScript
npm run typecheck

# Запуск повного офлайн-набору модульних та інтеграційних тестів (79 тестів: реальний Git + SQLite WAL + MCP + встановлення без залежностей + HTTP/SSE)
npm test

# Сувора валідація маніфеста плагіна Antigravity
agy plugin validate . --strict --json

# Опціонально: запуск живого крос-вендорного smoke-тесту (викликає реальні CLI agy / claude / codex)
npm run smoke
```

## Межі безпеки та надійності

- **Sidecar лише на loopback**: прив’язується суворо до `127.0.0.1`, перевіряє заголовки `Host`/`Origin` на належність до loopback, вимагає `X-Sidecar-Token` на всіх змінювальних `POST`-маршрутах, обмежує розмір запитів і постачається із суворою CSP без жодного `innerHTML`-сховища (sink).
- **Жодного витоку облікових даних**: локальне виявлення каталогу читає лише дозволені поля моделей і рівнів зусиль та ніколи не витягує й не розкриває API-ключі, токени автентифікації чи власні base URL.
- **Безпечний доступ до файлової системи**: читання файлів із захистом від символічних посилань (`O_NOFOLLOW`, `nlink === 1`), суворе утримання шляхів worktree всередині `.x-swarm/wt/` та read-only інспекція SQLite з `immutable=1`, коли активного WAL немає.
- **Недеструктивне очищення**: `swarm_finish` відмовляється видаляти брудні або незлиті worktree; видалення worktree виконується лише після перевірки merge або еквівалентної за патчем інтеграції cherry-pick.
