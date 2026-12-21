<p align="center">
  <img src="../../assets/logo.svg" alt="לוגו X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>תוסף תזמור נחיל סוכנים חוצה-ספקים עבור Antigravity</strong><br/>
  תכנון עיוור (Blind design) · ביקורת אדברסריאלית (Red-team) · עצי עבודה מבודדים ב-Git · לוח Sidecar נייטיב · המתנה ללא צריכת טוקנים (Zero-token)
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <strong>עברית</strong> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## סקירה כללית

**X-Swarm** (`v0.10.0`) הוא תוסף ל-[Antigravity](https://antigravity.google) עם ממשק Sidecar נייטיב (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) המתזמר סוכני קידוד חוצי-ספקים (**Antigravity CLI `agy`**, **Claude Code `claude`** ו-**Codex CLI `codex`**) מעל לוח הודעות משותף מסוג SQLite WAL בהוספה בלבד (append-only) ושרת stdio MCP מאוחד.

כל תפקיד—**Coordinator**, **Workers** ו-**Verifiers**—ניתן להקצאה חופשית או להחלפה חמה (hot-swap) בין ספקים, בגיבוי גילוי אוטומטי של יכולות ה-CLI המקומי, שערי ביקורת קפדניים המבוססים על עקרונות ראשוניים (first-principles), עצי עבודה מבודדים ב-Git (Git worktrees), והשכמה וחידוש סשנים באמצעות `@mention`.

## תכונות מרכזיות

- **רשימת סוכנים הניתנת להחלפה חמה חוצת-ספקים (`agy` / `claude` / `codex`)**
  - יצירה דינמית של workers ו-verifiers בשם לפי דרישה (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) עם מאגר רוטציה חוצה-ספקים, או טעינת קובצי YAML דקלרטיביים (`.x-swarm/roster.yaml`, `roster.yaml` או `../../presets/full-roster.yaml`).
  - החלפת ספק, מודל או רמת מאמץ החשיבה (reasoning effort) של כל חבר פנוי בזמן אמת דרך MCP או ממשק ה-Sidecar (החלפה באותו ספק שומרת על `session_id`; החלפה בין ספקים מאפסת בצורה נקייה את מצב הסשן והגדרות effort שאינן תואמות).
  - הרצת כל ספק (`agy`, `claude` או `codex`) בתור **Coordinator** דרך מריץ ה-CLI העצמאי (`npm run coordinate`) או ישירות מחלונית `Members` ב-Sidecar.
- **גילוי אוטומטי של CLI מקומי והתאמת מאמץ חשיבה לכל מודל**
  - סורק תצורות מקומיות אוטומטית ללא קידוד קשיח של מודלים מיושנים וללא חשיפת הרשאות גישה:
    - **`agy`**: קורא את `~/.gemini/antigravity-cli/settings.json` + `agy models` (נשמר במטמון עם רענון רקע מסוג single-flight), מקבץ גרסאות effort מובנות לפי משפחה (למשל `gemini-4-neon-*`) ומשבית בקרי effort למודלים ללא מדרג (כגון גרסאות Orchestrator).
    - **`claude`**: חילוץ מבוסס רשימה לבנה בלבד מתוך `~/.claude/settings.json` (`model`, מיפויי כינויים `ANTHROPIC_DEFAULT_*_MODEL`, ו-`effortLevel` לכל מודל), מוגבל בקפדנות לרמות ה-effort הנתמכות של Claude (`low`–`max`, לעולם לא `none`). לעולם אינו קורא או חושף אסימונים (tokens) או כתובות base URL.
    - **`codex`**: קורא את `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, ומתאים במדויק את `supported_reasoning_levels` לכל מודל (כולל `ultra` ו-`persistent` היכן שנתמך).
  - ברירות המחדל המובנות משאירות את המודל וה-effort לא מוגדרים (`null`) כך שכל דרייבר יורש באופן חלק את תצורת ה-CLI המקומית שלך, אלא אם הוגדרה דריסה מפורשת.
- **תכנון עיוור (Blind Design) ואכיפת שערי ביקורת אדברסריאלית**
  - **בידוד עיוור נאכף-SQL** (`DESIGN_BLIND`): workers מגישים טיוטות באמצעות `blind_submit` (`blind_locked = 1`), שאינן גלויות לעמיתים עד שכל החברים המצופים מגישים והמתאם מפעיל `blind_reveal` אטומי.
  - **מאמתים (Verifiers) דו-מצביים**:
    - **`readonly` (V1)**: הפרכה סטטית לפי עקרונות ראשוניים ובחינת diff—ללא כתיבת קבצים וללא פקודות מעטפת (shell).
    - **`verify` (V2)**: הרצת בדיקות ורגרסיה המכוונת אל עץ העבודה של worker מסוים (`target_member_id`)—חוסמת עריכות של קבצים עסקיים בכל שלושת כלי ה-CLI ולוכדת תמונת מצב של `HEAD` + `git status` לפני ואחרי ההרצה לזיהוי זיהום סביבת העבודה.
  - **פסיקות בארבעה מצבים ומפסק פחת (Circuit Breaker) של 3 סבבים**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` ו-`APPROVE`. הגעה ל-3 סבבי `ACCEPT_FIX` מובחנים באותו שלב מעבירה אוטומטית את הנחיל למצב `HALTED` וחוסמת כל שיגור נוסף.
  - **אכיפה באמצעות Stop-Hook**: הקובץ `hooks/stop-audit-check.mjs` מונע סיום מוקדם כאשר חסרים `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, מיזוג נקי של עץ העבודה, או `swarm_finish`.
- **עצי עבודה מבודדים ומקביליים ב-Git**
  - כל worker במצב `write` פועל ב-checkout משלו בנתיב `.x-swarm/wt/<swarm_id>/<member_id>` על הענף `x-swarm/<swarm_id>/<member_id>`, מה שמונע התנגשויות קבצים בזמן הרצה מקבילית.
  - `swarm_finish` מאמת את שני אישורי הביקורת, מצב עץ עבודה נקי, ואינטגרציית `git merge` או `git cherry-pick` שקולה לפני מחיקת עצי העבודה וסימון המשימה כ-`COMPLETED`.
- **המתנה ללא צריכת טוקנים וחידוש סשנים באמצעות `@mention`**
  - תהליכי סוכן משניים מסתיימים מיד בתום כל תור (0 טוקנים בהמתנה, ללא לולאות daemon ארוכות טווח).
  - חידוש שיחות קודמות במדויק באמצעות `agy --conversation`, `claude --resume` ו-`codex exec resume`.
  - הודעות בלוח הציבורי מנתחות אזכורי `@member_id` (תוך התעלמות מכתובות אימייל ומאזכורים עצמיים) ויכולות להעיר ולחדש אוטומטית חברים שאוזכרו דרך מחבר ההודעות של Sidecar, `swarm_dispatch(wake_mentions=true)` או `swarm_wake_mentions`, בכפוף למגבלות קפיצה (hop limits) והגנות קריאה-בלבד בשלב `PRE_AUDIT`.
- **הזרמת פעילות חיה ולוח Sidecar נייטיב**
  - מפענח זרם בזמן אמת (`src/drivers/activity.ts`) מחלץ פעולות כלים חיות (`Reading`, `Editing`, `Running`, `Searching`) וקטעי חשיבה מתוך זרמי `agy`, `claude` ו-`codex`.
  - ממשק Sidecar בסגנון נייטיב וללא באנדלר (zero-bundler) הכולל 6 לשוניות: **Overview** (ויזואליזציית פיקסלים של הנחיל, מעקב שלבים, מפסק ביקורת), **Board** (חיפוש, מסננים, השוואת טיוטות עיוורות, פסיקות, מחבר `@mention`), **Members** (עריכת רשימת חברים חיה, סנכרון קטלוג מקומי, הרצת מתאם), **Graph** (טופולוגיה + ניגון חוזר של ציר הזמן צעד אחר צעד), **Diff** (קומיטים חיים לכל עץ עבודה והפרשים צבועי תחביר), ו-**Raw** (תמונת מצב SQLite מחולקת לקריאה בלבד).

---

## ארכיטקטורה

<p align="center">
  <img src="../../assets/architecture.jpg" alt="סקירת ארכיטקטורת X-Swarm" width="100%" />
</p>

## תצוגה מקדימה של לוח Sidecar

מוטמע באופן נייטיב בחלונית הצד העזרית של Antigravity (`AUX_PANE`) עם עדכוני SSE חיים, מצב נחיל בסגנון פיקסל-ארט ו-6 תצוגות אינטראקטיביות (לחצו על כל תמונה לתצוגה ברזולוציה מלאה של 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="לשונית Overview" width="100%" /><br/>
      <strong>Overview · שלבים ופעילות חיה</strong><br/>
      <sub>מד שלבים, טלמטריית כלים זורמת, תהליכי עבודה ושערי ביקורת</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="לשונית Board" width="100%" /><br/>
      <strong>Board · טיוטות עיוורות ופסיקות</strong><br/>
      <sub>השוואת חשיפה אטומית, ניתוב <code>@mention</code> והכרעות red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="לשונית Members" width="100%" /><br/>
      <strong>Members · רשימת מרובת-ספקים</strong><br/>
      <sub>מצבי <code>write</code> / <code>readonly</code> / <code>verify</code>, עצי עבודה מבודדים וסשנים חיים</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="קטלוג מקומי וברירות מחדל לתפקידים" width="100%" /><br/>
      <strong>Catalog · גילוי אוטומטי מקומי</strong><br/>
      <sub>סריקה אוטומטית של תצורות <code>agy</code> / <code>claude</code> / <code>codex</code> עם התאמת effort לכל מודל</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="גרף הכוורת וניגון חוזר" width="100%" /><br/>
      <strong>Graph · טופולוגיית כוורת וניגון חוזר</strong><br/>
      <sub>תצוגות Hive / Mentions, קישורי פסיקות וגלילת ציר זמן צעד אחר צעד</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="מעקב Diff של עצי עבודה" width="100%" /><br/>
      <strong>Diff · מעקב עצי עבודה חי</strong><br/>
      <sub>היסטוריית קומיטים לפי ענף, סטטיסטיקות +/- והפרשי unified צבועי תחביר</sub>
    </td>
  </tr>
</table>

---

## שלבים ושערי זרימת עבודה

| שלב | מטרה | שער / הבטחה |
|---|---|---|
| **1. `DESIGN_BLIND`** | הצעות עצמאיות מקביליות מ-workers חוצי-ספקים | הטיוטות נשארות בסטטוס `blind_locked = 1` ב-SQLite עד שכל החברים המצופים מגישים; `blind_reveal` אטומי פותח את כל הטיוטות יחד. |
| **2. `PRE_AUDIT`** | סקירת תוכנית אדברסריאלית לפני כתיבת קוד עסקי כלשהו | המתאם מתעד החלטות `cast_verdict` פרטניות (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). משימות כתיבה נשארות חסומות עד שהמתאם מוציא `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | קידוד מקבילי בעצי עבודה מבודדים ב-Git | עץ עבודה אחד לכל write worker (`.x-swarm/wt/<swarm_id>/<member_id>`). משוב המשתמש מועבר מילה במילה דרך `swarm_resume_feedback` באמצעות `session_id` השמור. |
| **4. `FINAL_AUDIT`** | בדיקת diff אמיתי (`V1`) + בדיקת רגרסיה על עץ העבודה היעד (`V2`) | המאמתים בודקים את `get_worktree_diff` ו/או מריצים בדיקות במצב `verify` (`target_member_id`). מחייב `FINAL_AUDIT APPROVE` מהמתאם אך ורק לאחר `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | מיזוג או cherry-pick לענף היעד, הרצת רגרסיה, ניקוי | `swarm_finish` מאמת שילוב ענפים ועצים נקיים לפני מחיקת עצי עבודה/ענפים. כל שלב שמגיע ל-3 סבבי `ACCEPT_FIX` מובחנים נעצר (`HALTED`) להתערבות אנושית. |

---

## דרישות קדם

- **Node.js 24+** (נבדק על Node `v25.9.0`; משתמש בהפשטת TypeScript מובנית וב-`node:sqlite`)
- **Git** (עם תמיכה ב-`git worktree`)
- **Antigravity** (אפליקציית שולחן העבודה ו/או `agy` CLI)
- כלי CLI מקומיים מותקנים ומאומתים עבור הספקים שברצונך לתזמר:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## התקנה והסרה

### התקנה בשורה אחת (מומלץ, ללא תלויות זמן ריצה)

אין צורך ב-clone ידני או ב-`npm install`—התקינו ישירות דרך פקודת התוספים הרשמית של Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

אימות ההתקנה:

```bash
agy plugin list
```

> X-Swarm אורז כלי עזר מינימליים בזמן ריצה של pure ESM ללא תלויות טרנזיטיביות (`src/vendor/`, ראו [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), כך ש-`/xswarm`, שרת ה-MCP של המתאם, ה-Stop hook ולוח ה-Sidecar הנייטיב פועלים מיד מהקופסה.

### עדכון התוסף

```bash
# הרץ שוב את פקודת ההתקנה כדי לעדכן ולהחליף אוטומטית
agy plugin install https://github.com/Apparux/x-swarm

# או משוך עדכונים באופן מצטבר (מהיר יותר)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### התקנה ממקור מקומי (לפיתוח)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

התקינו תלויות פיתוח רק בעת הרצת `npm run typecheck` או `npm test`:

```bash
npm install
```

אפשרויות טעינה מקומית נוספות:

```bash
# התקנה ברמת מרחב עבודה (Workspace)
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# מצב Symlink (הערה: גרסאות מסוימות של agy עשויות לדלג על קישורים סימבוליים חוצי-שורש; עדיף מצב הסנכרון כברירת מחדל)
node scripts/install-plugin.mjs --mode symlink
```

### הסרה מלאה

#### 1. הסרת התוסף

```bash
# אם הותקן דרך `agy plugin install`:
agy plugin uninstall x-swarm

# אם נטען ממקור מקומי דרך `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (הוסיפו `--scope workspace --target /path/to/your-repo` עבור התקנות ברמת workspace)
```

> ניתן גם להשבית או להסיר את **X-Swarm** ישירות מתוך החלונית **Plugins / Customizations** באפליקציית שולחן העבודה של Antigravity.

#### 2. (אופציונלי) הסרת ברירות מחדל מקומיות קבועות ומטמון מודלים

```bash
# הסרת ברירות המחדל הגלובליות השמורות לתפקידים (defaults.json) ומטמון גילוי המודלים של agy
rm -rf ~/.gemini/config/x-swarm

# הסרת סקיל הקיצור הכפול הישן אם נשאר מגרסאות קודמות
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (אופציונלי) ניקוי מצב Swarm, עצי עבודה וענפים ברמת הפרויקט

> ⚠️ **אזהרה**: ודאו שכל השינויים הרצויים מענפי ה-worker מוזגו לפני הניקוי.

```bash
cd /path/to/your-git-repo

# הסרת עצי עבודה של x-swarm שנותרו
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# מחיקת ענפי x-swarm/* שנותרו (עובד הן ב-macOS והן ב-Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# הסרת מסד הנתונים המקומי של הלוח, התוכנית ותיקיית זמן הריצה
rm -rf .x-swarm
```

#### 4. אימות הסרה נקייה

```bash
agy plugin list --json   # ודאו ש-x-swarm אינו מופיע עוד ברשימה
```

---

## שימוש

### 1. הפעלת Swarm בתוך Antigravity

בכל צ'אט של מאגר Git בתוך Antigravity, הפעילו במפורש:

```text
/xswarm <תאר את המשימה וקריטריוני הקבלה שלך>
```

> **הגנת מכסה (Quota Protection)**: מערכת X-Swarm לעולם אינה מאתחלת את עצמה ואינה מפעילה כלי CLI חיצוניים במהלך שיחות רגילות. הכלים מופעלים אך ורק כאשר אתם מריצים `/xswarm` (או `/x-swarm:xswarm`) במפורש או כאשר במאגר כבר קיים נחיל בסטטוס `ACTIVE` בתוך `.x-swarm/board.db`.

### 2. הגדרת ברירות מחדל או רשימות מותאמות אישית

- **רשימה דינמית (ברירת מחדל)**: פתחו את ה-Sidecar של **X-Swarm** ← לשונית **Members** כדי לבחון מודלים שזוהו מקומית ולהגדיר את ברירת המחדל עבור Coordinator, מאגר הרוטציה של Worker חוצה-ספקים ואסטרטגיית Verifier. ההגדרות נשמרות ב-`~/.gemini/config/x-swarm/defaults.json`.
- **קובץ `roster.yaml` דקלרטיבי**: מקמו קובץ `.x-swarm/roster.yaml` (או `roster.yaml`) בשורש המאגר, או העבירו `preset_path` (למשל `presets/full-roster.yaml`) אל `swarm_init`.

דוגמה ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = יורש את ברירת המחדל של ה-CLI המקומי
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

### 3. הרצת כל ספק בתור Coordinator דרך CLI

הפעילו תור Coordinator עצמאי באמצעות `claude`, `codex` או `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

דגלים נפוצים: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<הנחיה>"`, `--allow-merge`.

### 4. השכמה וחידוש סוכנים באמצעות `@mention`

- **מלוח ה-Sidecar**: לחצו על **Post (发帖)** בלשונית **Board**, בחרו תגיות `@member` או הקלידו `@worker_a ...`, השאירו את **Auto-wake** מסומן ושלחו. סוכנים פנויים שאוזכרו יתעוררו מיד עם ה-`session_id` השמור שלהם וייצאו בסיום.
- **בין סוכנים**: העבירו `wake_mentions: true` בתוך `swarm_dispatch`, או הפעילו ידנית `swarm_wake_mentions(event_id)` מהמתאם.

### 5. תצוגה מקדימה עצמאית של Sidecar

ניתן להריץ את ממשק הווב של Sidecar גם מחוץ ל-Antigravity לצורכי ניפוי שגיאות:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## מבנה הפרויקט

```text
x-swarm/
├── plugin.json                  # מניפסט תוסף Antigravity (v0.10.0)
├── mcp_config.json              # הגדרת שרת ה-MCP של המתאם
├── hooks.json                   # רישום Stop-hook
├── assets/
│   ├── logo.svg                 # סמל התוסף
│   ├── architecture.jpg         # תרשים סקירת ארכיטקטורה
│   └── screenshots/             # צילומי מסך של חלוניות ממשק Sidecar
├── skills/xswarm/SKILL.md       # הנחיות זרימת עבודה למתאם עבור /xswarm
├── rules/gatekeeper.md          # כללי ביקורת לפי עקרונות ראשוניים ושמירת שערים
├── hooks/stop-audit-check.mjs   # שער ביקורת Stop-hook ושלמות עצי עבודה
├── presets/                     # תבניות YAML מובנות (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # מניפסט Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # מתקין גלובלי וברמת workspace מאובטח ב-sync/symlink
│   └── smoke-test.ts            # בדיקת smoke test חיה מקצה לקצה ל-3 ספקים דרך CLI
├── src/
│   ├── db/                      # סכימת SQLite WAL וטרנזקציות לוח
│   ├── drivers/                 # דרייברים של agy, claude, codex, גילוי קטלוג ומפענח פעילות חיה
│   ├── mcp/                     # שרת stdio MCP מאוחד לחברים ומתאם וסכימות כלים
│   ├── orchestrator/            # מריץ, בידוד עצי עבודה, ברירות מחדל לתפקידים, טוען תבניות, CLI מתאם
│   ├── sidecar/                 # שרת HTTP/SSE, תמונות מצב לקריאה בלבד, API הפרשים וממשק ווב ללא בנייה
│   └── vendor/                  # זמן ריצה מינימלי של pure ESM ארוז מראש (zod / yaml) לשימוש ללא התקנת תלויות
├── tests/                       # חבילת בדיקות נייטיב של Node (79 בדיקות יחידה ואינטגרציה)
└── docs/                        # מפרטי אבני דרך והערות מימוש (M1–M3)
```

---

## פיתוח ואימות

```bash
# בדיקת טיפוסים עם TypeScript
npm run typecheck

# הרצת חבילת בדיקות היחידה והאינטגרציה הלא-מקוונת המלאה (79 בדיקות, Git אמיתי + SQLite WAL + MCP + התקנה ללא תלויות + HTTP/SSE)
npm test

# אימות קפדני של מניפסט התוסף ב-Antigravity
agy plugin validate . --strict --json

# אופציונלי: הרצת smoke test חי חוצה-ספקים (מפעיל כלי CLI אמיתיים של agy / claude / codex)
npm run smoke
```

## גבולות אבטחה ובטיחות

- **Sidecar מוגבל ל-Loopback בלבד**: נקשר בקפדנות ל-`127.0.0.1`, מאמת כותרות `Host`/`Origin` של loopback, אוכף `X-Sidecar-Token` בכל נתיבי ה-`POST` המשנים מצב, מגביל את גודל גוף הבקשות, ומגיע עם מדיניות CSP מחמירה ללא שימוש ב-`innerHTML`.
- **ללא דליפת הרשאות גישה**: גילוי הקטלוג המקומי קורא רק שדות מודל/effort המופיעים ברשימה הלבנה ולעולם אינו מחלץ או חושף מפתחות API, אסימוני אימות או כתובות base URL מותאמות אישית.
- **גישה בטוחה למערכת הקבצים**: קריאת קבצים חסינה לקישורים סימבוליים (`O_NOFOLLOW`, `nlink === 1`), תיחום קפדני של נתיבי עצי העבודה בתוך `.x-swarm/wt/`, ובדיקת SQLite לקריאה בלבד עם `immutable=1` כשאין קובץ WAL פעיל.
- **ניקוי לא-הרסני**: `swarm_finish` מסרב להסיר עצי עבודה שאינם נקיים או שלא מוזגו; מחיקת עץ העבודה מתבצעת רק לאחר אימות מיזוג או אינטגרציית cherry-pick שקולת-טלאי.
