<p align="center">
  <img src="../../assets/logo.svg" alt="شعار X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>إضافة تنسيق أسراب الوكلاء متعددي المزوّدين لـ Antigravity</strong><br/>
  تصميم أعمى (Blind design) · تدقيق تنافسي للفريق الأحمر · أشجار عمل Git معزولة · لوحة Sidecar أصلية · انتظار خامل بدون استهلاك للتوكنز
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <strong>العربية</strong> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## نظرة عامة

**X-Swarm** (`v0.10.0`) هي إضافة لمنصة [Antigravity](https://antigravity.google) مزوّدة بواجهة Sidecar أصلية (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) لتنسيق وكلاء البرمجة من مزوّدين متعددين (**Antigravity CLI `agy`** و**Claude Code `claude`** و**Codex CLI `codex`**) فوق لوحة رسائل مشتركة تعتمد على SQLite WAL للإلحاق فقط (append-only) وخادم stdio MCP موحّد.

يمكن تعيين أو التبديل الفوري لكل دور—**Coordinator** و**Workers** و**Verifiers**—عبر مختلف المزوّدين، مع اكتشاف تلقائي لقدرات واجهات الأوامر المحلية، وبوابات تدقيق صارمة قائمة على المبادئ الأولى، وأشجار عمل Git (Git worktrees) معزولة، وإيقاظ الجلسات واستئنافها عبر الإشارات `@mention`.

## الميزات الرئيسية

- **قائمة أعضاء قابلة للتبديل الفوري عبر المزوّدين (`agy` / `claude` / `codex`)**
  - إنشاء وكلاء التنفيذ (workers) والمدققين (verifiers) بأسماء مخصّصة ديناميكيًا عند الطلب (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) مع مجمّع تناوب للوكلاء عبر المزوّدين، أو تحميل قوائم YAML التصريحية (`.x-swarm/roster.yaml` أو `roster.yaml` أو `../../presets/full-roster.yaml`).
  - تبديل المزوّد أو النموذج أو مستوى جهد الاستدلال (reasoning effort) لأي عضو خامل مباشرةً عبر MCP أو واجهة Sidecar (يحافظ التبديل ضمن المزوّد نفسه على `session_id`، بينما يعيد التبديل عبر مزوّدين مختلفين ضبط حالة الجلسة وإعدادات الجهد غير المتوافقة بشكل نظيف).
  - تشغيل أي مزوّد (`agy` أو `claude` أو `codex`) بصفته **Coordinator** عبر مشغّل CLI المستقل (`npm run coordinate`) أو مباشرةً من تبويب `Members` في Sidecar.
- **الاكتشاف التلقائي لواجهات الأوامر المحلية ومطابقة جهد الاستدلال لكل نموذج**
  - يفحص الإعدادات المحلية تلقائيًا دون تضمين نماذج قديمة بشكل ثابت أو كشف بيانات الاعتماد:
    - **`agy`**: يقرأ `~/.gemini/antigravity-cli/settings.json` + `agy models` (مخزّن مؤقتًا مع تحديث في الخلفية بنمط single-flight)، ويصنّف المتغيرات المدمجة للجهد حسب العائلة (مثل `gemini-4-neon-*`) ويعطّل عناصر التحكم في الجهد للنماذج غير المتدرّجة (مثل متغيرات Orchestrator).
    - **`claude`**: استخراج قائم على القائمة البيضاء فقط من `~/.claude/settings.json` (`model`، وتعيينات الأسماء المستعارة `ANTHROPIC_DEFAULT_*_MODEL`، و`effortLevel` لكل نموذج)، مقيّد بصرامة بمستويات الجهد المدعومة في Claude (`low`–`max`، ولا يستخدم `none` أبدًا). لا يقرأ أو يكشف الرموز السرية (tokens) أو عناوين URL الأساسية أبدًا.
    - **`codex`**: يقرأ `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`، مع مطابقة دقيقة لقيم `supported_reasoning_levels` لكل نموذج (بما في ذلك `ultra` و`persistent` حيثما كانت مدعومة).
  - تترك الإعدادات الافتراضية المدمجة النموذج والجهد غير محددين (`null`) بحيث يرث كل مشغّل إعدادات CLI المحلية بسلاسة ما لم يتم تجاوزها صراحةً.
- **التصميم الأعمى (Blind Design) وحراسة بوابات التدقيق التنافسي**
  - **عزل أعمى مفروض عبر SQL** (`DESIGN_BLIND`): يقدّم الوكلاء مسوداتهم عبر `blind_submit` (`blind_locked = 1`)، وتبقى غير مرئية للأقران حتى يقدّم جميع الأعضاء المتوقعين مسوداتهم ويطلق المنسّق `blind_reveal` بشكل ذرّي (atomic).
  - **مدقّقون مزدوجو الوضع (Dual-mode Verifiers)**:
    - **`readonly` (V1)**: تدقيق ساكن وفق المبادئ الأولى وتفنيد الفروقات (diff falsification)—دون أي كتابة للملفات أو تنفيذ أوامر shell.
    - **`verify` (V2)**: تنفيذ الاختبارات واختبارات التراجع (regression) على شجرة العمل الخاصة بوكيل محدّد (`target_member_id`)—يمنع تعديل ملفات العمل عبر جميع واجهات CLI الثلاث ويلتقط لقطة لـ `HEAD` + `git status` قبل التنفيذ وبعده لاكتشاف تلوّث مساحة العمل.
  - **أحكام رباعية الحالات وقاطع دائرة من 3 جولات**: `ACCEPT_FIX` و`REJECT_OVERENGINEERING` و`DEFER` و`APPROVE`. الوصول إلى 3 جولات متميزة من `ACCEPT_FIX` في المرحلة نفسها يضع السرب تلقائيًا في حالة `HALTED` ويمنع جميع الإرسالات اللاحقة.
  - **الفرض عبر خطّاف التوقف (Stop-Hook)**: يمنع `hooks/stop-audit-check.mjs` الإنهاء المبكر عند غياب `PRE_AUDIT APPROVE` أو `FINAL_AUDIT APPROVE` أو دمج شجرة العمل النظيف أو `swarm_finish`.
- **أشجار عمل Git متوازية ومعزولة**
  - يعمل كل وكيل بوضع `write` في نسخة عمله الخاصة ضمن `.x-swarm/wt/<swarm_id>/<member_id>` على الفرع `x-swarm/<swarm_id>/<member_id>`، مما يمنع تضارب الملفات أثناء التنفيذ المتوازي.
  - يتحقق `swarm_finish` من كلتا موافقتي التدقيق، ونظافة حالة شجرة العمل، وتكامل `git merge` أو ما يكافئه عبر `git cherry-pick` قبل إزالة أشجار العمل ووسم المهمة بـ `COMPLETED`.
- **انتظار خامل بدون استهلاك للتوكنز واستئناف الجلسات عبر `@mention`**
  - تنهي عمليات الوكلاء الفرعية تنفيذها فور انتهاء كل دورة (0 توكنز أثناء الخمول، دون حلقات daemon طويلة الأمد).
  - استئناف المحادثات السابقة بدقة عبر `agy --conversation` و`claude --resume` و`codex exec resume`.
  - تحلّل رسائل اللوحة العامة إشارات `@member_id` (مع تجاهل عناوين البريد الإلكتروني والإشارات الذاتية) ويمكنها إيقاظ الأعضاء المذكورين واستئناف جلساتهم تلقائيًا عبر محرّر Sidecar أو `swarm_dispatch(wake_mentions=true)` أو `swarm_wake_mentions`، ضمن حدود القفزات (hop limits) وحواجز القراءة فقط في مرحلة `PRE_AUDIT`.
- **بث النشاط المباشر ولوحة Sidecar الأصلية**
  - يستخرج محلّل البث الفوري (`src/drivers/activity.ts`) إجراءات الأدوات المباشرة (`Reading` و`Editing` و`Running` و`Searching`) ومقتطفات الاستدلال من تدفقات `agy` و`claude` و`codex`.
  - واجهة Sidecar بأسلوب أصلي دون أداة تجميع (zero-bundler) تضم 6 تبويبات: **Overview** (تمثيل بصري للسرب بالبكسل، متتبّع المراحل، قاطع التدقيق)، و**Board** (البحث، الفلاتر، مقارنة المسودات العمياء، الأحكام، محرّر `@mention`)، و**Members** (تحرير القائمة مباشرةً، مزامنة الفهرس المحلي، تشغيل المنسّق)، و**Graph** (الطوبولوجيا + إعادة تشغيل الخط الزمني خطوة بخطوة)، و**Diff** (الالتزامات المباشرة لكل شجرة عمل والفروقات الملوّنة نحويًا)، و**Raw** (لقطة SQLite للقراءة فقط مقسّمة إلى أجزاء).

---

## البنية المعمارية

<p align="center">
  <img src="../../assets/architecture.jpg" alt="نظرة عامة على معمارية X-Swarm" width="100%" />
</p>

## معاينة لوحة Sidecar

مدمجة أصليًا في اللوحة الجانبية المساعدة لـ Antigravity (`AUX_PANE`) مع تحديثات SSE المباشرة، وحالة السرب بنمط البكسل، و6 عروض تفاعلية (انقر على أي صورة لعرضها بالدقة الكاملة 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="تبويب Overview" width="100%" /><br/>
      <strong>Overview · المراحل والنشاط المباشر</strong><br/>
      <sub>متدرّج المراحل، قياسات الأدوات المتدفقة، مسارات العمل وبوابات التدقيق</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="تبويب Board" width="100%" /><br/>
      <strong>Board · المسودات العمياء والأحكام</strong><br/>
      <sub>مقارنة الكشف الذرّي، توجيه <code>@mention</code> وأحكام الفريق الأحمر</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="تبويب Members" width="100%" /><br/>
      <strong>Members · قائمة متعدد المزوّدين</strong><br/>
      <sub>أوضاع <code>write</code> / <code>readonly</code> / <code>verify</code>، أشجار عمل معزولة وجلسات مباشرة</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="الفهرس المحلي وإعدادات الأدوار الافتراضية" width="100%" /><br/>
      <strong>Catalog · الاكتشاف التلقائي المحلي</strong><br/>
      <sub>فحص تلقائي لإعدادات <code>agy</code> / <code>claude</code> / <code>codex</code> مع مطابقة الجهد لكل نموذج</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="رسم الخلية وإعادة التشغيل" width="100%" /><br/>
      <strong>Graph · طوبولوجيا الخلية وإعادة التشغيل</strong><br/>
      <sub>عروض Hive / Mentions، روابط الأحكام وشريط تمرير الخط الزمني خطوة بخطوة</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="متتبّع فروقات أشجار العمل" width="100%" /><br/>
      <strong>Diff · متتبّع أشجار العمل المباشر</strong><br/>
      <sub>سجل commits لكل فرع، إحصاءات +/- وفروقات موحّدة ملوّنة نحويًا</sub>
    </td>
  </tr>
</table>

---

## مراحل وبوابات سير العمل

| المرحلة | الغرض | البوابة / الضمان |
|---|---|---|
| **1. `DESIGN_BLIND`** | مقترحات مستقلة متوازية من وكلاء عبر المزوّدين | تبقى المسودات بحالة `blind_locked = 1` في SQLite حتى يقدّم كل عضو متوقّع مسودته؛ يفتح `blind_reveal` الذرّي جميع المسودات دفعة واحدة. |
| **2. `PRE_AUDIT`** | مراجعة تنافسية للخطة قبل كتابة أي شيفرة عمل | يسجّل المنسّق قرارات `cast_verdict` الفردية (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). تبقى إرسالات الكتابة محظورة حتى يصدر المنسّق `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | برمجة متوازية في أشجار عمل Git معزولة | شجرة عمل واحدة لكل وكيل كتابة (`.x-swarm/wt/<swarm_id>/<member_id>`). تُنقل ملاحظات المستخدم حرفيًا عبر `swarm_resume_feedback` باستخدام `session_id` المحفوظ. |
| **4. `FINAL_AUDIT`** | فحص الفروقات الحقيقية (`V1`) + اختبارات التراجع على شجرة العمل المستهدفة (`V2`) | يفحص المدقّقون `get_worktree_diff` و/أو يشغّلون الاختبارات في وضع `verify` (`target_member_id`). يتطلب `FINAL_AUDIT APPROVE` من المنسّق حصريًا بعد `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | الدمج أو cherry-pick إلى الفرع المستهدف، تشغيل اختبارات التراجع، التنظيف | يتحقق `swarm_finish` من تكامل الفرع ونظافة نسخ العمل قبل حذف أشجار العمل/الفروع. أي مرحلة تصل إلى 3 جولات متميزة من `ACCEPT_FIX` تتوقف (`HALTED`) للتدخل البشري. |

---

## المتطلبات الأساسية

- **Node.js 24+** (تم اختباره على Node `v25.9.0`؛ يستخدم التجريد المدمج لأنواع TypeScript و`node:sqlite`)
- **Git** (مع دعم `git worktree`)
- **Antigravity** (تطبيق سطح المكتب و/أو واجهة أوامر `agy`)
- تثبيت واجهات الأوامر المحلية والمصادقة عليها للمزوّدين الذين ترغب في تنسيقهم:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## التثبيت والإزالة

### التثبيت بسطر واحد (مُوصى به، دون اعتمادات وقت تشغيل خارجية)

لا حاجة للاستنساخ اليدوي أو تشغيل `npm install`—ثبّت الإضافة مباشرةً عبر أمر إضافات Antigravity الرسمي:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

التحقق من التثبيت:

```bash
agy plugin list
```

> تضمّن X-Swarm أدوات مساعدة خفيفة لوقت التشغيل بنظام pure ESM دون أي اعتمادات انتقالية (`src/vendor/`، راجع [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md))، بحيث يعمل `/xswarm` وخادم MCP الخاص بالمنسّق وخطّاف Stop hook ولوحة Sidecar الأصلية فورًا دون أي إعداد إضافي.

### تحديث الإضافة

```bash
# أعد تشغيل أمر التثبيت للتحديث والاستبدال تلقائيًا
agy plugin install https://github.com/Apparux/x-swarm

# أو اسحب التحديثات تدريجيًا (أسرع)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### التثبيت من المصدر المحلي (للتطوير)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

ثبّت اعتمادات التطوير فقط عند تشغيل `npm run typecheck` أو `npm test`:

```bash
npm install
```

خيارات التثبيت المحلي الأخرى:

```bash
# التثبيت على نطاق مساحة عمل محددة (Workspace)
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# وضع Symlink (ملاحظة: قد تتجاهل بعض إصدارات agy الروابط الرمزية عبر الجذور؛ يُفضّل وضع المزامنة الافتراضي)
node scripts/install-plugin.mjs --mode symlink
```

### الإزالة الكاملة

#### 1. إلغاء تثبيت الإضافة

```bash
# إذا تم التثبيت عبر `agy plugin install`:
agy plugin uninstall x-swarm

# إذا تم الربط من المصدر المحلي عبر `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (أضف `--scope workspace --target /path/to/your-repo` لعمليات التثبيت على نطاق مساحة العمل)
```

> يمكنك أيضًا تعطيل **X-Swarm** أو إلغاء تثبيتها مباشرةً من لوحة **Plugins / Customizations** في تطبيق Antigravity لسطح المكتب.

#### 2. (اختياري) إزالة الإعدادات المحلية الدائمة وذاكرة التخزين المؤقت للنماذج

```bash
# إزالة الإعدادات الافتراضية العامة المحفوظة للأدوار (defaults.json) وذاكرة التخزين المؤقت لاكتشاف نماذج agy
rm -rf ~/.gemini/config/x-swarm

# إزالة مهارة الاختصار المكررة القديمة إذا بقيت من إصدارات سابقة
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (اختياري) تنظيف حالة السرب وأشجار العمل والفروع على مستوى المشروع

> ⚠️ **تحذير**: تأكد من دمج جميع التغييرات المطلوبة من فروع العمال قبل التنظيف.

```bash
cd /path/to/your-git-repo

# إزالة أي أشجار عمل متبقية خاصة بـ x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# حذف فروع x-swarm/* المتبقية (يعمل على كلٍ من macOS وLinux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# إزالة قاعدة بيانات اللوحة المحلية والخطة ومجلد وقت التشغيل
rm -rf .x-swarm
```

#### 4. التحقق من الإزالة النظيفة

```bash
agy plugin list --json   # تأكد من أن x-swarm لم يعد مدرجًا في القائمة
```

---

## الاستخدام

### 1. بدء سرب (Swarm) داخل Antigravity

في أي محادثة ضمن مستودع Git داخل Antigravity، استدعِ الأمر صراحةً:

```text
/xswarm <صف مهمتك ومعايير القبول>
```

> **حماية الحصة (Quota Protection)**: لا يقوم X-Swarm أبدًا بالتهيئة الذاتية أو تشغيل واجهات CLI خارجية أثناء المحادثات العادية. لا تنشط الأدوات إلا عندما تشغّل `/xswarm` (أو `/x-swarm:xswarm`) صراحةً أو عندما يحتوي المستودع بالفعل على سرب بحالة `ACTIVE` في `.x-swarm/board.db`.

### 2. تهيئة الإعدادات الافتراضية أو القوائم المخصّصة

- **القائمة الديناميكية (الافتراضية)**: افتح Sidecar الخاص بـ **X-Swarm** ← تبويب **Members** لاستعراض النماذج المكتشفة محليًا وتهيئة المنسّق الافتراضي ومجمّع تناوب الوكلاء عبر المزوّدين واستراتيجية المدققين. تُحفظ الإعدادات في `~/.gemini/config/x-swarm/defaults.json`.
- **ملف `roster.yaml` التصريحي**: ضع ملف `.x-swarm/roster.yaml` (أو `roster.yaml`) في جذر المستودع، أو مرّر `preset_path` (مثل `presets/full-roster.yaml`) إلى `swarm_init`.

مثال ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = وراثة الإعداد الافتراضي لـ CLI المحلي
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

### 3. تشغيل أي مزوّد بصفته Coordinator عبر CLI

أطلق دورة Coordinator مستقلة باستخدام `claude` أو `codex` أو `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

الخيارات الشائعة: `--driver agy|claude|codex`، `--model <id>`، `--effort <level>`، `--dynamic`، `--preset <path>`، `--resume`، `--prompt "<التعليمات>"`، `--allow-merge`.

### 4. إيقاظ الوكلاء واستئنافهم عبر `@mention`

- **من لوحة Sidecar**: انقر على **Post (发帖)** في تبويب **Board**، واختر شارات `@member` أو اكتب `@worker_a ...`، مع إبقاء خيار **Auto-wake** محدّدًا، ثم أرسل. يستيقظ الوكلاء الخاملون المذكورون فورًا باستخدام `session_id` المحفوظ ويخرجون عند الانتهاء.
- **بين الوكلاء**: مرّر `wake_mentions: true` في `swarm_dispatch`، أو أطلق `swarm_wake_mentions(event_id)` يدويًا من المنسّق.

### 5. معاينة Sidecar المستقل

يمكنك أيضًا تشغيل واجهة الويب الخاصة بـ Sidecar خارج Antigravity لأغراض التصحيح:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## بنية المشروع

```text
x-swarm/
├── plugin.json                  # بيان إضافة Antigravity ‏(v0.10.0)
├── mcp_config.json              # تعريف خادم MCP الخاص بالمنسّق
├── hooks.json                   # تسجيل خطّاف التوقف Stop-hook
├── assets/
│   ├── logo.svg                 # أيقونة الإضافة
│   ├── architecture.jpg         # مخطط النظرة العامة للمعمارية
│   └── screenshots/             # لقطات شاشة لوحات واجهة Sidecar
├── skills/xswarm/SKILL.md       # تعليمات سير عمل المنسّق لأمر /xswarm
├── rules/gatekeeper.md          # قواعد التدقيق وفق المبادئ الأولى وحراسة البوابات
├── hooks/stop-audit-check.mjs   # بوابة التدقيق واكتمال شجرة العمل لخطّاف التوقف
├── presets/                     # إعدادات YAML مدمجة (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # بيان لوحة Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # مثبّت آمن للمستوى العام ومساحة العمل عبر sync/symlink
│   └── smoke-test.ts            # اختبار smoke test مباشر من طرف إلى طرف لـ 3 مزوّدين عبر CLI
├── src/
│   ├── db/                      # مخطط SQLite WAL ومعاملات اللوحة
│   ├── drivers/                 # مشغّلات agy وclaude وcodex واكتشاف الفهرس ومحلّل النشاط المباشر
│   ├── mcp/                     # خادم stdio MCP موحّد للأعضاء والمنسّق ومخططات الأدوات
│   ├── orchestrator/            # المشغّل، عزل أشجار العمل، إعدادات الأدوار الافتراضية، محمّل القوالب، CLI المنسّق
│   ├── sidecar/                 # خادم HTTP/SSE، لقطات للقراءة فقط، واجهة diff البرمجية وواجهة ويب بدون بناء
│   └── vendor/                  # بيئة تشغيل pure ESM مصغّرة مدمجة (zod / yaml) للاستخدام دون تثبيت اعتمادات
├── tests/                       # حزمة اختبارات Node الأصلية (79 اختبار وحدة وتكامل)
└── docs/                        # مواصفات المراحل وملاحظات التنفيذ (M1–M3)
```

---

## التطوير والتحقق

```bash
# فحص الأنواع باستخدام TypeScript
npm run typecheck

# تشغيل حزمة اختبارات الوحدة والتكامل الكاملة دون اتصال (79 اختبارًا، Git حقيقي + SQLite WAL + MCP + تثبيت دون اعتمادات + HTTP/SSE)
npm test

# التحقق الصارم من بيان إضافة Antigravity
agy plugin validate . --strict --json

# اختياري: تشغيل اختبار smoke test حي عبر المزوّدين (يستدعي واجهات agy / claude / codex الحقيقية)
npm run smoke
```

## حدود الأمن والسلامة

- **Sidecar محصور على Loopback فقط**: يرتبط حصريًا بـ `127.0.0.1`، ويتحقق من ترويسات `Host`/`Origin` المحلية، ويفرض `X-Sidecar-Token` على جميع مسارات `POST` المغيّرة للحالة، ويقيّد حجم حمولات الطلبات، ويأتي بسياسة أمان محتوى (CSP) صارمة خالية تمامًا من منافذ `innerHTML`.
- **عدم تسريب بيانات الاعتماد**: يقرأ الاكتشاف التلقائي للفهرس المحلي حقول النموذج/الجهد المدرجة في القائمة البيضاء فقط، ولا يستخرج أو يكشف أبدًا مفاتيح API أو رموز المصادقة أو عناوين URL الأساسية المخصّصة.
- **وصول آمن لنظام الملفات**: قراءة ملفات مقاومة للروابط الرمزية (`O_NOFOLLOW`, `nlink === 1`)، وحصر صارم لمسارات أشجار العمل داخل `.x-swarm/wt/`، وفحص SQLite للقراءة فقط عبر `immutable=1` عند عدم وجود ملف WAL نشط.
- **تنظيف غير تدميري**: يرفض `swarm_finish` إزالة أشجار العمل غير النظيفة أو غير المدمجة؛ ولا يمضي حذف شجرة العمل قدمًا إلا بعد التحقق من تكامل الدمج أو تطبيق cherry-pick مكافئ للتصحيح.
