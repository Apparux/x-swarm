<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin orkestrasi swarm multi-agen lintas vendor untuk Antigravity</strong><br/>
  Desain buta · Audit red-team adversarial · Git worktree terisolasi · Papan Sidecar native · Tunggu idle nol-token
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <strong>Bahasa Indonesia</strong> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Ringkasan

**X-Swarm** (`v0.10.0`) adalah plugin [Antigravity](https://antigravity.google) + antarmuka Sidecar native (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) yang mengorkestrasi agen pengkodean lintas vendor (**Antigravity CLI `agy`**, **Claude Code `claude`**, dan **Codex CLI `codex`**) melalui papan pesan SQLite WAL append-only bersama dan server stdio MCP terpadu.

Setiap peran—**Coordinator**, **Workers**, dan **Verifiers**—dapat ditetapkan secara bebas atau ditukar langsung (hot-swap) lintas vendor, didukung oleh penemuan otomatis kapabilitas CLI lokal, gerbang audit prinsip pertama yang ketat, Git worktree terisolasi, serta kebangkitan pemulihan sesi berbasis `@mention`.

## Fitur Utama

- **Daftar Anggota Hot-Swappable Lintas Vendor (`agy` / `claude` / `codex`)**
  - Meluncurkan worker dan verifier bernama secara dinamis sesuai permintaan (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) dengan pool rotasi worker lintas vendor, atau memuat roster YAML deklaratif (`.x-swarm/roster.yaml`, `roster.yaml`, atau `presets/full-roster.yaml`).
  - Mengganti vendor, model, atau tingkat upaya penalaran (reasoning effort) anggota yang sedang idle secara langsung melalui MCP atau antarmuka Sidecar (pergantian vendor yang sama mempertahankan `session_id`; pergantian lintas vendor mereset status sesi dan pengaturan effort yang tidak kompatibel secara bersih).
  - Menjalankan vendor mana pun (`agy`, `claude`, atau `codex`) sebagai **Coordinator** melalui runner CLI mandiri (`npm run coordinate`) atau langsung dari panel `Members` di Sidecar.
- **Penemuan Otomatis CLI Lokal & Pencocokan Reasoning Effort Per-Model**
  - Memeriksa konfigurasi lokal secara otomatis tanpa hardcode model usang atau mengekspos kredensial:
    - **`agy`**: membaca `~/.gemini/antigravity-cli/settings.json` + `agy models` (di-cache dengan pembaruan latar belakang single-flight), mengelompokkan varian effort tersemat berdasarkan famili (misalnya `gemini-4-neon-*`), dan menonaktifkan kontrol effort untuk model non-bertingkat (misalnya varian Orchestrator).
    - **`claude`**: ekstraksi berbasis daftar putih saja dari `~/.claude/settings.json` (`model`, pemetaan alias `ANTHROPIC_DEFAULT_*_MODEL`, dan `effortLevel` per model), dibatasi ketat pada effort yang didukung Claude (`low`–`max`, tidak pernah `none`). Tidak pernah membaca atau mengekspos token atau base URL.
    - **`codex`**: membaca `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, mencocokkan `supported_reasoning_levels` per model secara persis (termasuk `ultra` dan `persistent` jika didukung).
  - Pengaturan bawaan membiarkan model dan effort tidak disetel (`null`) agar setiap driver mewarisi konfigurasi CLI lokal Anda secara mulus kecuali ditimpa secara eksplisit.
- **Desain Buta & Penjagaan Gerbang Audit Adversarial**
  - **Isolasi buta yang ditegakkan SQL** (`DESIGN_BLIND`): worker mengirimkan draf melalui `blind_submit` (`blind_locked = 1`), tidak terlihat oleh rekan lain hingga semua anggota yang diharapkan mengirimkan drafnya dan koordinator memicu `blind_reveal` secara atomik.
  - **Verifier Mode Ganda**:
    - **`readonly` (V1)**: falsifikasi statis berbasis prinsip pertama & diff—tanpa penulisan berkas, tanpa perintah shell.
    - **`verify` (V2)**: eksekusi pengujian/regresi yang menargetkan worktree worker tertentu (`target_member_id`)—memblokir pengeditan berkas bisnis di ketiga CLI dan mengambil snapshot `HEAD` + `git status` sebelum/sesudah eksekusi untuk mendeteksi pencemaran workspace.
  - **Putusan Empat Status & Pemutus Sirkuit 3 Putaran**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER`, dan `APPROVE`. Mencapai 3 putaran `ACCEPT_FIX` yang berbeda pada tahap yang sama secara otomatis mengubah status swarm menjadi `HALTED` dan memblokir semua pengiriman tugas berikutnya.
  - **Penegakan Stop-Hook**: `hooks/stop-audit-check.mjs` mencegah penyelesaian prematur ketika `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, integrasi worktree yang bersih, atau `swarm_finish` belum terpenuhi.
- **Git Worktree Paralel Terisolasi**
  - Setiap worker `write` bekerja di checkout `.x-swarm/wt/<swarm_id>/<member_id>` miliknya sendiri pada cabang `x-swarm/<swarm_id>/<member_id>`, mencegah bentrokan berkas selama eksekusi paralel.
  - `swarm_finish` memverifikasi kedua persetujuan audit, status worktree yang bersih, serta integrasi `git merge` / `git cherry-pick` yang setara sebelum menghapus worktree dan menandai `COMPLETED`.
- **Tunggu Idle Nol-Token & Pemulihan Sesi `@mention`**
  - Proses agen anak langsung keluar setelah setiap giliran (0 token idle, tanpa loop daemon yang berjalan terus-menerus).
  - Melanjutkan percakapan sebelumnya secara persis melalui `agy --conversation`, `claude --resume`, dan `codex exec resume`.
  - Pesan papan publik mem-parsing penyebutan `@member_id` (mengabaikan email dan penyebutan diri sendiri) serta dapat membangunkan dan melanjutkan anggota yang disebut secara otomatis melalui komposer Sidecar, `swarm_dispatch(wake_mentions=true)`, atau `swarm_wake_mentions`, yang dibatasi oleh batas hop dan penjaga baca-saja `PRE_AUDIT`.
- **Streaming Aktivitas Langsung & Papan Sidecar Native**
  - Parser streaming real-time (`src/drivers/activity.ts`) mengekstrak aksi alat langsung (`Reading`, `Editing`, `Running`, `Searching`) dan cuplikan penalaran dari stream `agy`, `claude`, dan `codex`.
  - Antarmuka Sidecar bergaya native tanpa bundler dengan 6 tab: **Overview** (visual swarm piksel, pelacak tahap, pemutus audit), **Board** (pencarian, filter, perbandingan draf buta, putusan, komposer `@mention`), **Members** (pengeditan roster langsung, sinkronisasi katalog lokal, eksekusi coordinator), **Graph** (topologi + pemutaran ulang linimasa langkah demi langkah), **Diff** (commit per worktree langsung & diff berwarna sintaks), dan **Raw** (snapshot SQLite baca-saja tersegmentasi).

---

## Arsitektur

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Ringkasan Arsitektur X-Swarm" width="100%" />
</p>

## Pratinjau Papan Sidecar

Tertanam secara native di panel samping tambahan Antigravity (`AUX_PANE`) dengan pembaruan SSE langsung, status swarm lebah piksel, dan 6 tampilan interaktif (klik gambar mana saja untuk resolusi penuh 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Tab Overview" width="100%" /><br/>
      <strong>Overview · Tahap &amp; Aktivitas Langsung</strong><br/>
      <sub>Penanda fase, telemetri alat streaming, utas kerja &amp; gerbang audit</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Tab Board" width="100%" /><br/>
      <strong>Board · Draf Buta &amp; Putusan</strong><br/>
      <sub>Perbandingan pengungkapan buta atomik, perutean <code>@mention</code> &amp; keputusan red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Tab Members" width="100%" /><br/>
      <strong>Members · Roster Multi-Vendor</strong><br/>
      <sub>Mode <code>write</code> / <code>readonly</code> / <code>verify</code>, worktree terisolasi &amp; sesi langsung</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Katalog Lokal &amp; Default Peran" width="100%" /><br/>
      <strong>Catalog · Penemuan Otomatis Lokal</strong><br/>
      <sub>Memeriksa otomatis konfigurasi <code>agy</code> / <code>claude</code> / <code>codex</code> dengan pencocokan effort per model</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graf Hive &amp; Pemutaran Ulang" width="100%" /><br/>
      <strong>Graph · Topologi Hive &amp; Pemutaran Ulang</strong><br/>
      <sub>Tampilan Hive / Mentions, tautan putusan &amp; penggeser linimasa langkah demi langkah</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Pelacak Diff Worktree" width="100%" /><br/>
      <strong>Diff · Pelacak Worktree Langsung</strong><br/>
      <sub>Riwayat commit per cabang, statistik +/- &amp; unified diff berwarna sintaks</sub>
    </td>
  </tr>
</table>

---

## Tahap & Gerbang Alur Kerja

| Tahap | Tujuan | Gerbang / Jaminan |
|---|---|---|
| **1. `DESIGN_BLIND`** | Proposal independen paralel dari worker lintas vendor | Draf tetap berstatus `blind_locked = 1` di SQLite hingga setiap anggota yang diharapkan mengirim; `blind_reveal` atomik membuka kunci semua draf sekaligus. |
| **2. `PRE_AUDIT`** | Tinjauan rencana adversarial sebelum kode bisnis apa pun ditulis | Coordinator mencatat keputusan `cast_verdict` individual (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Pengiriman tugas `write` tetap diblokir hingga coordinator menerbitkan `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Pengkodean paralel di Git worktree terisolasi | Satu worktree untuk setiap worker mode write (`.x-swarm/wt/<swarm_id>/<member_id>`). Umpan balik pengguna diteruskan apa adanya melalui `swarm_resume_feedback` menggunakan `session_id` tersimpan. |
| **4. `FINAL_AUDIT`** | Inspeksi diff nyata (`V1`) + regresi uji worktree target (`V2`) | Verifier memeriksa `get_worktree_diff` dan/atau menjalankan pengujian dalam mode `verify` (`target_member_id`). Memerlukan `FINAL_AUDIT APPROVE` dari coordinator tepat setelah `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick ke cabang target, jalankan regresi, bersihkan | `swarm_finish` memverifikasi integrasi cabang dan checkout bersih sebelum menghapus worktree/cabang. Tahap mana pun yang mencapai 3 putaran `ACCEPT_FIX` berbeda akan berhenti (`HALTED`) untuk intervensi manusia. |

---

## Prasyarat

- **Node.js 24+** (diuji pada Node `v25.9.0`; menggunakan stripping TypeScript bawaan dan `node:sqlite`)
- **Git** (dengan dukungan `git worktree`)
- **Antigravity** (Aplikasi Desktop dan/atau `agy` CLI)
- CLI lokal terpasang dan terautentikasi untuk vendor yang ingin Anda orkestrasi:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Instalasi & Pencopotan

### Instalasi Satu Baris (Direkomendasikan, Tanpa Dependensi Runtime)

Tidak perlu clone manual atau `npm install`—pasang langsung melalui perintah plugin resmi Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Verifikasi instalasi:

```bash
agy plugin list
```

> X-Swarm membundel helper runtime pure ESM yang minimal dan tanpa dependensi transitif (`src/vendor/`, lihat [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), sehingga `/xswarm`, server MCP Coordinator, Stop hook, dan papan Sidecar bawaan langsung berfungsi siap pakai.

### Perbarui Plugin

```bash
# Jalankan ulang perintah instalasi untuk memperbarui secara otomatis
agy plugin install https://github.com/Apparux/x-swarm

# Atau tarik pembaruan secara inkremental (lebih cepat)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Instalasi dari Sumber Lokal (Untuk Pengembangan)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Pasang dependensi dev hanya saat menjalankan `npm run typecheck` atau `npm test`:

```bash
npm install
```

Opsi pemasangan lokal lainnya:

```bash
# Instalasi lingkup workspace
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Mode symlink (catatan: beberapa versi agy mungkin melewati symlink lintas-root; utamakan mode sinkronisasi bawaan)
node scripts/install-plugin.mjs --mode symlink
```

### Pencopotan Lengkap

#### 1. Copot Plugin

```bash
# Jika dipasang melalui `agy plugin install`:
agy plugin uninstall x-swarm

# Jika dipasang dari sumber lokal melalui `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Tambahkan `--scope workspace --target /path/to/your-repo` untuk pemasangan lingkup workspace)
```

> Anda juga dapat menonaktifkan atau mencopot **X-Swarm** langsung dari panel **Plugins / Customizations** di aplikasi desktop Antigravity.

#### 2. (Opsional) Hapus Pengaturan Bawaan Lokal & Cache Model Persisten

```bash
# Hapus pengaturan bawaan peran global tersimpan (defaults.json) dan cache penemuan model agy
rm -rf ~/.gemini/config/x-swarm

# Hapus skill pintasan duplikat lama jika masih tersisa dari versi sebelumnya
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Opsional) Bersihkan State Swarm, Worktree & Branch Tingkat Proyek

> ⚠️ **Peringatan**: Pastikan semua perubahan branch worker yang diinginkan telah di-merge sebelum membersihkan.

```bash
cd /path/to/your-git-repo

# Hapus worktree x-swarm yang tersisa
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Hapus branch x-swarm/* yang tersisa (berfungsi di macOS dan Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Hapus database papan lokal, rencana, dan direktori runtime
rm -rf .x-swarm
```

#### 4. Verifikasi Penghapusan Bersih

```bash
agy plugin list --json   # Pastikan x-swarm tidak lagi terdaftar
```

---

## Penggunaan

### 1. Memulai Swarm di dalam Antigravity

Di obrolan repositori Git mana pun di dalam Antigravity, panggil secara eksplisit:

```text
/xswarm <describe your task and acceptance criteria>
```

> **Perlindungan Kuota**: X-Swarm tidak pernah menginisialisasi diri sendiri atau menjalankan CLI eksternal selama obrolan biasa. Alat hanya aktif ketika Anda menjalankan `/xswarm` (atau `/x-swarm:xswarm`) secara eksplisit atau ketika repositori sudah memiliki swarm `ACTIVE` di `.x-swarm/board.db`.

### 2. Mengonfigurasi Pengaturan Bawaan atau Roster Kustom

- **Roster Dinamis (Bawaan)**: Buka **X-Swarm** Sidecar → tab **Members** untuk memeriksa model yang ditemukan secara lokal dan mengonfigurasi Coordinator bawaan, pool rotasi Worker lintas vendor, serta strategi Verifier. Pengaturan disimpan ke `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` Deklaratif**: Letakkan `.x-swarm/roster.yaml` (atau `roster.yaml`) di root repositori Anda, atau berikan `preset_path` (misalnya `presets/full-roster.yaml`) ke `swarm_init`.

Contoh ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = warisi default CLI lokal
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

### 3. Menjalankan Vendor Mana Pun sebagai Coordinator melalui CLI

Luncurkan giliran Coordinator mandiri menggunakan `claude`, `codex`, atau `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Flag umum: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Membangunkan & Melanjutkan Agen dengan `@mention`

- **Dari Papan Sidecar**: Klik **Post (发帖)** di tab **Board**, klik chip `@member` atau ketik `@worker_a ...`, biarkan **Auto-wake** tercentang, lalu kirim. Agen idle yang disebut akan langsung bangun dengan `session_id` tersimpannya dan keluar setelah selesai.
- **Antar Agen**: Berikan `wake_mentions: true` pada `swarm_dispatch`, atau picu secara manual `swarm_wake_mentions(event_id)` dari coordinator.

### 5. Pratinjau Sidecar Mandiri

Anda juga dapat menjalankan UI web Sidecar di luar Antigravity untuk debugging:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Struktur Proyek

```text
x-swarm/
├── plugin.json                  # Manifes plugin Antigravity (v0.10.0)
├── mcp_config.json              # Definisi server MCP Coordinator
├── hooks.json                   # Pendaftaran Stop-hook
├── assets/
│   ├── logo.svg                 # Ikon plugin
│   ├── architecture.jpg         # Diagram ringkasan arsitektur
│   └── screenshots/             # Tangkapan layar panel Sidecar UI
├── skills/xswarm/SKILL.md       # Instruksi alur kerja coordinator /xswarm
├── rules/gatekeeper.md          # Aturan audit prinsip pertama & gatekeeper
├── hooks/stop-audit-check.mjs   # Gerbang audit & penyelesaian worktree Stop-hook
├── presets/                     # Preset YAML bawaan (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifes Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # Penginstal sync/symlink aman untuk global & workspace
│   └── smoke-test.ts            # Uji smoke CLI 3-vendor end-to-end langsung
├── src/
│   ├── db/                      # Skema SQLite WAL & transaksi papan
│   ├── drivers/                 # Driver agy, claude, codex, penemuan katalog & parser aktivitas langsung
│   ├── mcp/                     # Server stdio MCP terpadu member + coordinator & skema alat
│   ├── orchestrator/            # Runner, isolasi worktree, default peran, pemuat preset, CLI coordinator
│   ├── sidecar/                 # Server HTTP/SSE, snapshot baca-saja, API diff & web UI tanpa build
│   └── vendor/                  # Runtime pure ESM minimal bawaan (zod / yaml) untuk penggunaan tanpa instalasi
├── tests/                       # Rangkaian pengujian native Node (79 uji unit & integrasi)
└── docs/                        # Spesifikasi tonggak & catatan implementasi (M1–M3)
```

---

## Pengembangan & Verifikasi

```bash
# Pemeriksaan tipe dengan TypeScript
npm run typecheck

# Jalankan seluruh rangkaian uji unit & integrasi offline (79 pengujian, Git asli + SQLite WAL + MCP + instalasi tanpa dependensi + HTTP/SSE)
npm test

# Validasi manifes plugin Antigravity secara ketat
agy plugin validate . --strict --json

# Opsional: jalankan uji smoke lintas vendor langsung (memanggil CLI agy / claude / codex asli)
npm run smoke
```

## Keamanan & Batas Keselamatan

- **Sidecar khusus loopback**: mengikat secara ketat ke `127.0.0.1`, memvalidasi header `Host`/`Origin` loopback, mewajibkan `X-Sidecar-Token` pada semua rute `POST` yang mengubah state, membatasi ukuran payload permintaan, serta menyertakan CSP ketat tanpa sink `innerHTML`.
- **Tanpa Kebocoran Kredensial**: penemuan katalog lokal hanya membaca field model/effort yang ada dalam daftar putih dan tidak pernah mengekstrak atau mengekspos kunci API, token autentikasi, atau base URL kustom.
- **Akses Sistem Berkas Aman**: pembacaan berkas tahan symlink (`O_NOFOLLOW`, `nlink === 1`), pembatasan ketat jalur worktree di dalam `.x-swarm/wt/`, dan inspeksi SQLite baca-saja `immutable=1` saat tidak ada WAL aktif.
- **Pembersihan Non-destruktif**: `swarm_finish` menolak menghapus worktree yang kotor atau belum di-merge; penghapusan worktree hanya dijalankan setelah memverifikasi merge atau integrasi cherry-pick yang setara patch.
