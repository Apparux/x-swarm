<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logosu" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Antigravity için çapraz sağlayıcılı çoklu ajan sürü orkestrasyon eklentisi</strong><br/>
  Kör tasarım · Çekişmeli red-team denetimi · İzole Git worktree'leri · Yerleşik Sidecar panosu · Boşta sıfır token beklemesi
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <strong>Türkçe</strong> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Genel Bakış

**X-Swarm** (`v0.10.0`), paylaşımlı bir SQLite WAL yalnızca eklemeli (append-only) mesaj panosu ve birleşik stdio MCP sunucusu üzerinden çapraz sağlayıcılı kodlama ajanlarını (**Antigravity CLI `agy`**, **Claude Code `claude`** ve **Codex CLI `codex`**) orkestre eden bir [Antigravity](https://antigravity.google) eklentisi + yerleşik Sidecar UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) çözümüdür.

Her rol — **Coordinator**, **Workers** ve **Verifiers** — yerel CLI yeteneklerinin otomatik keşfi, katı ilk-prensip denetim kapıları, izole Git worktree'leri ve `@mention` ile oturum sürdüren uyandırmalar sayesinde sağlayıcılar arasında serbestçe atanabilir veya çalışırken değiştirilebilir.

## Temel Özellikler

- **Çapraz Sağlayıcılı Çalışırken Değiştirilebilir Kadro (`agy` / `claude` / `codex`)**
  - Çapraz sağlayıcılı çalışan rotasyon havuzuyla talep üzerine dinamik olarak adlandırılmış çalışanlar ve doğrulayıcılar başlatın (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) ya da bildirimsel YAML kadroları yükleyin (`.x-swarm/roster.yaml`, `roster.yaml` veya `presets/full-roster.yaml`).
  - Boştaki herhangi bir üyenin sağlayıcısını, modelini veya akıl yürütme eforunu (reasoning effort) MCP veya Sidecar UI üzerinden canlı olarak değiştirin (aynı sağlayıcı içi geçişler `session_id` değerini korur; çapraz sağlayıcı geçişleri oturum durumunu ve uyumsuz efor ayarlarını temiz biçimde sıfırlar).
  - Bağımsız CLI çalıştırıcısı (`npm run coordinate`) aracılığıyla veya doğrudan Sidecar `Members` sekmesinden herhangi bir sağlayıcıyı (`agy`, `claude` veya `codex`) **Coordinator** olarak çalıştırın.
- **Yerel CLI Otomatik Keşfi ve Modele Özgü Akıl Yürütme Eforu Eşleştirme**
  - Eski modelleri sabit kodlamadan veya kimlik bilgilerini açığa çıkarmadan yerel yapılandırmaları otomatik olarak tarar:
    - **`agy`**: `~/.gemini/antigravity-cli/settings.json` + `agy models` çıktısını okur (single-flight arka plan yenilemesiyle önbelleklenir), gömülü eforlu varyantları aileye göre gruplar (ör. `gemini-4-neon-*`) ve katmanlı olmayan modellerde (ör. Orchestrator varyantları) efor denetimlerini devre dışı bırakır.
    - **`claude`**: `~/.claude/settings.json` dosyasından yalnızca beyaz liste tabanlı çıkarım yapar (`model`, `ANTHROPIC_DEFAULT_*_MODEL` takma ad eşlemeleri ve modele özgü `effortLevel`), kesinlikle Claude'un desteklediği efor aralıklarıyla (`low`–`max`, asla `none`) sınırlıdır. Token veya base URL bilgilerini asla okumaz ve dışa aktarmaz.
    - **`codex`**: `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json` dosyalarını okur; her model için tam `supported_reasoning_levels` değerlerini (desteklendiği yerlerde `ultra` ve `persistent` dahil) eşleştirir.
  - Yerleşik varsayılanlar, açıkça geçersiz kılınmadıkça her sürücünün yerel CLI yapılandırmanızı sorunsuz biçimde devralması için model ve efor değerlerini atanmamış (`null`) bırakır.
- **Kör Tasarım ve Çekişmeli Denetim Kapısı**
  - **SQL ile zorunlu kör izolasyon** (`DESIGN_BLIND`): çalışanlar taslaklarını `blind_submit` (`blind_locked = 1`) ile gönderir; beklenen tüm üyeler gönderim yapıp koordinatör atomik `blind_reveal` çağrısını tetikleyene kadar diğer üyelere görünmez kalır.
  - **Çift Modlu Doğrulayıcılar**:
    - **`readonly` (V1)**: statik ilk-prensip ve diff yanlışlaması — dosya yazma yok, kabuk komutu yok.
    - **`verify` (V2)**: belirli bir çalışanın worktree'sini (`target_member_id`) hedefleyen test/regresyon yürütmesi — her üç CLI genelinde iş dosyası düzenlemelerini engeller ve çalışma alanı kirlenmesini tespit etmek için yürütme öncesi/sonrası `HEAD` + `git status` anlık görüntüsü alır.
  - **Dört Durumlu Kararlar ve 3 Turluk Devre Kesici**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` ve `APPROVE`. Aynı aşamada 3 ayrı `ACCEPT_FIX` turuna ulaşılması sürüyü otomatik olarak `HALTED` durumuna geçirir ve sonraki tüm görev dağıtımlarını engeller.
  - **Stop-Hook Zorunluluğu**: `hooks/stop-audit-check.mjs`, `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, temiz worktree entegrasyonu veya `swarm_finish` eksik olduğunda erken tamamlanmayı engeller.
- **İzole Paralel Git Worktree'leri**
  - Her `write` çalışanı, paralel yürütme sırasında dosya çakışmalarını önlemek için `x-swarm/<swarm_id>/<member_id>` dalında kendi `.x-swarm/wt/<swarm_id>/<member_id>` kopyasında çalışır.
  - `swarm_finish`, worktree'leri kaldırmadan ve durumu `COMPLETED` olarak işaretlemeden önce her iki denetim onayını, temiz worktree durumunu ve `git merge` / eşdeğer `git cherry-pick` entegrasyonunu doğrular.
- **Boşta Sıfır Token Bekleme ve `@mention` ile Oturum Sürdürme**
  - Alt ajan süreçleri her turdan hemen sonra sonlanır (boşta 0 token, uzun süre çalışan arka plan döngüleri yok).
  - Önceki konuşmaları `agy --conversation`, `claude --resume` ve `codex exec resume` üzerinden birebir sürdürür.
  - Herkese açık pano mesajları `@member_id` bahsetmelerini ayrıştırır (e-postaları ve kendi kendine bahsetmeleri yok sayar) ve Sidecar oluşturucusu, `swarm_dispatch(wake_mentions=true)` veya `swarm_wake_mentions` aracılığıyla bahsedilen üyeleri sıçrama (hop) sınırları ve `PRE_AUDIT` salt-okunur korumaları altında otomatik olarak uyandırıp sürdürebilir.
- **Canlı Etkinlik Akışı ve Yerleşik Sidecar Panosu**
  - Gerçek zamanlı akış ayrıştırıcısı (`src/drivers/activity.ts`), `agy`, `claude` ve `codex` akışlarından canlı araç eylemlerini (`Reading`, `Editing`, `Running`, `Searching`) ve akıl yürütme parçacıklarını çıkarır.
  - Paketleyici gerektirmeyen (zero-bundler), yerleşik görünümlü 6 sekmeli Sidecar UI: **Overview** (piksel sürü görseli, aşama izleyicisi, denetim kesicisi), **Board** (arama, filtreler, kör taslak karşılaştırması, kararlar, `@mention` oluşturucusu), **Members** (canlı kadro düzenleme, yerel katalog eşitlemesi, koordinatör çalıştırma), **Graph** (topoloji + adım adım zaman çizelgesi tekrarı), **Diff** (worktree başına canlı commit'ler ve sözdizimi renklendirmeli diff'ler) ve **Raw** (bölümlenmiş salt-okunur SQLite anlık görüntüsü).

---

## Mimari

<p align="center">
  <img src="../../assets/architecture.jpg" alt="X-Swarm Mimari Genel Bakışı" width="100%" />
</p>

## Sidecar Panosu Önizlemesi

Antigravity'nin yardımcı yan bölmesine (`AUX_PANE`) yerleşik olarak entegre edilmiş olup canlı SSE güncellemeleri, piksel arılı sürü durumu ve 6 etkileşimli görünüm sunar (tam 2x çözünürlük için herhangi bir görsele tıklayın):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Overview sekmesi" width="100%" /><br/>
      <strong>Overview · Aşamalar ve Canlı Etkinlik</strong><br/>
      <sub>Faz adım izleyicisi, akışlı araç telemetrisi, iş parçacıkları ve denetim kapıları</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Board sekmesi" width="100%" /><br/>
      <strong>Board · Kör Taslaklar ve Kararlar</strong><br/>
      <sub>Atomik kör açılım karşılaştırması, <code>@mention</code> yönlendirmesi ve red-team kararları</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Members sekmesi" width="100%" /><br/>
      <strong>Members · Çok Sağlayıcılı Kadro</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> modları, izole worktree'ler ve canlı oturumlar</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Yerel Katalog ve Rol Varsayılanları" width="100%" /><br/>
      <strong>Catalog · Yerel Otomatik Keşif</strong><br/>
      <sub>Modele özgü efor eşleştirme ile <code>agy</code> / <code>claude</code> / <code>codex</code> yapılandırmalarını otomatik tarar</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph Kovan ve Tekrar Oynatma" width="100%" /><br/>
      <strong>Graph · Kovan Topolojisi ve Tekrar Oynatma</strong><br/>
      <sub>Hive / Mentions görünümleri, karar bağlantıları ve adım adım zaman çizelgesi kaydırıcısı</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Diff Worktree İzleyicisi" width="100%" /><br/>
      <strong>Diff · Canlı Worktree İzleyicisi</strong><br/>
      <sub>Dal başına commit geçmişi, +/- istatistikleri ve sözdizimi renklendirmeli unified diff'ler</sub>
    </td>
  </tr>
</table>

---

## İş Akışı Aşamaları ve Kapılar

| Aşama | Amaç | Kapı / Garanti |
|---|---|---|
| **1. `DESIGN_BLIND`** | Çapraz sağlayıcılı çalışanlardan paralel bağımsız öneriler | Beklenen her üye gönderim yapana kadar taslaklar SQLite'ta `blind_locked = 1` olarak kalır; atomik `blind_reveal` tüm taslakların kilidini aynı anda açar. |
| **2. `PRE_AUDIT`** | Herhangi bir iş kodu yazılmadan önce çekişmeli plan incelemesi | Koordinatör tekil `cast_verdict` kararlarını kaydeder (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Koordinatör `PRE_AUDIT APPROVE` verene kadar yazma (`write`) görevlendirmeleri engelli kalır. |
| **3. `EXECUTION`** | İzole Git worktree'lerinde paralel kodlama | Her `write` çalışanı için bir worktree (`.x-swarm/wt/<swarm_id>/<member_id>`). Kullanıcı geri bildirimi, kayıtlı `session_id` kullanılarak `swarm_resume_feedback` üzerinden kelimesi kelimesine aktarılır. |
| **4. `FINAL_AUDIT`** | Gerçek diff incelemesi (`V1`) + hedef worktree test regresyonu (`V2`) | Doğrulayıcılar `get_worktree_diff` çıktısını inceler ve/veya `verify` modunda (`target_member_id`) testleri çalıştırır. Kesinlikle `PRE_AUDIT APPROVE` sonrasında koordinatörün `FINAL_AUDIT APPROVE` onayını gerektirir. |
| **5. `COMPLETED`** | Hedef dala merge/cherry-pick, regresyon koşumu, temizlik | `swarm_finish`, worktree/dalları silmeden önce dal entegrasyonunu ve temiz çalışma kopyalarını doğrular. 3 ayrı `ACCEPT_FIX` turuna ulaşan herhangi bir aşama insan müdahalesi için durdurulur (`HALTED`). |

---

## Ön Koşullar

- **Node.js 24+** (Node `v25.9.0` üzerinde test edilmiştir; yerleşik TypeScript stripping ve `node:sqlite` kullanır)
- **Git** (`git worktree` desteği ile)
- **Antigravity** (Masaüstü Uygulaması ve/veya `agy` CLI)
- Orkestre etmek istediğiniz sağlayıcılar için kurulmuş ve kimlik doğrulaması yapılmış yerel CLI'lar:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Kurulum ve Kaldırma

### Tek Satırda Kurulum (Önerilen, Sıfır Çalışma Zamanı Bağımlılığı)

Manuel klonlama veya `npm install` gerekmez — doğrudan resmi Antigravity eklenti komutuyla kurun:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Kurulumu doğrulayın:

```bash
agy plugin list
```

> X-Swarm, geçişli bağımlılığı olmayan minimal, saf ESM çalışma zamanı yardımcılarını (`src/vendor/`, bkz. [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)) paket halinde içerir; bu sayede `/xswarm`, Koordinatör MCP sunucusu, Stop hook ve yerleşik Sidecar panosu kutudan çıktığı gibi hemen çalışır.

### Eklentiyi Güncelleme

```bash
# Mevcut kurulumu otomatik güncellemek için kurulum komutunu yeniden çalıştırın
agy plugin install https://github.com/Apparux/x-swarm

# Veya artımlı olarak çekin (daha hızlı)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Yerel Kaynaktan Kurulum (Geliştirme İçin)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Geliştirme bağımlılıklarını yalnızca `npm run typecheck` veya `npm test` çalıştırırken kurun:

```bash
npm install
```

Diğer yerel bağlama seçenekleri:

```bash
# Çalışma alanı kapsamlı kurulum
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Sembolik bağlantı modu (not: bazı agy sürümleri kökler arası symlink'leri atlayabilir; varsayılan sync modunu tercih edin)
node scripts/install-plugin.mjs --mode symlink
```

### Eksiksiz Kaldırma

#### 1. Eklentiyi Kaldırma

```bash
# `agy plugin install` ile kurulduysa:
agy plugin uninstall x-swarm

# `scripts/install-plugin.mjs` ile yerel kaynaktan bağlandıysa:
node scripts/install-plugin.mjs --uninstall
# (Çalışma alanı bağlamaları için `--scope workspace --target /path/to/your-repo` ekleyin)
```

> Ayrıca **X-Swarm** eklentisini doğrudan Antigravity masaüstü uygulamasındaki **Plugins / Customizations** panelinden devre dışı bırakabilir veya kaldırabilirsiniz.

#### 2. (İsteğe Bağlı) Kalıcı Yerel Varsayılanları ve Model Önbelleğini Kaldırma

```bash
# Kaydedilmiş genel rol varsayılanlarını (defaults.json) ve agy model keşif önbelleğini kaldır
rm -rf ~/.gemini/config/x-swarm

# Eski sürümlerden kalmış eski yinelenen kısayol becerisini (skill) kaldır
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (İsteğe Bağlı) Proje Düzeyindeki Sürü Durumunu, Worktree'leri ve Dalları Temizleme

> ⚠️ **Uyarı**: temizliğe başlamadan önce istediğiniz tüm çalışan dalı değişikliklerinin birleştirildiğinden (merge) emin olun.

```bash
cd /path/to/your-git-repo

# Kalan x-swarm worktree'lerini kaldır
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Kalan x-swarm/* dallarını sil (hem macOS hem de Linux üzerinde çalışır)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Yerel pano veritabanını, planı ve çalışma zamanı dizinini kaldır
rm -rf .x-swarm
```

#### 4. Temiz Kaldırmayı Doğrulama

```bash
agy plugin list --json   # x-swarm'ın artık listede olmadığını doğrulayın
```

---

## Kullanım

### 1. Antigravity İçinde Sürü Başlatma

Antigravity içindeki herhangi bir Git deposu sohbetinde açıkça şunu çağırın:

```text
/xswarm <görevinizi ve kabul kriterlerinizi açıklayın>
```

> **Kota Koruması**: X-Swarm normal sohbetler sırasında asla kendiliğinden başlatılmaz veya harici CLI süreçleri oluşturmaz. Araçlar yalnızca siz açıkça `/xswarm` (veya `/x-swarm:xswarm`) çalıştırdığınızda ya da depoda `.x-swarm/board.db` içinde zaten `ACTIVE` bir sürü bulunduğunda etkinleşir.

### 2. Varsayılanları veya Özel Kadroları Yapılandırma

- **Dinamik Kadro (Varsayılan)**: Yerel olarak keşfedilen modelleri incelemek ve varsayılan Coordinator, Worker çapraz sağlayıcı rotasyon havuzu ve Verifier stratejisini yapılandırmak için **X-Swarm** Sidecar → **Members** sekmesini açın. Ayarlar `~/.gemini/config/x-swarm/defaults.json` dosyasına kaydedilir.
- **Bildirimsel `roster.yaml`**: Depo kökünüze bir `.x-swarm/roster.yaml` (veya `roster.yaml`) dosyası yerleştirin ya da `swarm_init` çağrısına `preset_path` (ör. `presets/full-roster.yaml`) geçin.

Örnek ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = yerel CLI varsayılanını devral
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

### 3. Herhangi Bir Sağlayıcıyı CLI Üzerinden Coordinator Olarak Çalıştırma

`claude`, `codex` veya `agy` kullanarak bağımsız bir Coordinator turu başlatın:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Yaygın bayraklar: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. `@mention` ile Ajanları Uyandırma ve Sürdürme

- **Sidecar Panosundan**: **Board** sekmesinde **Post (发帖)** düğmesine tıklayın, `@member` etiketlerine tıklayın veya `@worker_a ...` yazın, **Auto-wake** seçeneğini işaretli bırakın ve gönderin. Bahsedilen boştaki ajanlar kayıtlı `session_id` değerleriyle hemen uyanır ve işleri bittiğinde sonlanır.
- **Ajanlar Arasında**: `swarm_dispatch` içinde `wake_mentions: true` geçin veya koordinatörden `swarm_wake_mentions(event_id)` çağrısını manuel olarak tetikleyin.

### 5. Bağımsız Sidecar Önizlemesi

Hata ayıklama amacıyla Sidecar web arayüzünü Antigravity dışında da çalıştırabilirsiniz:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Proje Yapısı

```text
x-swarm/
├── plugin.json                  # Antigravity eklenti bildirimi (v0.10.0)
├── mcp_config.json              # Koordinatör MCP sunucusu tanımı
├── hooks.json                   # Stop-hook kaydı
├── assets/
│   ├── logo.svg                 # Eklenti simgesi
│   ├── architecture.jpg         # Mimari genel bakış diyagramı
│   └── screenshots/             # Sidecar UI panel ekran görüntüleri
├── skills/xswarm/SKILL.md       # /xswarm koordinatör iş akışı yönergeleri
├── rules/gatekeeper.md          # İlk-prensip denetim ve gatekeeper kuralları
├── hooks/stop-audit-check.mjs   # Stop-hook denetim ve worktree tamamlama kapısı
├── presets/                     # Yerleşik YAML ön ayarları (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE bildirimi
├── scripts/
│   ├── install-plugin.mjs       # Güvenli sync/symlink genel ve çalışma alanı kurucusu
│   └── smoke-test.ts            # Canlı uçtan uca 3 sağlayıcılı CLI smoke testi
├── src/
│   ├── db/                      # SQLite WAL şeması ve pano işlemleri
│   ├── drivers/                 # agy, claude, codex sürücüleri, katalog keşfi ve canlı etkinlik ayrıştırıcısı
│   ├── mcp/                     # Birleşik üye + koordinatör stdio MCP sunucusu ve araç şemaları
│   ├── orchestrator/            # Çalıştırıcı, worktree izolasyonu, rol varsayılanları, ön ayar yükleyici, koordinatör CLI
│   ├── sidecar/                 # HTTP/SSE sunucusu, salt-okunur anlık görüntüler, diff API ve derlemesiz web UI
│   └── vendor/                  # Bağımlılık kurulumu gerektirmeyen kullanım için minimal paketlenmiş saf ESM çalışma zamanı (zod / yaml)
├── tests/                       # Node yerleşik test paketi (79 birim ve entegrasyon testi)
└── docs/                        # Kilometre taşı spesifikasyonları ve uygulama notları (M1–M3)
```

---

## Geliştirme ve Doğrulama

```bash
# TypeScript ile tür denetimi
npm run typecheck

# Tam çevrimdışı birim ve entegrasyon test paketini çalıştır (79 test: gerçek Git + SQLite WAL + MCP + bağımlılıksız kurulum + HTTP/SSE)
npm test

# Antigravity eklenti bildirimini katı biçimde doğrula
agy plugin validate . --strict --json

# İsteğe bağlı: canlı çapraz sağlayıcılı smoke testi çalıştır (gerçek agy / claude / codex CLI'larını çağırır)
npm run smoke
```

## Güvenlik ve Emniyet Sınırları

- **Yalnızca Loopback Sidecar**: kesinlikle `127.0.0.1` adresine bağlanır, loopback `Host`/`Origin` başlıklarını doğrular, tüm durum değiştiren `POST` rotalarında `X-Sidecar-Token` zorunlu kılar, istek yüklerini sınırlar ve sıfır `innerHTML` havuzuyla (sink) katı bir CSP sunar.
- **Kimlik Bilgisi Sızıntısı Yok**: yerel katalog keşfi yalnızca beyaz listedeki model/efor alanlarını okur ve API anahtarlarını, kimlik doğrulama tokenlarını veya özel base URL'leri asla çıkarmaz ya da açığa vurmaz.
- **Güvenli Dosya Sistemi Erişimi**: sembolik bağlantılara karşı korumalı dosya okumaları (`O_NOFOLLOW`, `nlink === 1`), `.x-swarm/wt/` içinde katı worktree yol sınırlaması ve etkin WAL olmadığında salt-okunur `immutable=1` SQLite incelemesi.
- **Yıkıcı Olmayan Temizlik**: `swarm_finish` kirli veya birleştirilmemiş worktree'leri silmeyi reddeder; worktree silme işlemi yalnızca merge veya yama eşdeğeri cherry-pick entegrasyonu doğrulandıktan sonra ilerler.
