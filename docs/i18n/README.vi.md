<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin điều phối swarm đa tác tử xuyên nhà cung cấp cho Antigravity</strong><br/>
  Thiết kế mù · Kiểm toán đối kháng red-team · Git worktree cô lập · Bảng Sidecar gốc · Chờ nhàn rỗi 0 token
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <strong>Tiếng Việt</strong> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Tổng quan

**X-Swarm** (`v0.10.0`) là một plugin của [Antigravity](https://antigravity.google) kèm giao diện Sidecar gốc (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) dùng để điều phối các tác tử lập trình xuyên nhà cung cấp (**Antigravity CLI `agy`**, **Claude Code `claude`**, và **Codex CLI `codex`**) thông qua bảng thông điệp chỉ ghi nối thêm trên SQLite WAL dùng chung và máy chủ stdio MCP hợp nhất.

Mọi vai trò—**Coordinator**, **Workers**, và **Verifiers**—đều có thể được gán tự do hoặc chuyển nóng xuyên nhà cung cấp, được hậu thuẫn bởi cơ chế tự động phát hiện năng lực CLI cục bộ, các cổng kiểm toán nguyên lý gốc nghiêm ngặt, Git worktree cô lập, và đánh thức khôi phục phiên qua `@mention`.

## Tính năng chính

- **Đội hình chuyển nóng xuyên nhà cung cấp (`agy` / `claude` / `codex`)**
  - Khởi tạo động các worker và verifier có tên theo nhu cầu (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) với nhóm xoay vòng worker xuyên nhà cung cấp, hoặc nạp danh sách YAML khai báo (`.x-swarm/roster.yaml`, `roster.yaml`, hoặc `presets/full-roster.yaml`).
  - Chuyển đổi trực tiếp nhà cung cấp, mô hình hoặc mức nỗ lực suy luận (reasoning effort) của bất kỳ thành viên nhàn rỗi nào qua MCP hoặc giao diện Sidecar (chuyển cùng nhà cung cấp giữ nguyên `session_id`; chuyển khác nhà cung cấp tự động đặt lại sạch trạng thái phiên và các thiết lập effort không tương thích).
  - Chạy bất kỳ nhà cung cấp nào (`agy`, `claude`, hoặc `codex`) làm **Coordinator** thông qua trình chạy CLI độc lập (`npm run coordinate`) hoặc trực tiếp từ ngăn **Members** của Sidecar.
- **Tự động phát hiện CLI cục bộ & khớp mức nỗ lực suy luận theo từng mô hình**
  - Tự động thăm dò cấu hình cục bộ mà không mã hóa cứng mô hình cũ hay làm lộ thông tin xác thực:
    - **`agy`**: đọc `~/.gemini/antigravity-cli/settings.json` + `agy models` (được lưu đệm với cơ chế làm mới nền single-flight), nhóm các biến thể effort tích hợp theo dòng mô hình (ví dụ: `gemini-4-neon-*`) và tắt điều khiển effort đối với các mô hình không phân tầng (ví dụ: biến thể Orchestrator).
    - **`claude`**: trích xuất nghiêm ngặt theo danh sách cho phép từ `~/.claude/settings.json` (`model`, ánh xạ bí danh `ANTHROPIC_DEFAULT_*_MODEL`, và `effortLevel` theo từng mô hình), giới hạn chặt chẽ trong các mức effort được Claude hỗ trợ (`low`–`max`, không bao giờ là `none`). Không bao giờ đọc hoặc làm lộ token hay base URL.
    - **`codex`**: đọc `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, khớp chính xác `supported_reasoning_levels` theo từng mô hình (bao gồm `ultra` và `persistent` khi được hỗ trợ).
  - Giá trị mặc định tích hợp giữ nguyên model và effort ở trạng thái chưa đặt (`null`) để mọi driver kế thừa liền mạch cấu hình CLI cục bộ của bạn trừ khi được ghi đè rõ ràng.
- **Thiết kế mù & gác cổng kiểm toán đối kháng**
  - **Cô lập mù cưỡng chế bằng SQL** (`DESIGN_BLIND`): các worker gửi bản nháp qua `blind_submit` (`blind_locked = 1`), hoàn toàn ẩn với các thành viên ngang hàng cho đến khi tất cả thành viên dự kiến đều nộp và coordinator kích hoạt `blind_reveal` nguyên tử.
  - **Verifier hai chế độ**:
    - **`readonly` (V1)**: phản biện tĩnh theo nguyên lý gốc & đối chiếu diff—không ghi tệp, không chạy lệnh shell.
    - **`verify` (V2)**: thực thi kiểm thử/hồi quy nhắm vào worktree của một worker cụ thể (`target_member_id`)—chặn chỉnh sửa tệp nghiệp vụ trên cả ba CLI và chụp nhanh `HEAD` + `git status` trước/sau khi chạy để phát hiện ô nhiễm workspace.
  - **Phán quyết bốn trạng thái & bộ ngắt mạch 3 vòng**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER`, và `APPROVE`. Đạt 3 vòng `ACCEPT_FIX` riêng biệt trong cùng một giai đoạn sẽ tự động chuyển swarm sang `HALTED` và chặn mọi điều phối tiếp theo.
  - **Cưỡng chế qua Stop-Hook**: `hooks/stop-audit-check.mjs` ngăn hoàn tất sớm khi thiếu `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, tích hợp worktree sạch hoặc `swarm_finish`.
- **Git worktree song song cô lập**
  - Mỗi worker chế độ `write` hoạt động trong bản checkout `.x-swarm/wt/<swarm_id>/<member_id>` riêng trên nhánh `x-swarm/<swarm_id>/<member_id>`, tránh xung đột tệp khi thực thi song song.
  - `swarm_finish` xác minh cả hai phê duyệt kiểm toán, trạng thái worktree sạch và tích hợp `git merge` / `git cherry-pick` tương đương trước khi xóa worktree và đánh dấu `COMPLETED`.
- **Chờ nhàn rỗi 0 token & khôi phục phiên qua `@mention`**
  - Tiến trình tác tử con thoát ngay sau mỗi lượt (0 token nhàn rỗi, không có vòng lặp daemon chạy dài).
  - Khôi phục chính xác hội thoại trước đó thông qua `agy --conversation`, `claude --resume`, và `codex exec resume`.
  - Thông điệp trên bảng công khai phân tích cú pháp nhắc tên `@member_id` (bỏ qua email và tự nhắc chính mình) và có thể tự động đánh thức và khôi phục thành viên được nhắc thông qua trình soạn thảo Sidecar, `swarm_dispatch(wake_mentions=true)`, hoặc `swarm_wake_mentions`, được giới hạn bởi ngưỡng hop và hàng rào chỉ đọc của `PRE_AUDIT`.
- **Truyền phát hoạt động trực tiếp & Bảng Sidecar gốc**
  - Bộ phân tích luồng thời gian thực (`src/drivers/activity.ts`) trích xuất hành động công cụ trực tiếp (`Reading`, `Editing`, `Running`, `Searching`) và các đoạn suy luận từ luồng `agy`, `claude`, và `codex`.
  - Giao diện Sidecar kiểu gốc không cần bundler với 6 thẻ: **Overview** (trực quan hóa swarm dạng pixel, trình theo dõi giai đoạn, bộ ngắt kiểm toán), **Board** (tìm kiếm, bộ lọc, so sánh bản nháp mù, phán quyết, trình soạn `@mention`), **Members** (chỉnh sửa đội hình trực tiếp, đồng bộ danh mục cục bộ, chạy coordinator), **Graph** (cấu trúc liên kết + phát lại dòng thời gian từng bước), **Diff** (commit theo từng worktree trực tiếp & diff tô màu cú pháp), và **Raw** (ảnh chụp nhanh SQLite chỉ đọc phân đoạn).

---

## Kiến trúc

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Tổng quan kiến trúc X-Swarm" width="100%" />
</p>

## Xem trước Bảng Sidecar

Được nhúng gốc trong ngăn phụ trợ của Antigravity (`AUX_PANE`) với cập nhật SSE trực tiếp, trạng thái đàn ong pixel và 6 góc nhìn tương tác (nhấp vào ảnh bất kỳ để xem độ phân giải đầy đủ 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Thẻ Overview" width="100%" /><br/>
      <strong>Overview · Giai đoạn &amp; Hoạt động trực tiếp</strong><br/>
      <sub>Thanh bước giai đoạn, đo từ xa công cụ theo luồng, luồng công việc &amp; cổng kiểm toán</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Thẻ Board" width="100%" /><br/>
      <strong>Board · Bản nháp mù &amp; Phán quyết</strong><br/>
      <sub>So sánh mở mù nguyên tử, định tuyến <code>@mention</code> &amp; phán quyết red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Thẻ Members" width="100%" /><br/>
      <strong>Members · Đội hình đa nhà cung cấp</strong><br/>
      <sub>Chế độ <code>write</code> / <code>readonly</code> / <code>verify</code>, worktree cô lập &amp; phiên trực tiếp</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Danh mục cục bộ &amp; Mặc định vai trò" width="100%" /><br/>
      <strong>Catalog · Tự động phát hiện cục bộ</strong><br/>
      <sub>Tự thăm dò cấu hình <code>agy</code> / <code>claude</code> / <code>codex</code> kèm khớp effort theo từng mô hình</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Đồ thị Hive &amp; Phát lại" width="100%" /><br/>
      <strong>Graph · Cấu trúc Hive &amp; Phát lại</strong><br/>
      <sub>Chế độ xem Hive / Mentions, liên kết phán quyết &amp; thanh tua dòng thời gian từng bước</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Trình theo dõi Diff Worktree" width="100%" /><br/>
      <strong>Diff · Trình theo dõi Worktree trực tiếp</strong><br/>
      <sub>Lịch sử commit theo từng nhánh, thống kê +/- &amp; unified diff tô màu cú pháp</sub>
    </td>
  </tr>
</table>

---

## Các giai đoạn quy trình & Cổng kiểm soát

| Giai đoạn | Mục đích | Cổng kiểm soát / Đảm bảo |
|---|---|---|
| **1. `DESIGN_BLIND`** | Đề xuất độc lập song song từ các worker xuyên nhà cung cấp | Bản nháp giữ trạng thái `blind_locked = 1` trong SQLite cho đến khi mọi thành viên dự kiến nộp bài; `blind_reveal` nguyên tử mở khóa tất cả bản nháp cùng lúc. |
| **2. `PRE_AUDIT`** | Rà soát kế hoạch đối kháng trước khi viết bất kỳ mã nghiệp vụ nào | Coordinator ghi nhận từng quyết định `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Các lệnh điều phối `write` bị chặn cho đến khi coordinator ban hành `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Lập trình song song trong các Git worktree cô lập | Một worktree cho mỗi worker chế độ write (`.x-swarm/wt/<swarm_id>/<member_id>`). Phản hồi của người dùng được chuyển nguyên văn qua `swarm_resume_feedback` bằng `session_id` đã lưu. |
| **4. `FINAL_AUDIT`** | Kiểm tra diff thực tế (`V1`) + chạy kiểm thử hồi quy trên worktree đích (`V2`) | Verifier kiểm tra `get_worktree_diff` và/hoặc chạy kiểm thử ở chế độ `verify` (`target_member_id`). Yêu cầu `FINAL_AUDIT APPROVE` từ coordinator sau `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick vào nhánh đích, chạy hồi quy, dọn dẹp | `swarm_finish` xác minh tích hợp nhánh và checkout sạch trước khi xóa worktree/nhánh. Bất kỳ giai đoạn nào chạm 3 vòng `ACCEPT_FIX` riêng biệt sẽ dừng (`HALTED`) để chờ con người can thiệp. |

---

## Yêu cầu tiên quyết

- **Node.js 24+** (đã kiểm thử trên Node `v25.9.0`; sử dụng tính năng lược bỏ kiểu TypeScript tích hợp và `node:sqlite`)
- **Git** (có hỗ trợ `git worktree`)
- **Antigravity** (Ứng dụng Desktop và/hoặc `agy` CLI)
- Các CLI cục bộ đã được cài đặt và xác thực cho những nhà cung cấp bạn muốn điều phối:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Cài đặt & Gỡ cài đặt

### Cài đặt một dòng (Khuyên dùng, Không phụ thuộc lúc chạy)

Không cần clone thủ công hay `npm install`—cài đặt trực tiếp qua lệnh plugin Antigravity chính thức:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Xác minh cài đặt:

```bash
agy plugin list
```

> X-Swarm đóng gói sẵn các trình hỗ trợ runtime pure ESM tối giản, không phụ thuộc bắc cầu (`src/vendor/`, xem [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), nên `/xswarm`, máy chủ Coordinator MCP, Stop hook và bảng Sidecar gốc hoạt động ngay lập tức.

### Cập nhật Plugin

```bash
# Chạy lại lệnh cài đặt để tự động ghi đè và cập nhật
agy plugin install https://github.com/Apparux/x-swarm

# Hoặc kéo cập nhật tăng dần (nhanh hơn)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Cài đặt từ mã nguồn cục bộ (Dành cho phát triển)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Chỉ cài đặt các dev dependency khi chạy `npm run typecheck` hoặc `npm test`:

```bash
npm install
```

Các tùy chọn gắn cục bộ khác:

```bash
# Cài đặt theo phạm vi workspace
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Chế độ symlink (lưu ý: một số phiên bản agy có thể bỏ qua symlink xuyên root; nên dùng chế độ sync mặc định)
node scripts/install-plugin.mjs --mode symlink
```

### Gỡ cài đặt hoàn toàn

#### 1. Gỡ cài đặt Plugin

```bash
# Nếu cài đặt qua `agy plugin install`:
agy plugin uninstall x-swarm

# Nếu gắn từ mã nguồn cục bộ qua `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Thêm `--scope workspace --target /path/to/your-repo` đối với bản gắn theo workspace)
```

> Bạn cũng có thể tắt hoặc gỡ cài đặt **X-Swarm** trực tiếp từ bảng **Plugins / Customizations** trong ứng dụng Antigravity trên máy tính.

#### 2. (Tùy chọn) Xóa cấu hình mặc định cục bộ & bộ nhớ đệm mô hình

```bash
# Xóa mặc định vai trò toàn cục đã lưu (defaults.json) và bộ nhớ đệm phát hiện mô hình agy
rm -rf ~/.gemini/config/x-swarm

# Xóa skill lối tắt trùng lặp cũ nếu còn sót lại từ các phiên bản trước
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Tùy chọn) Dọn dẹp trạng thái Swarm, Worktree & Nhánh cấp dự án

> ⚠️ **Cảnh báo**: Hãy đảm bảo mọi thay đổi trên nhánh worker mong muốn đã được gộp (merge) trước khi dọn dẹp.

```bash
cd /path/to/your-git-repo

# Xóa mọi worktree x-swarm còn sót lại
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Xóa các nhánh x-swarm/* còn sót lại (tương thích cả macOS và Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Xóa cơ sở dữ liệu bảng cục bộ, kế hoạch và thư mục runtime
rm -rf .x-swarm
```

#### 4. Xác minh đã gỡ bỏ sạch sẽ

```bash
agy plugin list --json   # Xác nhận x-swarm không còn trong danh sách
```

---

## Cách sử dụng

### 1. Khởi chạy Swarm bên trong Antigravity

Trong bất kỳ khung trò chuyện kho lưu trữ Git nào bên trong Antigravity, hãy gọi rõ ràng:

```text
/xswarm <describe your task and acceptance criteria>
```

> **Bảo vệ hạn mức (Quota Protection)**: X-Swarm không bao giờ tự khởi tạo hoặc sinh tiến trình CLI bên ngoài trong các cuộc trò chuyện thông thường. Các công cụ chỉ kích hoạt khi bạn chạy rõ ràng `/xswarm` (hoặc `/x-swarm:xswarm`) hoặc khi kho lưu trữ đã có sẵn một swarm ở trạng thái `ACTIVE` trong `.x-swarm/board.db`.

### 2. Cấu hình mặc định hoặc danh sách tùy chỉnh

- **Đội hình động (Mặc định)**: Mở **X-Swarm** Sidecar → thẻ **Members** để kiểm tra các mô hình được phát hiện cục bộ và cấu hình Coordinator mặc định, nhóm xoay vòng Worker xuyên nhà cung cấp và chiến lược Verifier. Thiết lập được lưu vào `~/.gemini/config/x-swarm/defaults.json`.
- **Tệp khai báo `roster.yaml`**: Đặt `.x-swarm/roster.yaml` (hoặc `roster.yaml`) ở thư mục gốc kho lưu trữ, hoặc truyền `preset_path` (ví dụ: `presets/full-roster.yaml`) vào `swarm_init`.

Ví dụ ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = kế thừa mặc định CLI cục bộ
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

### 3. Chạy bất kỳ nhà cung cấp nào làm Coordinator qua CLI

Khởi chạy một lượt Coordinator độc lập bằng `claude`, `codex`, hoặc `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Các cờ phổ biến: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Đánh thức & khôi phục tác tử bằng `@mention`

- **Từ Bảng Sidecar**: Nhấp **Post (发帖)** trên thẻ **Board**, nhấn vào thẻ `@member` hoặc nhập `@worker_a ...`, giữ chọn **Auto-wake**, rồi gửi. Các tác tử nhàn rỗi được nhắc tên sẽ thức dậy ngay lập tức với `session_id` đã lưu và thoát khi hoàn tất.
- **Giữa các tác tử**: Truyền `wake_mentions: true` trong `swarm_dispatch`, hoặc kích hoạt thủ công `swarm_wake_mentions(event_id)` từ coordinator.

### 5. Xem trước Sidecar độc lập

Bạn cũng có thể chạy giao diện web Sidecar bên ngoài Antigravity để gỡ lỗi:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Cấu trúc dự án

```text
x-swarm/
├── plugin.json                  # Tệp kê khai plugin Antigravity (v0.10.0)
├── mcp_config.json              # Định nghĩa máy chủ MCP của Coordinator
├── hooks.json                   # Đăng ký Stop-hook
├── assets/
│   ├── logo.svg                 # Biểu tượng plugin
│   ├── architecture.jpg         # Sơ đồ tổng quan kiến trúc
│   └── screenshots/             # Ảnh chụp màn hình các bảng Sidecar UI
├── skills/xswarm/SKILL.md       # Hướng dẫn quy trình coordinator /xswarm
├── rules/gatekeeper.md          # Quy tắc kiểm toán nguyên lý gốc & gác cổng
├── hooks/stop-audit-check.mjs   # Cổng kiểm toán & hoàn tất worktree của Stop-hook
├── presets/                     # Các preset YAML tích hợp (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Tệp kê khai Sidecar AUX_PANE
├── scripts/
│   ├── install-plugin.mjs       # Trình cài đặt an toàn sync/symlink toàn cục & workspace
│   └── smoke-test.ts            # Kiểm thử khói 3 nhà cung cấp đầu-cuối trực tiếp bằng CLI
├── src/
│   ├── db/                      # Lược đồ SQLite WAL & các giao dịch bảng
│   ├── drivers/                 # Driver agy, claude, codex, phát hiện danh mục & phân tích hoạt động trực tiếp
│   ├── mcp/                     # Máy chủ stdio MCP hợp nhất cho member + coordinator & lược đồ công cụ
│   ├── orchestrator/            # Runner, cô lập worktree, mặc định vai trò, trình nạp preset, CLI coordinator
│   ├── sidecar/                 # Máy chủ HTTP/SSE, ảnh chụp nhanh chỉ đọc, API diff & web UI không cần build
│   └── vendor/                  # Runtime pure ESM tối giản đóng gói sẵn (zod / yaml) để sử dụng không cần cài đặt
├── tests/                       # Bộ kiểm thử gốc của Node (79 kiểm thử đơn vị & tích hợp)
└── docs/                        # Đặc tả cột mốc & ghi chú triển khai (M1–M3)
```

---

## Phát triển & Xác minh

```bash
# Kiểm tra kiểu với TypeScript
npm run typecheck

# Chạy toàn bộ bộ kiểm thử đơn vị & tích hợp ngoại tuyến (79 bài kiểm thử, Git thật + SQLite WAL + MCP + cài đặt không phụ thuộc + HTTP/SSE)
npm test

# Xác thực nghiêm ngặt tệp kê khai plugin Antigravity
agy plugin validate . --strict --json

# Tùy chọn: chạy kiểm thử khói xuyên nhà cung cấp trực tiếp (gọi các CLI agy / claude / codex thật)
npm run smoke
```

## Bảo mật & Ranh giới an toàn

- **Sidecar chỉ chạy trên loopback**: liên kết nghiêm ngặt tới `127.0.0.1`, xác thực các tiêu đề `Host`/`Origin` loopback, bắt buộc `X-Sidecar-Token` trên mọi tuyến `POST` có thay đổi trạng thái, giới hạn kích thước payload yêu cầu và đi kèm CSP nghiêm ngặt với 0 điểm chìm `innerHTML`.
- **Không rò rỉ thông tin xác thực**: cơ chế phát hiện danh mục cục bộ chỉ đọc các trường model/effort trong danh sách cho phép và không bao giờ trích xuất hoặc làm lộ khóa API, token xác thực hay base URL tùy chỉnh.
- **Truy cập hệ thống tệp an toàn**: đọc tệp chống symlink (`O_NOFOLLOW`, `nlink === 1`), giới hạn chặt đường dẫn worktree bên trong `.x-swarm/wt/`, và kiểm tra SQLite chỉ đọc với `immutable=1` khi không có WAL đang hoạt động.
- **Dọn dẹp không phá hủy**: `swarm_finish` từ chối xóa các worktree còn thay đổi chưa sạch hoặc chưa được merge; việc xóa worktree chỉ tiến hành sau khi xác minh đã merge hoặc tích hợp cherry-pick tương đương bản vá.
