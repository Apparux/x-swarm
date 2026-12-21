<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Pemalam orkestrasi swarm berbilang ejen rentas vendor untuk Antigravity</strong><br/>
  Reka bentuk buta · Audit red-team adversarial · Git worktree terasing · Papan Sidecar asli · Menunggu melahu sifar-token
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <strong>Bahasa Melayu</strong>
</p>

---

## Gambaran Keseluruhan

**X-Swarm** (`v0.10.0`) ialah pemalam [Antigravity](https://antigravity.google) + antara muka Sidecar asli (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) yang mengorkestrasi ejen pengekodan rentas vendor (**Antigravity CLI `agy`**, **Claude Code `claude`**, dan **Codex CLI `codex`**) melalui papan mesej SQLite WAL tambah-sahaja berkongsi dan pelayan stdio MCP bersepadu.

Setiap peranan—**Coordinator**, **Workers**, dan **Verifiers**—boleh ditugaskan secara bebas atau ditukar panas (hot-swap) merentas vendor, disokong oleh penemuan automatik keupayaan CLI setempat, gerbang audit prinsip pertama yang ketat, Git worktree terasing, serta kebangkitan penyambungan sesi berasaskan `@mention`.

## Ciri Utama

- **Senarai Anggota Boleh Tukar Panas Rentas Vendor (`agy` / `claude` / `codex`)**
  - Melancarkan worker dan verifier bernama secara dinamik mengikut permintaan (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) dengan kolam penggiliran worker rentas vendor, atau memuatkan roster YAML deklaratif (`.x-swarm/roster.yaml`, `roster.yaml`, atau `presets/full-roster.yaml`).
  - Menukar vendor, model, atau tahap usaha penaakulan (reasoning effort) mana-mana ahli yang melahu secara langsung melalui MCP atau antara muka Sidecar (penukaran vendor yang sama mengekalkan `session_id`; penukaran rentas vendor menetapkan semula keadaan sesi dan tetapan effort yang tidak serasi dengan bersih).
  - Menjalankan mana-mana vendor (`agy`, `claude`, atau `codex`) sebagai **Coordinator** melalui pelari CLI kendiri (`npm run coordinate`) atau terus daripada anak tetingkap `Members` Sidecar.
- **Penemuan Automatik CLI Setempat & Pemadanan Reasoning Effort Per-Model**
  - Menyiasat konfigurasi setempat secara automatik tanpa mengekod keras model lapuk atau mendedahkan bukti kelayakan:
    - **`agy`**: membaca `~/.gemini/antigravity-cli/settings.json` + `agy models` (dicache dengan muat semula latar belakang single-flight), mengumpulkan varian effort terbina mengikut keluarga (cth., `gemini-4-neon-*`) dan menyahdayakan kawalan effort bagi model bukan berperingkat (cth., varian Orchestrator).
    - **`claude`**: pengekstrakan senarai putih sahaja daripada `~/.claude/settings.json` (`model`, pemetaan alias `ANTHROPIC_DEFAULT_*_MODEL`, dan `effortLevel` per-model), dihadkan secara ketat kepada effort yang disokong oleh Claude (`low`–`max`, tidak sekali-kali `none`). Tidak pernah membaca atau mendedahkan token atau base URL.
    - **`codex`**: membaca `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, memadankan `supported_reasoning_levels` per-model dengan tepat (termasuk `ultra` dan `persistent` apabila disokong).
  - Tetapan lalai terbina membiarkan model dan effort tidak ditetapkan (`null`) supaya setiap pemacu mewarisi konfigurasi CLI setempat anda secara lancar melainkan ditulis ganti secara eksplisit.
- **Reka Bentuk Buta & Pengawasan Gerbang Audit Adversarial**
  - **Pengasingan buta dikuatkuasakan SQL** (`DESIGN_BLIND`): worker menghantar draf melalui `blind_submit` (`blind_locked = 1`), tidak kelihatan kepada rakan sejawat sehingga semua ahli yang dijangkakan menghantar draf dan coordinator mencetuskan `blind_reveal` secara atomik.
  - **Verifier Dwi-Mod**:
    - **`readonly` (V1)**: pemalsuan statik prinsip pertama & diff—tiada penulisan fail, tiada arahan shell.
    - **`verify` (V2)**: pelaksanaan ujian/regresi yang menyasarkan worktree worker tertentu (`target_member_id`)—menyekat suntingan fail perniagaan merentas ketiga-tiga CLI dan mengambil petikan `HEAD` + `git status` sebelum/selepas pelaksanaan untuk mengesan pencemaran ruang kerja.
  - **Keputusan Empat Keadaan & Pemutus Litar 3 Pusingan**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER`, dan `APPROVE`. Mencapai 3 pusingan `ACCEPT_FIX` berbeza dalam peringkat yang sama akan menetapkan swarm kepada `HALTED` secara automatik dan menyekat semua penghantaran tugasan seterusnya.
  - **Penguatkuasaan Stop-Hook**: `hooks/stop-audit-check.mjs` menghalang penyiapan pramatang apabila `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, integrasi worktree yang bersih, atau `swarm_finish` tiada.
- **Git Worktree Selari Terasing**
  - Setiap worker `write` beroperasi dalam checkout `.x-swarm/wt/<swarm_id>/<member_id>` miliknya sendiri pada cabang `x-swarm/<swarm_id>/<member_id>`, mengelakkan perlanggaran fail semasa pelaksanaan selari.
  - `swarm_finish` mengesahkan kedua-dua kelulusan audit, keadaan worktree yang bersih, dan integrasi `git merge` / `git cherry-pick` yang setara sebelum membuang worktree dan menandakan `COMPLETED`.
- **Menunggu Melahu Sifar-Token & Penyambungan Sesi `@mention`**
  - Proses ejen anak keluar serta-merta selepas setiap giliran (0 token melahu, tiada gelung daemon yang berjalan lama).
  - Menyambung semula perbualan terdahulu dengan tepat melalui `agy --conversation`, `claude --resume`, dan `codex exec resume`.
  - Mesej papan awam menghuraikan sebutan `@member_id` (mengabaikan e-mel dan sebutan kendiri) dan boleh membangunkan serta menyambung semula ahli yang disebut secara automatik melalui penggubah Sidecar, `swarm_dispatch(wake_mentions=true)`, atau `swarm_wake_mentions`, yang dihadkan oleh had hop dan pengawal baca-sahaja `PRE_AUDIT`.
- **Penstriman Aktiviti Langsung & Papan Sidecar Asli**
  - Penghurai penstriman masa nyata (`src/drivers/activity.ts`) mengekstrak tindakan alat langsung (`Reading`, `Editing`, `Running`, `Searching`) dan petikan penaakulan daripada strim `agy`, `claude`, dan `codex`.
  - UI Sidecar bergaya asli tanpa bundler dengan 6 tab: **Overview** (visual swarm piksel, penjejak peringkat, pemutus audit), **Board** (carian, penapis, perbandingan draf buta, keputusan, penggubah `@mention`), **Members** (penyuntingan roster langsung, penyegerakan katalog setempat, larian coordinator), **Graph** (topologi + main semula garis masa langkah demi langkah), **Diff** (komit per-worktree langsung & diff berwarna sintaks), dan **Raw** (petikan SQLite baca-sahaja bersegmen).

---

## Seni Bina

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Gambaran Keseluruhan Seni Bina X-Swarm" width="100%" />
</p>

## Pratonton Papan Sidecar

Terbenam secara asli dalam anak tetingkap sisi tambahan Antigravity (`AUX_PANE`) dengan kemas kini SSE langsung, status swarm lebah piksel, dan 6 paparan interaktif (klik mana-mana imej untuk resolusi penuh 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Tab Overview" width="100%" /><br/>
      <strong>Overview · Peringkat &amp; Aktiviti Langsung</strong><br/>
      <sub>Penjejak fasa, telemetri alat penstriman, bebenang kerja &amp; gerbang audit</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Tab Board" width="100%" /><br/>
      <strong>Board · Draf Buta &amp; Keputusan</strong><br/>
      <sub>Perbandingan pendedahan buta atomik, penghalaan <code>@mention</code> &amp; keputusan red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Tab Members" width="100%" /><br/>
      <strong>Members · Roster Berbilang Vendor</strong><br/>
      <sub>Mod <code>write</code> / <code>readonly</code> / <code>verify</code>, worktree terasing &amp; sesi langsung</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Katalog Setempat &amp; Lalai Peranan" width="100%" /><br/>
      <strong>Catalog · Penemuan Automatik Setempat</strong><br/>
      <sub>Menyiasat automatik konfigurasi <code>agy</code> / <code>claude</code> / <code>codex</code> dengan pemadanan effort per-model</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graf Hive &amp; Main Semula" width="100%" /><br/>
      <strong>Graph · Topologi Hive &amp; Main Semula</strong><br/>
      <sub>Paparan Hive / Mentions, pautan keputusan &amp; penggelongsor garis masa langkah demi langkah</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Penjejak Diff Worktree" width="100%" /><br/>
      <strong>Diff · Penjejak Worktree Langsung</strong><br/>
      <sub>Sejarah komit per-cabang, statistik +/- &amp; unified diff berwarna sintaks</sub>
    </td>
  </tr>
</table>

---

## Peringkat & Gerbang Aliran Kerja

| Peringkat | Tujuan | Gerbang / Jaminan |
|---|---|---|
| **1. `DESIGN_BLIND`** | Cadangan bebas selari daripada worker rentas vendor | Draf kekal `blind_locked = 1` dalam SQLite sehingga setiap ahli yang dijangkakan menghantar; `blind_reveal` atomik membuka kunci semua draf serentak. |
| **2. `PRE_AUDIT`** | Semakan pelan adversarial sebelum sebarang kod perniagaan ditulis | Coordinator merekodkan keputusan `cast_verdict` individu (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Penghantaran `write` kekal disekat sehingga coordinator mengeluarkan `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Pengekodan selari dalam Git worktree terasing | Satu worktree bagi setiap worker mod write (`.x-swarm/wt/<swarm_id>/<member_id>`). Maklum balas pengguna disampaikan secara verbatim melalui `swarm_resume_feedback` menggunakan `session_id` yang disimpan. |
| **4. `FINAL_AUDIT`** | Pemeriksaan diff sebenar (`V1`) + regresi ujian worktree sasaran (`V2`) | Verifier memeriksa `get_worktree_diff` dan/atau menjalankan ujian dalam mod `verify` (`target_member_id`). Memerlukan `FINAL_AUDIT APPROVE` coordinator secara ketat selepas `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick ke cabang sasaran, jalankan regresi, bersihkan | `swarm_finish` mengesahkan integrasi cabang dan checkout bersih sebelum memadamkan worktree/cabang. Mana-mana peringkat yang mencapai 3 pusingan `ACCEPT_FIX` berbeza akan berhenti (`HALTED`) untuk campur tangan manusia. |

---

## Prasyarat

- **Node.js 24+** (diuji pada Node `v25.9.0`; menggunakan penanggalan TypeScript terbina dan `node:sqlite`)
- **Git** (dengan sokongan `git worktree`)
- **Antigravity** (Aplikasi Desktop dan/atau `agy` CLI)
- CLI setempat dipasang dan disahkan untuk vendor yang ingin anda orkestrasi:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Pemasangan & Penyahpasangan

### Pemasangan Satu Baris (Disyorkan, Sifar Kebergantungan Masa Jalan)

Tidak perlu klon manual atau `npm install`—pasang terus melalui arahan pemalam rasmi Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Sahkan pemasangan:

```bash
agy plugin list
```

> X-Swarm membundel pembantu masa jalan pure ESM yang minimum dan tanpa kebergantungan transitif (`src/vendor/`, lihat [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), jadi `/xswarm`, pelayan MCP Coordinator, Stop hook, dan papan Sidecar asli berfungsi serta-merta.

### Kemas Kini Pemalam

```bash
# Jalankan semula arahan pemasangan untuk mengemas kini secara automatik
agy plugin install https://github.com/Apparux/x-swarm

# Atau tarik kemas kini secara berperingkat (lebih pantas)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Pemasangan Sumber Setempat (Untuk Pembangunan)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Pasang kebergantungan pembangunan hanya apabila menjalankan `npm run typecheck` atau `npm test`:

```bash
npm install
```

Pilihan lekap setempat yang lain:

```bash
# Pemasangan skop ruang kerja
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Mod symlink (nota: sesetengah versi agy mungkin melangkau symlink rentas-root; utamakan mod segerak lalai)
node scripts/install-plugin.mjs --mode symlink
```

### Penyahpasangan Lengkap

#### 1. Nyahpasang Pemalam

```bash
# Jika dipasang melalui `agy plugin install`:
agy plugin uninstall x-swarm

# Jika dilekap dari sumber setempat melalui `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Tambahkan `--scope workspace --target /path/to/your-repo` untuk lekapan ruang kerja)
```

> Anda juga boleh melumpuhkan atau menyahpasang **X-Swarm** terus daripada panel **Plugins / Customizations** dalam aplikasi desktop Antigravity.

#### 2. (Pilihan) Buang Lalai Setempat Berterusan & Cache Model

```bash
# Buang lalai peranan global tersimpan (defaults.json) dan cache penemuan model agy
rm -rf ~/.gemini/config/x-swarm

# Buang skill pintasan pendua lama jika masih berbaki daripada versi terdahulu
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Pilihan) Bersihkan Keadaan Swarm, Worktree & Cabang Peringkat Projek

> ⚠️ **Amaran**: Pastikan semua perubahan cabang worker yang diingini telah digabungkan sebelum membersihkan.

```bash
cd /path/to/your-git-repo

# Buang mana-mana worktree x-swarm yang berbaki
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Padam cabang x-swarm/* yang berbaki (berfungsi pada kedua-dua macOS dan Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Buang pangkalan data papan setempat, pelan, dan direktori masa jalan
rm -rf .x-swarm
```

#### 4. Sahkan Pembuangan Bersih

```bash
agy plugin list --json   # Sahkan x-swarm tidak lagi disenaraikan
```

---

## Penggunaan

### 1. Mulakan Swarm di dalam Antigravity

Dalam mana-mana sembang repositori Git di dalam Antigravity, panggil secara eksplisit:

```text
/xswarm <describe your task and acceptance criteria>
```

> **Perlindungan Kuota**: X-Swarm tidak pernah memulakan diri sendiri atau melahirkan CLI luaran semasa sembang biasa. Alat hanya diaktifkan apabila anda menjalankan `/xswarm` (atau `/x-swarm:xswarm`) secara eksplisit atau apabila repositori sudah mempunyai swarm `ACTIVE` dalam `.x-swarm/board.db`.

### 2. Konfigurasikan Lalai atau Roster Tersuai

- **Roster Dinamik (Lalai)**: Buka **X-Swarm** Sidecar → tab **Members** untuk memeriksa model yang ditemui secara setempat dan mengkonfigurasi Coordinator lalai, kolam penggiliran Worker rentas vendor, serta strategi Verifier. Tetapan disimpan ke `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` Deklaratif**: Letakkan `.x-swarm/roster.yaml` (atau `roster.yaml`) di root repositori anda, atau hantarkan `preset_path` (cth., `presets/full-roster.yaml`) kepada `swarm_init`.

Contoh ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = warisi lalai CLI setempat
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

### 3. Jalankan Mana-Mana Vendor sebagai Coordinator melalui CLI

Lancarkan giliran Coordinator kendiri menggunakan `claude`, `codex`, atau `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Bendera lazim: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Bangunkan & Sambung Semula Ejen dengan `@mention`

- **Daripada Papan Sidecar**: Klik **Post (发帖)** pada tab **Board**, klik cip `@member` atau taip `@worker_a ...`, biarkan **Auto-wake** ditandakan, dan hantar. Ejen melahu yang disebut akan bangun serta-merta dengan `session_id` tersimpannya dan keluar apabila selesai.
- **Antara Ejen**: Hantarkan `wake_mentions: true` dalam `swarm_dispatch`, atau cetuskan secara manual `swarm_wake_mentions(event_id)` daripada coordinator.

### 5. Pratonton Sidecar Kendiri

Anda juga boleh menjalankan UI web Sidecar di luar Antigravity untuk penyahpepijatan:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Struktur Projek

```text
x-swarm/
├── plugin.json                  # Manifes pemalam Antigravity (v0.10.0)
├── mcp_config.json              # Definisi pelayan MCP Coordinator
├── hooks.json                   # Pendaftaran Stop-hook
├── assets/
│   ├── logo.svg                 # Ikon pemalam
│   ├── architecture.jpg         # Gambar rajah gambaran keseluruhan seni bina
│   └── screenshots/             # Tangkapan skrin panel Sidecar UI
├── skills/xswarm/SKILL.md       # Arahan aliran kerja coordinator /xswarm
├── rules/gatekeeper.md          # Peraturan audit prinsip pertama & gatekeeper
├── hooks/stop-audit-check.mjs   # Gerbang audit & penyiapan worktree Stop-hook
├── presets/                     # Praset YAML terbina (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifes Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # Pemasang sync/symlink selamat untuk global & ruang kerja
│   └── smoke-test.ts            # Ujian smoke CLI 3-vendor hujung-ke-hujung secara langsung
├── src/
│   ├── db/                      # Skema SQLite WAL & transaksi papan
│   ├── drivers/                 # Pemacu agy, claude, codex, penemuan katalog & penghurai aktiviti langsung
│   ├── mcp/                     # Pelayan stdio MCP bersepadu ahli + coordinator & skema alat
│   ├── orchestrator/            # Pelari, pengasingan worktree, lalai peranan, pemuat praset, CLI coordinator
│   ├── sidecar/                 # Pelayan HTTP/SSE, petikan baca-sahaja, API diff & UI web tanpa binaan
│   └── vendor/                  # Masa jalan pure ESM minimum terbina (zod / yaml) untuk penggunaan tanpa pemasangan
├── tests/                       # Suit ujian asli Node (79 ujian unit & integrasi)
└── docs/                        # Spesifikasi pencapaian & nota pelaksanaan (M1–M3)
```

---

## Pembangunan & Pengesahan

```bash
# Semakan jenis dengan TypeScript
npm run typecheck

# Jalankan suit ujian unit & integrasi luar talian penuh (79 ujian, Git sebenar + SQLite WAL + MCP + pemasangan tanpa kebergantungan + HTTP/SSE)
npm test

# Sahkan manifes pemalam Antigravity secara ketat
agy plugin validate . --strict --json

# Pilihan: jalankan ujian smoke rentas vendor secara langsung (memanggil CLI agy / claude / codex sebenar)
npm run smoke
```

## Keselamatan & Sempadan Perlindungan

- **Sidecar Loopback Sahaja**: mengikat secara ketat ke `127.0.0.1`, mengesahkan pengepala `Host`/`Origin` loopback, menguatkuasakan `X-Sidecar-Token` pada semua laluan `POST` yang mengubah keadaan, mengehadkan saiz muatan permintaan, dan membekalkan CSP ketat dengan sifar sink `innerHTML`.
- **Tiada Kebocoran Bukti Kelayakan**: penemuan katalog setempat hanya membaca medan model/effort dalam senarai putih dan tidak pernah mengekstrak atau mendedahkan kunci API, token pengesahan, atau base URL tersuai.
- **Akses Sistem Fail Selamat**: pembacaan fail kalis symlink (`O_NOFOLLOW`, `nlink === 1`), pembendungan laluan worktree yang ketat di dalam `.x-swarm/wt/`, dan pemeriksaan SQLite baca-sahaja `immutable=1` apabila tiada WAL aktif wujud.
- **Pembersihan Tidak Memusnahkan**: `swarm_finish` enggan membuang worktree yang kotor atau belum di-merge; pemadaman worktree hanya diteruskan selepas mengesahkan merge atau integrasi cherry-pick yang setara tampalan.
