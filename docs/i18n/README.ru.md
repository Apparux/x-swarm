<p align="center">
  <img src="../../assets/logo.svg" alt="Логотип X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Кросс-вендорный плагин оркестрации мультиагентных роёв для Antigravity</strong><br/>
  Слепое проектирование · Состязательный red-team аудит · Изолированные Git worktree · Нативная доска Sidecar · Нулевой расход токенов в простое
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <strong>Русский</strong> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Обзор

**X-Swarm** (`v0.10.0`) — это плагин для [Antigravity](https://antigravity.google) с нативным интерфейсом Sidecar UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), который оркестрирует кросс-вендорных агентов разработки (**Antigravity CLI `agy`**, **Claude Code `claude`** и **Codex CLI `codex`**) поверх общей append-only доски сообщений на SQLite WAL и единого stdio MCP-сервера.

Любую роль — **Coordinator**, **Workers** и **Verifiers** — можно свободно назначать и переключать на лету между вендорами благодаря автообнаружению локальных возможностей CLI, строгим шлюзам аудита от первых принципов, изолированным Git worktree и пробуждению с восстановлением сессии по `@mention`.

## Ключевые возможности

- **Кросс-вендорный состав с горячей заменой (`agy` / `claude` / `codex`)**
  - Динамически создавайте именованных воркеров и верификаторов по требованию (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) с пулом кросс-вендорной ротации воркеров либо загружайте декларативные YAML-составы (`.x-swarm/roster.yaml`, `roster.yaml` или `presets/full-roster.yaml`).
  - Переключайте вендора, модель или уровень усилий рассуждения (reasoning effort) любого простаивающего участника в реальном времени через MCP или Sidecar UI (переключение в рамках одного вендора сохраняет `session_id`; кросс-вендорное переключение корректно сбрасывает состояние сессии и несовместимые настройки усилий).
  - Запускайте любого вендора (`agy`, `claude` или `codex`) в роли **Coordinator** через автономный CLI-раннер (`npm run coordinate`) или прямо со вкладки `Members` в Sidecar.
- **Автообнаружение локальных CLI и сопоставление усилий рассуждения по моделям**
  - Автоматически опрашивает локальные конфигурации без жёстко зашитых устаревших моделей и без раскрытия учётных данных:
    - **`agy`**: читает `~/.gemini/antigravity-cli/settings.json` + `agy models` (с кэшированием и фоновым обновлением в режиме single-flight), группируя варианты со встроенным уровнем усилий по семействам (например, `gemini-4-neon-*`) и отключая выбор усилий для неуровневых моделей (например, вариантов Orchestrator).
    - **`claude`**: извлечение строго по белому списку из `~/.claude/settings.json` (`model`, сопоставление алиасов `ANTHROPIC_DEFAULT_*_MODEL` и `effortLevel` для каждой модели), строго в пределах поддерживаемых Claude уровней (`low`–`max`, никогда `none`). Токены и base URL никогда не читаются и не передаются наружу.
    - **`codex`**: читает `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, точно сопоставляя `supported_reasoning_levels` для каждой модели (включая `ultra` и `persistent`, где они поддерживаются).
  - Встроенные настройки по умолчанию оставляют модель и уровень усилий незаданными (`null`), чтобы каждый драйвер прозрачно наследовал вашу локальную конфигурацию CLI, если они не переопределены явно.
- **Слепое проектирование и состязательный аудит**
  - **Слепая изоляция на уровне SQL** (`DESIGN_BLIND`): воркеры отправляют черновики через `blind_submit` (`blind_locked = 1`), скрытые от коллег до тех пор, пока все ожидаемые участники не отправят свои предложения и координатор не вызовет атомарный `blind_reveal`.
  - **Двухрежимные верификаторы**:
    - **`readonly` (V1)**: статическая фальсификация от первых принципов и проверка diff — без записи файлов и без выполнения shell-команд.
    - **`verify` (V2)**: запуск тестов и регрессий на целевом worktree конкретного воркера (`target_member_id`) — блокирует изменение бизнес-файлов во всех трёх CLI и снимает слепок `HEAD` + `git status` до и после выполнения для выявления загрязнения рабочей области.
  - **Четырёхпозиционные вердикты и предохранитель на 3 раунда**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` и `APPROVE`. Достижение 3 отдельных раундов `ACCEPT_FIX` на одном этапе автоматически переводит рой в состояние `HALTED` и блокирует дальнейшую отправку задач.
  - **Принудительная проверка через Stop-Hook**: `hooks/stop-audit-check.mjs` предотвращает преждевременное завершение работы при отсутствии `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, чистой интеграции worktree или вызова `swarm_finish`.
- **Изолированные параллельные Git worktree**
  - Каждый воркер в режиме `write` работает в собственной копии `.x-swarm/wt/<swarm_id>/<member_id>` на ветке `x-swarm/<swarm_id>/<member_id>`, что исключает конфликты файлов при параллельной разработке.
  - `swarm_finish` проверяет оба одобрения аудита, чистоту состояния worktree и интеграцию через `git merge` / эквивалентный `git cherry-pick` перед удалением worktree и переводом статуса в `COMPLETED`.
- **Нулевой расход токенов в простое и восстановление сессии по `@mention`**
  - Дочерние процессы агентов завершаются сразу после каждого хода (0 токенов в простое, никаких долгоживущих фоновых циклов).
  - Точное продолжение предыдущих диалогов через `agy --conversation`, `claude --resume` и `codex exec resume`.
  - Публичные сообщения на доске распознают упоминания `@member_id` (игнорируя email-адреса и самоупоминания) и могут автоматически пробуждать и возобновлять упомянутых участников через редактор Sidecar, `swarm_dispatch(wake_mentions=true)` или `swarm_wake_mentions` с ограничением глубины переходов (hop limits) и защитой режима только чтения на этапе `PRE_AUDIT`.
- **Потоковая трансляция активности и нативная доска Sidecar**
  - Потоковый парсер в реальном времени (`src/drivers/activity.ts`) извлекает текущие действия инструментов (`Reading`, `Editing`, `Running`, `Searching`) и фрагменты рассуждений из потоков `agy`, `claude` и `codex`.
  - Интерфейс Sidecar UI без сборщика в нативном стиле с 6 вкладками: **Overview** (пиксельная визуализация роя, трекер этапов, предохранитель аудита), **Board** (поиск, фильтры, сравнение слепых черновиков, вердикты, редактор `@mention`), **Members** (живое редактирование состава, синхронизация локального каталога, запуск координатора), **Graph** (топология + пошаговое воспроизведение таймлайна), **Diff** (коммиты по каждому worktree в реальном времени и diff с подсветкой синтаксиса) и **Raw** (сегментированный read-only снимок SQLite).

---

## Архитектура

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Обзор архитектуры X-Swarm" width="100%" />
</p>

## Предпросмотр доски Sidecar

Нативно встроена во вспомогательную боковую панель Antigravity (`AUX_PANE`) с живыми обновлениями через SSE, статусом роя с пиксельными пчёлами и 6 интерактивными представлениями (нажмите на любое изображение для просмотра в полном разрешении 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Вкладка Overview" width="100%" /><br/>
      <strong>Overview · Этапы и живая активность</strong><br/>
      <sub>Пошаговый индикатор фаз, потоковая телеметрия инструментов, рабочие потоки и шлюзы аудита</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Вкладка Board" width="100%" /><br/>
      <strong>Board · Слепые черновики и вердикты</strong><br/>
      <sub>Атомарное раскрытие слепых предложений, маршрутизация <code>@mention</code> и решения red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Вкладка Members" width="100%" /><br/>
      <strong>Members · Мультивендорный состав</strong><br/>
      <sub>Режимы <code>write</code> / <code>readonly</code> / <code>verify</code>, изолированные worktree и живые сессии</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Локальный каталог и настройки ролей по умолчанию" width="100%" /><br/>
      <strong>Catalog · Локальное автообнаружение</strong><br/>
      <sub>Автоопрос конфигураций <code>agy</code> / <code>claude</code> / <code>codex</code> с сопоставлением усилий по моделям</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Топология роя и воспроизведение" width="100%" /><br/>
      <strong>Graph · Топология роя и воспроизведение</strong><br/>
      <sub>Представления Hive / Mentions, связи вердиктов и пошаговая прокрутка таймлайна</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Трекер diff по worktree" width="100%" /><br/>
      <strong>Diff · Живой трекер Worktree</strong><br/>
      <sub>История коммитов по веткам, статистика +/- и unified diff с подсветкой синтаксиса</sub>
    </td>
  </tr>
</table>

---

## Этапы рабочего процесса и шлюзы

| Этап | Назначение | Шлюз / Гарантия |
|---|---|---|
| **1. `DESIGN_BLIND`** | Параллельные независимые предложения от воркеров разных вендоров | Черновики остаются в SQLite с флагом `blind_locked = 1`, пока не отчитаются все ожидаемые участники; атомарный `blind_reveal` раскрывает все черновики одновременно. |
| **2. `PRE_AUDIT`** | Состязательная проверка плана до написания бизнес-кода | Координатор фиксирует отдельные решения `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Задачи в режиме `write` заблокированы, пока координатор не выдаст `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Параллельная разработка в изолированных Git worktree | По одному worktree на каждого воркера в режиме `write` (`.x-swarm/wt/<swarm_id>/<member_id>`). Обратная связь пользователя передаётся дословно через `swarm_resume_feedback` с использованием сохранённого `session_id`. |
| **4. `FINAL_AUDIT`** | Инспекция реального diff (`V1`) + регрессионные тесты в целевом worktree (`V2`) | Верификаторы проверяют `get_worktree_diff` и/или запускают тесты в режиме `verify` (`target_member_id`). Требуется `FINAL_AUDIT APPROVE` от координатора строго после `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick в целевую ветку, прогон регрессии, очистка | `swarm_finish` проверяет интеграцию веток и чистоту рабочих копий перед удалением worktree/веток. Любой этап, достигший 3 отдельных раундов `ACCEPT_FIX`, останавливается (`HALTED`) для вмешательства человека. |

---

## Предварительные требования

- **Node.js 24+** (протестировано на Node `v25.9.0`; использует встроенный TypeScript stripping и `node:sqlite`)
- **Git** (с поддержкой `git worktree`)
- **Antigravity** (десктопное приложение и/или `agy` CLI)
- Установленные и авторизованные локальные CLI для вендоров, которых вы хотите оркестрировать:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Установка и удаление

### Установка одной командой (рекомендуется, без зависимостей времени выполнения)

Ручное клонирование или `npm install` не требуются — установите плагин напрямую через официальную команду Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Проверка установки:

```bash
agy plugin list
```

> X-Swarm поставляется с минимальными чистыми ESM-хелперами времени выполнения без транзитивных зависимостей (`src/vendor/`, см. [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), поэтому `/xswarm`, MCP-сервер координатора, Stop-hook и нативная доска Sidecar работают сразу «из коробки».

### Обновление плагина

```bash
# Повторный запуск установки автоматически обновит существующий плагин
agy plugin install https://github.com/Apparux/x-swarm

# Или выполните инкрементальный pull (быстрее)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Локальная установка из исходников (для разработки)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Устанавливайте dev-зависимости только для запуска `npm run typecheck` или `npm test`:

```bash
npm install
```

Другие варианты локального подключения:

```bash
# Установка в рамках рабочего пространства (workspace)
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Режим символических ссылок (примечание: некоторые версии agy могут пропускать межкорневые symlink; предпочтителен режим sync по умолчанию)
node scripts/install-plugin.mjs --mode symlink
```

### Полное удаление

#### 1. Удаление плагина

```bash
# Если установка выполнялась через `agy plugin install`:
agy plugin uninstall x-swarm

# Если плагин подключён из локальных исходников через `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Добавьте `--scope workspace --target /path/to/your-repo` для установки уровня workspace)
```

> Вы также можете отключить или удалить **X-Swarm** напрямую на панели **Plugins / Customizations** в десктопном приложении Antigravity.

#### 2. (Опционально) Удаление постоянных локальных настроек по умолчанию и кэша моделей

```bash
# Удалить сохранённые глобальные настройки ролей (defaults.json) и кэш обнаружения моделей agy
rm -rf ~/.gemini/config/x-swarm

# Удалить устаревший дубликат быстрого навыка (skill), если он остался от старых версий
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Опционально) Очистка состояния роя, worktree и веток на уровне проекта

> ⚠️ **Предупреждение**: перед очисткой убедитесь, что все нужные изменения из веток воркеров уже слиты (merged).

```bash
cd /path/to/your-git-repo

# Удалить оставшиеся worktree x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Удалить оставшиеся ветки x-swarm/* (работает как на macOS, так и на Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Удалить локальную базу данных доски, план и директорию среды выполнения
rm -rf .x-swarm
```

#### 4. Проверка чистого удаления

```bash
agy plugin list --json   # Убедитесь, что x-swarm больше не числится в списке
```

---

## Использование

### 1. Запуск роя внутри Antigravity

В любом чате Git-репозитория внутри Antigravity явно вызовите:

```text
/xswarm <опишите вашу задачу и критерии приёмки>
```

> **Защита квот**: X-Swarm никогда не инициализируется самостоятельно и не запускает внешние CLI во время обычных чатов. Инструменты активируются только при явном запуске `/xswarm` (или `/x-swarm:xswarm`) либо когда в репозитории уже есть рой в статусе `ACTIVE` в `.x-swarm/board.db`.

### 2. Настройка параметров по умолчанию или пользовательских составов

- **Динамический состав (по умолчанию)**: откройте **X-Swarm** Sidecar → вкладка **Members**, чтобы просмотреть обнаруженные локально модели и настроить Coordinator по умолчанию, кросс-вендорный пул ротации Worker и стратегию Verifier. Настройки сохраняются в `~/.gemini/config/x-swarm/defaults.json`.
- **Декларативный `roster.yaml`**: поместите `.x-swarm/roster.yaml` (или `roster.yaml`) в корень репозитория либо передайте `preset_path` (например, `presets/full-roster.yaml`) в `swarm_init`.

Пример ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = наследовать настройку локального CLI по умолчанию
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

### 3. Запуск любого вендора в роли Coordinator через CLI

Запустите автономный ход Coordinator с помощью `claude`, `codex` или `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Основные флаги: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Пробуждение и возобновление агентов через `@mention`

- **С доски Sidecar**: нажмите **Post (发帖)** на вкладке **Board**, выберите теги `@member` или введите `@worker_a ...`, оставьте отмеченным **Auto-wake** и отправьте. Упомянутые простаивающие агенты мгновенно проснутся со своим сохранённым `session_id` и завершат работу после ответа.
- **Между агентами**: передайте `wake_mentions: true` в `swarm_dispatch` или вручную вызовите `swarm_wake_mentions(event_id)` от имени координатора.

### 5. Автономный предпросмотр Sidecar

Вы также можете запустить веб-интерфейс Sidecar вне Antigravity для отладки:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Структура проекта

```text
x-swarm/
├── plugin.json                  # Манифест плагина Antigravity (v0.10.0)
├── mcp_config.json              # Конфигурация MCP-сервера координатора
├── hooks.json                   # Регистрация Stop-hook
├── assets/
│   ├── logo.svg                 # Иконка плагина
│   ├── architecture.jpg         # Обзорная схема архитектуры
│   └── screenshots/             # Скриншоты панелей Sidecar UI
├── skills/xswarm/SKILL.md       # Инструкции рабочего процесса координатора /xswarm
├── rules/gatekeeper.md          # Правила аудита от первых принципов и gatekeeper
├── hooks/stop-audit-check.mjs   # Stop-hook проверки аудита и завершения worktree
├── presets/                     # Встроенные YAML-пресеты (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Манифест Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # Безопасный установщик sync/symlink для global и workspace
│   └── smoke-test.ts            # Живой сквозной smoke-тест для 3 вендоров CLI
├── src/
│   ├── db/                      # Схема SQLite WAL и транзакции доски
│   ├── drivers/                 # Драйверы agy, claude, codex, поиск каталога и парсер живой активности
│   ├── mcp/                     # Единый stdio MCP-сервер участников и координатора и схемы инструментов
│   ├── orchestrator/            # Раннер, изоляция worktree, настройки ролей, загрузчик пресетов, CLI координатора
│   ├── sidecar/                 # HTTP/SSE-сервер, read-only снимки, API diff и веб-интерфейс без сборки
│   └── vendor/                  # Минимальная встроенная чистая ESM-среда (zod / yaml) для работы без установки зависимостей
├── tests/                       # Нативный набор тестов Node (79 модульных и интеграционных тестов)
└── docs/                        # Спецификации этапов и заметки по реализации (M1–M3)
```

---

## Разработка и проверка

```bash
# Проверка типов TypeScript
npm run typecheck

# Запуск полного офлайн-набора модульных и интеграционных тестов (79 тестов: реальный Git + SQLite WAL + MCP + установка без зависимостей + HTTP/SSE)
npm test

# Строгая валидация манифеста плагина Antigravity
agy plugin validate . --strict --json

# Опционально: запуск живого кросс-вендорного smoke-теста (вызывает реальные CLI agy / claude / codex)
npm run smoke
```

## Границы безопасности и надёжности

- **Sidecar только на loopback**: привязывается строго к `127.0.0.1`, проверяет заголовки `Host`/`Origin` на принадлежность к loopback, требует `X-Sidecar-Token` на всех изменяющих `POST`-маршрутах, ограничивает размер полезных нагрузок и поставляется со строгой CSP без единого sink `innerHTML`.
- **Отсутствие утечек учётных данных**: локальное обнаружение каталога читает только разрешённые поля моделей и уровней усилий и никогда не извлекает и не раскрывает API-ключи, токены авторизации или пользовательские base URL.
- **Безопасный доступ к файловой системе**: чтение файлов с защитой от символических ссылок (`O_NOFOLLOW`, `nlink === 1`), строгая изоляция путей worktree внутри `.x-swarm/wt/` и read-only инспекция SQLite с `immutable=1`, когда нет активного WAL.
- **Недеструктивная очистка**: `swarm_finish` отказывается удалять грязные или неслитые worktree; удаление worktree выполняется только после подтверждения merge или эквивалентной по патчу интеграции cherry-pick.
