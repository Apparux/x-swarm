<p align="center">
  <img src="../../assets/logo.svg" alt="โลโก้ X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>ปลั๊กอินประสานงานฝูงเอเจนต์ข้ามผู้ให้บริการสำหรับ Antigravity</strong><br/>
  Blind design · การตรวจสอบแบบ Adversarial red-team · Git worktrees แบบแยกส่วน · บอร์ด Sidecar แบบเนทีฟ · รอสถานะว่างแบบ Zero-token
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <strong>ไทย</strong> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## ภาพรวม

**X-Swarm** (`v0.10.0`) เป็นปลั๊กอินสำหรับ [Antigravity](https://antigravity.google) พร้อม UI ของ Sidecar แบบเนทีฟ (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) ที่ใช้ประสานงานเอเจนต์เขียนโค้ดข้ามผู้ให้บริการ (**Antigravity CLI `agy`**, **Claude Code `claude`** และ **Codex CLI `codex`**) ผ่านกระดานข้อความ SQLite WAL แบบเขียนต่อท้ายเท่านั้น (append-only) และเซิร์ฟเวอร์ stdio MCP แบบรวมศูนย์

ทุกบทบาท—**Coordinator**, **Workers** และ **Verifiers**—สามารถกำหนดหรือสลับเปลี่ยนข้ามผู้ให้บริการได้แบบเรียลไทม์ รองรับการค้นหาความสามารถของ CLI ในเครื่องอัตโนมัติ เกตตรวจสอบแบบยึดหลักการพื้นฐาน (first-principles audit gates) ที่เข้มงวด Git worktrees แบบแยกส่วน และการปลุกเซสชันเดิมกลับมาทำงานต่อด้วย `@mention`

## ความสามารถหลัก

- **รายชื่อเอเจนต์แบบสลับข้ามผู้ให้บริการได้ทันที (`agy` / `claude` / `codex`)**
  - สร้าง workers และ verifiers แบบระบุชื่อตามความต้องการแบบไดนามิก (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) พร้อมพูลหมุนเวียน worker ข้ามผู้ให้บริการ หรือโหลดรายชื่อแบบ YAML เชิงประกาศ (`.x-swarm/roster.yaml`, `roster.yaml` หรือ `../../presets/full-roster.yaml`)
  - สลับผู้ให้บริการ โมเดล หรือระดับความพยายามในการให้เหตุผล (reasoning effort) ของสมาชิกที่ว่างอยู่ได้ทันทีผ่าน MCP หรือ Sidecar UI (การสลับภายในผู้ให้บริการเดิมจะคง `session_id` ไว้ ส่วนการสลับข้ามผู้ให้บริการจะรีเซ็ตสถานะเซสชันและการตั้งค่า effort ที่เข้ากันไม่ได้อย่างสะอาดหมดจด)
  - รันผู้ให้บริการใดก็ได้ (`agy`, `claude` หรือ `codex`) เป็น **Coordinator** ผ่านตัวรัน CLI แบบสแตนด์อโลน (`npm run coordinate`) หรือจากพาเนล `Members` ของ Sidecar โดยตรง
- **การค้นหา CLI ในเครื่องอัตโนมัติและการจับคู่ Reasoning Effort รายโมเดล**
  - ตรวจสอบการตั้งค่าในเครื่องโดยอัตโนมัติโดยไม่ฮาร์ดโค้ดโมเดลที่ล้าสมัยหรือเปิดเผยข้อมูลรับรอง:
    - **`agy`**: อ่าน `~/.gemini/antigravity-cli/settings.json` + `agy models` (แคชไว้พร้อมการรีเฟรชพื้นหลังแบบ single-flight) จัดกลุ่มตัวแปรที่มี effort ในตัวตามตระกูล (เช่น `gemini-4-neon-*`) และปิดการควบคุม effort สำหรับโมเดลที่ไม่มีระดับขั้น (เช่น รุ่น Orchestrator)
    - **`claude`**: ดึงข้อมูลเฉพาะรายการที่อนุญาต (whitelist-only) จาก `~/.claude/settings.json` (`model`, การแมป alias `ANTHROPIC_DEFAULT_*_MODEL` และ `effortLevel` รายโมเดล) จำกัดเฉพาะระดับ effort ที่ Claude รองรับ (`low`–`max` ไม่ใช้ `none` เด็ดขาด) ไม่อ่านหรือเปิดเผยโทเค็นหรือ base URLs โดยเด็ดขาด
    - **`codex`**: อ่าน `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json` โดยจับคู่ `supported_reasoning_levels` ตามแต่ละโมเดลอย่างแม่นยำ (รวมถึง `ultra` และ `persistent` ในรุ่นที่รองรับ)
  - ค่าเริ่มต้นในตัวจะเว้นโมเดลและ effort ไว้เป็นไม่ได้กำหนด (`null`) เพื่อให้ทุกไดรเวอร์สืบทอดการตั้งค่า CLI ในเครื่องของคุณโดยอัตโนมัติ เว้นแต่จะระบุแทนที่ไว้โดยตรง
- **Blind Design และการควบคุมเกตตรวจสอบแบบ Adversarial Audit**
  - **การแยกอิสระแบบ Blind ที่บังคับใช้ด้วย SQL** (`DESIGN_BLIND`): workers ส่งร่างข้อเสนอผ่าน `blind_submit` (`blind_locked = 1`) ซึ่งเพื่อนร่วมทีมจะมองไม่เห็นจนกว่าสมาชิกที่คาดหวังทั้งหมดจะส่งครบ และ coordinator สั่ง `blind_reveal` แบบอะตอมมิก
  - **Verifiers แบบสองโหมด**:
    - **`readonly` (V1)**: การตรวจสอบแบบสถิตตามหลักการพื้นฐานและพิสูจน์หักล้างจาก diff—ไม่มีการเขียนไฟล์ ไม่มีการรันคำสั่งเชลล์
    - **`verify` (V2)**: การรันการทดสอบ/การทดสอบถดถอย (regression) โดยเจาะจงไปที่ worktree ของ worker เป้าหมาย (`target_member_id`)—บล็อกการแก้ไขไฟล์ธุรกิจใน CLI ทั้งสามตัว และถ่ายสแนปช็อต `HEAD` + `git status` ก่อนและหลังการรันเพื่อตรวจจับการปนเปื้อนของ workspace
  - **คำตัดสินสี่สถานะและ Circuit Breaker 3 รอบ**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` และ `APPROVE` หากเกิดรอบ `ACCEPT_FIX` ที่แตกต่างกันครบ 3 รอบในสเตจเดียวกัน ระบบจะปรับสถานะ swarm เป็น `HALTED` โดยอัตโนมัติและบล็อกการสั่งงานเพิ่มเติมทั้งหมด
  - **การบังคับใช้ผ่าน Stop-Hook**: `hooks/stop-audit-check.mjs` ป้องกันการจบงานก่อนกำหนดหากยังขาด `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, การรวม worktree ที่สะอาด หรือ `swarm_finish`
- **Git Worktrees แบบขนานที่แยกจากกัน**
  - Worker ในโหมด `write` แต่ละตัวทำงานใน checkout ของตนเองที่ `.x-swarm/wt/<swarm_id>/<member_id>` บน branch `x-swarm/<swarm_id>/<member_id>` เพื่อป้องกันการชนกันของไฟล์ระหว่างการทำงานแบบขนาน
  - `swarm_finish` ตรวจสอบการอนุมัติการตรวจสอบทั้งสองขั้น สถานะ worktree ที่สะอาด และการรวมโค้ดผ่าน `git merge` หรือ `git cherry-pick` ที่เทียบเท่ากันก่อนลบ worktrees และทำเครื่องหมายเป็น `COMPLETED`
- **การรอสถานะว่างแบบ Zero-Token และการปลุกเซสชันต่อด้วย `@mention`**
  - โปรเซสเอเจนต์ลูกจะปิดตัวลงทันทีหลังจบแต่ละเทิร์น (ใช้โทเค็นขณะว่างเป็น 0 ไม่มีลูป daemon ที่รันค้างไว้)
  - ดำเนินบทสนทนาเดิมต่ออย่างแม่นยำผ่าน `agy --conversation`, `claude --resume` และ `codex exec resume`
  - ข้อความบนบอร์ดสาธารณะจะวิเคราะห์การกล่าวถึง `@member_id` (ไม่นับอีเมลและการกล่าวถึงตนเอง) และสามารถปลุกพร้อมกู้คืนเซสชันของสมาชิกที่ถูกกล่าวถึงโดยอัตโนมัติผ่านตัวเขียนข้อความใน Sidecar, `swarm_dispatch(wake_mentions=true)` หรือ `swarm_wake_mentions` ภายใต้ขีดจำกัด hop และการป้องกันโหมดอ่านอย่างเดียวใน `PRE_AUDIT`
- **สตรีมกิจกรรมแบบสดและบอร์ด Sidecar แบบเนทีฟ**
  - ตัวแยกวิเคราะห์สตรีมแบบเรียลไทม์ (`src/drivers/activity.ts`) ดึงการกระทำของเครื่องมือแบบสด (`Reading`, `Editing`, `Running`, `Searching`) และช่วงการให้เหตุผลจากสตรีมของ `agy`, `claude` และ `codex`
  - Sidecar UI ที่ไม่ต้องใช้ bundler และตกแต่งแบบเนทีฟ พร้อม 6 แท็บ: **Overview** (ภาพฝูงพิกเซล ตัวติดตามสเตจ ตัวตัดวงจรตรวจสอบ), **Board** (ค้นหา ตัวกรอง เปรียบเทียบร่างแบบ blind คำตัดสิน ตัวเขียน `@mention`), **Members** (แก้ไขรายชื่อแบบสด ซิงก์แค็ตตาล็อกในเครื่อง รัน coordinator), **Graph** (โทโพโลยี + เล่นไทม์ไลน์ย้อนหลังทีละขั้น), **Diff** (คอมมิตแยกราย worktree แบบสดและ diff แบบไฮไลต์ไวยากรณ์) และ **Raw** (สแนปช็อต SQLite แบบอ่านอย่างเดียวแยกส่วน)

---

## สถาปัตยกรรม

<p align="center">
  <img src="../../assets/architecture.jpg" alt="ภาพรวมสถาปัตยกรรม X-Swarm" width="100%" />
</p>

## ตัวอย่างหน้าจอบอร์ด Sidecar

ฝังตัวแบบเนทีฟในพาเนลด้านข้างเสริมของ Antigravity (`AUX_PANE`) พร้อมการอัปเดตผ่าน SSE แบบสด สถานะฝูงผึ้งพิกเซล และมุมมองโต้ตอบ 6 แบบ (คลิกที่ภาพเพื่อดูความละเอียดเต็ม 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="แท็บ Overview" width="100%" /><br/>
      <strong>Overview · สเตจและกิจกรรมสด</strong><br/>
      <sub>ตัวติดตามเฟส ข้อมูลเครื่องมือแบบสตรีม เธรดงาน และเกตตรวจสอบ</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="แท็บ Board" width="100%" /><br/>
      <strong>Board · ร่างแบบ Blind และคำตัดสิน</strong><br/>
      <sub>เปรียบเทียบการเปิดเผยแบบอะตอมมิก การส่งต่อ <code>@mention</code> และคำตัดสิน red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="แท็บ Members" width="100%" /><br/>
      <strong>Members · รายชื่อหลายผู้ให้บริการ</strong><br/>
      <sub>โหมด <code>write</code> / <code>readonly</code> / <code>verify</code>, worktrees แบบแยก และเซสชันสด</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="แค็ตตาล็อกในเครื่องและค่าเริ่มต้นของบทบาท" width="100%" /><br/>
      <strong>Catalog · ค้นหาอัตโนมัติในเครื่อง</strong><br/>
      <sub>ตรวจสอบการตั้งค่า <code>agy</code> / <code>claude</code> / <code>codex</code> อัตโนมัติพร้อมจับคู่ effort รายโมเดล</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="กราฟ Hive และการเล่นซ้ำ" width="100%" /><br/>
      <strong>Graph · โทโพโลยี Hive และการเล่นซ้ำ</strong><br/>
      <sub>มุมมอง Hive / Mentions ลิงก์คำตัดสิน และตัวเลื่อนไทม์ไลน์ทีละขั้น</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="ตัวติดตาม Diff Worktree" width="100%" /><br/>
      <strong>Diff · ตัวติดตาม Worktree แบบสด</strong><br/>
      <sub>ประวัติคอมมิตราย branch สถิติ +/- และ unified diffs แบบไฮไลต์สีไวยากรณ์</sub>
    </td>
  </tr>
</table>

---

## สเตจและเกตการทำงาน

| สเตจ | วัตถุประสงค์ | เกต / การรับประกัน |
|---|---|---|
| **1. `DESIGN_BLIND`** | ข้อเสนออิสระแบบขนานจาก workers ข้ามผู้ให้บริการ | ร่างจะถูกตั้งเป็น `blind_locked = 1` ใน SQLite จนกว่าสมาชิกที่คาดหวังทั้งหมดจะส่งครบ จากนั้น `blind_reveal` แบบอะตอมมิกจะปลดล็อกร่างทั้งหมดพร้อมกัน |
| **2. `PRE_AUDIT`** | การทบทวนแผนแบบ Adversarial ก่อนเขียนโค้ดธุรกิจใด ๆ | Coordinator บันทึกการตัดสิน `cast_verdict` รายรายการ (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`) การสั่งงานแบบ write จะถูกบล็อกจนกว่า coordinator จะออกคำสั่ง `PRE_AUDIT APPROVE` |
| **3. `EXECUTION`** | การเขียนโค้ดแบบขนานใน Git worktrees ที่แยกจากกัน | หนึ่ง worktree ต่อ write worker หนึ่งคน (`.x-swarm/wt/<swarm_id>/<member_id>`) ฟีดแบ็กจากผู้ใช้จะถูกส่งต่อตามตัวอักษรผ่าน `swarm_resume_feedback` โดยใช้ `session_id` ที่บันทึกไว้ |
| **4. `FINAL_AUDIT`** | การตรวจสอบ diff จริง (`V1`) + การทดสอบถดถอยบน worktree เป้าหมาย (`V2`) | Verifiers ตรวจสอบ `get_worktree_diff` และ/หรือรันการทดสอบในโหมด `verify` (`target_member_id`) ต้องได้รับ `FINAL_AUDIT APPROVE` จาก coordinator หลังจาก `PRE_AUDIT APPROVE` อย่างเคร่งครัด |
| **5. `COMPLETED`** | Merge/cherry-pick เข้าสู่ branch เป้าหมาย รันการทดสอบถดถอย และเก็บกวาด | `swarm_finish` ตรวจสอบการรวม branch และสถานะ checkout ที่สะอาดก่อนลบ worktrees/branches หากสเตจใดถึงรอบ `ACCEPT_FIX` ที่ต่างกันครบ 3 รอบ จะหยุดชั่วคราว (`HALTED`) เพื่อรอการแทรกแซงจากมนุษย์ |

---

## ข้อกำหนดเบื้องต้น

- **Node.js 24+** (ทดสอบบน Node `v25.9.0`; ใช้ built-in TypeScript stripping และ `node:sqlite`)
- **Git** (ที่รองรับ `git worktree`)
- **Antigravity** (Desktop App และ/หรือ `agy` CLI)
- ติดตั้งและยืนยันตัวตน CLI ในเครื่องสำหรับผู้ให้บริการที่คุณต้องการประสานงาน:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## การติดตั้งและการถอนการติดตั้ง

### การติดตั้งแบบบรรทัดเดียว (แนะนำ, ไม่ต้องพึ่งพาไลบรารีรันไทม์ภายนอก)

ไม่จำเป็นต้องโคลนด้วยตนเองหรือรัน `npm install`—ติดตั้งโดยตรงผ่านคำสั่งปลั๊กอินอย่างเป็นทางการของ Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

ตรวจสอบการติดตั้ง:

```bash
agy plugin list
```

> X-Swarm มาพร้อมตัวช่วยรันไทม์ pure ESM ขนาดเล็กแบบไม่มีการพึ่งพาแบบลูกโซ่ (`src/vendor/`, ดู [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)) ดังนั้น `/xswarm`, เซิร์ฟเวอร์ MCP ของ Coordinator, Stop hook และบอร์ด Sidecar แบบเนทีฟจึงพร้อมใช้งานทันที

### อัปเดตปลั๊กอิน

```bash
# รันคำสั่งติดตั้งซ้ำเพื่ออัปเดตทับอัตโนมัติ
agy plugin install https://github.com/Apparux/x-swarm

# หรือดึงอัปเดตแบบเพิ่มทีละส่วน (เร็วกว่า)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### ติดตั้งจากซอร์สโค้ดในเครื่อง (สำหรับการพัฒนา)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

ติดตั้ง dev dependencies เฉพาะเมื่อต้องการรัน `npm run typecheck` หรือ `npm test`:

```bash
npm install
```

ตัวเลือกการ mount ในเครื่องอื่น ๆ:

```bash
# การติดตั้งเฉพาะขอบเขต Workspace
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# โหมด Symlink (หมายเหตุ: agy บางเวอร์ชันอาจข้าม symlink ข้าม root แนะนำให้ใช้โหมด sync ค่าเริ่มต้น)
node scripts/install-plugin.mjs --mode symlink
```

### การถอนการติดตั้งอย่างสมบูรณ์

#### 1. ถอนการติดตั้งปลั๊กอิน

```bash
# หากติดตั้งผ่าน `agy plugin install`:
agy plugin uninstall x-swarm

# หาก mount จากซอร์สโค้ดในเครื่องผ่าน `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (เพิ่ม `--scope workspace --target /path/to/your-repo` สำหรับการ mount แบบ workspace)
```

> คุณยังสามารถปิดการใช้งานหรือถอนการติดตั้ง **X-Swarm** ได้โดยตรงจากแผง **Plugins / Customizations** ในแอปเดสก์ท็อป Antigravity

#### 2. (ตัวเลือกเพิ่มเติม) ลบค่าเริ่มต้นในเครื่องและแคชโมเดลที่บันทึกไว้

```bash
# ลบค่าเริ่มต้นบทบาทส่วนกลางที่บันทึกไว้ (defaults.json) และแคชการค้นหาโมเดล agy
rm -rf ~/.gemini/config/x-swarm

# ลบสกิลทางลัดซ้ำซ้อนแบบเก่าหากยังหลงเหลือจากเวอร์ชันก่อนหน้า
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (ตัวเลือกเพิ่มเติม) ล้างสถานะ Swarm ระดับโปรเจกต์, Worktrees และ Branches

> ⚠️ **คำเตือน**: ตรวจสอบให้แน่ใจว่าได้ผสานการเปลี่ยนแปลงของ worker branch ที่ต้องการทั้งหมดเรียบร้อยแล้วก่อนดำเนินการล้างข้อมูล

```bash
cd /path/to/your-git-repo

# ลบ worktrees ของ x-swarm ที่หลงเหลืออยู่
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# ลบ branches ของ x-swarm/* ที่หลงเหลืออยู่ (ใช้งานได้ทั้งบน macOS และ Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# ลบฐานข้อมูลบอร์ดในเครื่อง แผนงาน และไดเรกทอรีรันไทม์
rm -rf .x-swarm
```

#### 4. ตรวจสอบการลบอย่างสะอาด

```bash
agy plugin list --json   # ยืนยันว่าไม่มี x-swarm อยู่ในรายการแล้ว
```

---

## การใช้งาน

### 1. เริ่มต้น Swarm ภายใน Antigravity

ในแชทของ Git repository ใดก็ได้ภายใน Antigravity ให้เรียกใช้คำสั่งอย่างชัดเจน:

```text
/xswarm <ระบุรายละเอียดงานและเกณฑ์การยอมรับของคุณ>
```

> **การปกป้องโควตา**: X-Swarm จะไม่เริ่มต้นตัวเองหรือเรียกใช้ CLI ภายนอกในระหว่างการสนทนาปกติ เครื่องมือจะเปิดใช้งานเฉพาะเมื่อคุณรัน `/xswarm` (หรือ `/x-swarm:xswarm`) อย่างชัดเจน หรือเมื่อรีโพซิทอรีมี swarm ที่สถานะ `ACTIVE` อยู่ใน `.x-swarm/board.db` แล้วเท่านั้น

### 2. กำหนดค่าเริ่มต้นหรือรายชื่อแบบกำหนดเอง

- **Dynamic Roster (ค่าเริ่มต้น)**: เปิด Sidecar ของ **X-Swarm** → แท็บ **Members** เพื่อตรวจสอบโมเดลที่พบในเครื่อง และกำหนดค่า Coordinator เริ่มต้น พูลหมุนเวียน Worker ข้ามผู้ให้บริการ และกลยุทธ์ของ Verifier การตั้งค่าจะถูกบันทึกลงใน `~/.gemini/config/x-swarm/defaults.json`
- **ไฟล์ `roster.yaml` เชิงประกาศ**: วางไฟล์ `.x-swarm/roster.yaml` (หรือ `roster.yaml`) ไว้ที่ root ของรีโพซิทอรี หรือส่ง `preset_path` (เช่น `presets/full-roster.yaml`) ให้กับ `swarm_init`

ตัวอย่าง ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = สืบทอดค่าเริ่มต้นจาก CLI ในเครื่อง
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

### 3. รันผู้ให้บริการใดก็ได้เป็น Coordinator ผ่าน CLI

เริ่มเทิร์นของ Coordinator แบบสแตนด์อโลนโดยใช้ `claude`, `codex` หรือ `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

แฟล็กที่ใช้บ่อย: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<คำสั่ง>"`, `--allow-merge`

### 4. ปลุกและดำเนินงานต่อด้วย `@mention`

- **จากบอร์ด Sidecar**: คลิก **Post (发帖)** บนแท็บ **Board** คลิกชิป `@member` หรือพิมพ์ `@worker_a ...` ติ๊กเลือก **Auto-wake** ไว้ แล้วส่ง เอเจนต์ที่ว่างอยู่และถูกกล่าวถึงจะตื่นขึ้นทันทีด้วย `session_id` ที่บันทึกไว้และปิดตัวลงเมื่อทำงานเสร็จ
- **ระหว่างเอเจนต์**: ส่ง `wake_mentions: true` ใน `swarm_dispatch` หรือสั่ง `swarm_wake_mentions(event_id)` ด้วยตนเองจาก coordinator

### 5. ดูตัวอย่าง Sidecar แบบสแตนด์อโลน

คุณยังสามารถรันเว็บ UI ของ Sidecar นอก Antigravity เพื่อดีบักได้:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## โครงสร้างโปรเจกต์

```text
x-swarm/
├── plugin.json                  # ไฟล์ manifest ของปลั๊กอิน Antigravity (v0.10.0)
├── mcp_config.json              # นิยามเซิร์ฟเวอร์ MCP ของ Coordinator
├── hooks.json                   # การลงทะเบียน Stop-hook
├── assets/
│   ├── logo.svg                 # ไอคอนปลั๊กอิน
│   ├── architecture.jpg         # แผนภาพภาพรวมสถาปัตยกรรม
│   └── screenshots/             # ภาพหน้าจอพาเนล Sidecar UI
├── skills/xswarm/SKILL.md       # คำแนะนำเวิร์กโฟลว์ Coordinator ของ /xswarm
├── rules/gatekeeper.md          # กฎการตรวจสอบตามหลักการพื้นฐานและ gatekeeper
├── hooks/stop-audit-check.mjs   # เกตตรวจสอบ Stop-hook และความสมบูรณ์ของ worktree
├── presets/                     # พรีเซ็ต YAML ในตัว (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # ไฟล์ manifest ของ Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # ตัวติดตั้งระดับ global และ workspace แบบ sync/symlink ที่ปลอดภัย
│   └── smoke-test.ts            # การทดสอบ smoke test แบบ end-to-end 3 ผู้ให้บริการจริงผ่าน CLI
├── src/
│   ├── db/                      # สคีมา SQLite WAL และธุรกรรมของบอร์ด
│   ├── drivers/                 # ไดรเวอร์ agy, claude, codex, การค้นหาแค็ตตาล็อก และตัวแยกวิเคราะห์กิจกรรมสด
│   ├── mcp/                     # เซิร์ฟเวอร์ stdio MCP แบบรวมสำหรับสมาชิก + coordinator และสคีมาเครื่องมือ
│   ├── orchestrator/            # ตัวรัน, การแยก worktree, ค่าเริ่มต้นบทบาท, ตัวโหลดพรีเซ็ต, CLI ของ coordinator
│   ├── sidecar/                 # เซิร์ฟเวอร์ HTTP/SSE, สแนปช็อตแบบอ่านอย่างเดียว, API ของ diff และเว็บ UI แบบ zero-build
│   └── vendor/                  # รันไทม์ pure ESM ขนาดเล็กที่บันเดิลมาในตัว (zod / yaml) สำหรับการใช้งานแบบไม่ต้องติดตั้ง dependency
├── tests/                       # ชุดทดสอบเนทีฟของ Node (การทดสอบ unit และ integration 79 รายการ)
└── docs/                        # ข้อมูลจำเพาะตามไมล์สโตนและบันทึกการพัฒนา (M1–M3)
```

---

## การพัฒนาและการตรวจสอบ

```bash
# ตรวจสอบชนิดข้อมูลด้วย TypeScript
npm run typecheck

# รันชุดทดสอบ unit และ integration แบบออฟไลน์ทั้งหมด (79 การทดสอบ, Git จริง + SQLite WAL + MCP + การติดตั้งแบบ zero-dep + HTTP/SSE)
npm test

# ตรวจสอบความถูกต้องของ manifest ปลั๊กอิน Antigravity อย่างเข้มงวด
agy plugin validate . --strict --json

# ตัวเลือกเพิ่มเติม: รัน smoke test ข้ามผู้ให้บริการแบบสด (เรียกใช้ CLI ของ agy / claude / codex จริง)
npm run smoke
```

## ขอบเขตความปลอดภัยและความมั่นคง

- **Sidecar เฉพาะ Loopback**: ผูกกับ `127.0.0.1` อย่างเคร่งครัด ตรวจสอบส่วนหัว `Host`/`Origin` แบบ loopback บังคับใช้ `X-Sidecar-Token` ในเส้นทาง `POST` ที่แก้ไขสถานะทั้งหมด จำกัดขนาดเพย์โหลดคำขอ และมาพร้อม CSP ที่เข้มงวดโดยไม่มี sink ของ `innerHTML`
- **ไม่มีการรั่วไหลของข้อมูลรับรอง**: การค้นหาแค็ตตาล็อกในเครื่องจะอ่านเฉพาะฟิลด์ model/effort ที่อยู่ใน whitelist เท่านั้น และไม่ดึงหรือเปิดเผย API keys, โทเค็นยืนยันตัวตน หรือ base URLs แบบกำหนดเองเด็ดขาด
- **การเข้าถึงระบบไฟล์อย่างปลอดภัย**: การอ่านไฟล์ที่ป้องกัน symlink (`O_NOFOLLOW`, `nlink === 1`), การกักกันพาธ worktree อย่างเข้มงวดภายใน `.x-swarm/wt/` และการตรวจสอบ SQLite แบบอ่านอย่างเดียว `immutable=1` เมื่อไม่มี WAL ที่ทำงานอยู่
- **การทำความสะอาดที่ไม่ทำลายข้อมูล**: `swarm_finish` ปฏิเสธการลบ worktrees ที่ยังมีไฟล์ค้างแก้ไขหรือยังไม่ได้ merge; การลบ worktree จะดำเนินการต่อก็ต่อเมื่อตรวจสอบการรวมโค้ดผ่าน merge หรือ cherry-pick ที่มีแพตช์เทียบเท่ากันสำเร็จแล้วเท่านั้น
