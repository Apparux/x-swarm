<p align="center">
  <img src="../../assets/logo.svg" alt="X-Swarm Logo" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Antigravity를 위한 크로스 벤더 멀티 에이전트 스웜 오케스트레이션 플러그인</strong><br/>
  블라인드 설계 · 적대적 레드팀 검증 · 독립 Git Worktree 격리 · 네이티브 Sidecar 보드 · 제로 토큰 유휴 대기
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <strong>한국어</strong> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## 프로젝트 개요

**X-Swarm**(`v0.10.0`)은 [Antigravity](https://antigravity.google)용 커스텀 플러그인 겸 네이티브 Sidecar 보드(`SIDECAR_UI_ENTRYPOINT_AUX_PANE`)입니다. **공유 SQLite WAL 추가 전용(append-only) 메시지 보드**와 **통합 stdio MCP 서버**를 통해 **Antigravity CLI(`agy`)**, **Claude Code(`claude`)**, **Codex CLI(`codex`)** 세 벤더의 에이전트를 하나의 엄격한 엔지니어링 협업 루프로 통합합니다.

**Coordinator(총괄)**, **Worker(병렬 구현)**, **Verifier(적대적 검증)** 전 역할을 벤더에 구애받지 않고 자유롭게 배정하고 실시간 핫스왑할 수 있으며, 로컬 CLI 모델 및 추론 강도(reasoning effort) 자동 감지, SQL 수준 블라인드 격리, 독립 `git worktree` 격리, `@mention` 세션 재개 호출, 2단계 감사 Stop 훅 게이트를 제공합니다.

## 주요 기능

- **전 역할 크로스 벤더 자유 배정 및 핫스왑 (`agy` / `claude` / `codex`)**
  - **동적 온디맨드 편성**(`swarm_init(dynamic=true)` + `add_member` / `remove_member`)과 Worker 크로스 벤더 로테이션 풀을 지원하며, 선언형 YAML 로스터 설정(`.x-swarm/roster.yaml`, `roster.yaml` 또는 내장 `presets/full-roster.yaml`)과도 호환됩니다.
  - 대기 중(idle)인 모든 멤버에 대해 MCP 또는 Sidecar UI에서 벤더, 모델, 추론 강도를 즉시 전환할 수 있습니다(동일 벤더 전환 시 `session_id` 유지, 타 벤더 전환 시 기존 세션 및 호환되지 않는 추론 강도 자동 초기화).
  - **Coordinator** 역시 원하는 벤더로 직접 실행할 수 있습니다. 독립 실행기 `npm run coordinate`를 통해 `claude` / `codex` / `agy`로 지휘하거나 Sidecar의 `Members` 탭에서 바로 실행할 수 있습니다.
- **로컬 CLI 설정 자동 감지 및 모델별 추론 강도 정밀 매칭**
  - 구버전 모델을 하드코딩하거나 자격 증명을 노출하지 않고 로컬 환경을 직접 읽어옵니다:
    - **`agy`**: `~/.gemini/antigravity-cli/settings.json`과 `agy models`를 읽어오며(디스크 캐시 및 single-flight 백그라운드 비동기 갱신으로 초기 화면 지연 방지), 내장 강도 변형 모델을 패밀리별로 자동 그룹화하고(예: `gemini-4-neon-*` 강도 변경 시 대응 모델 ID 자동 연동), 강도 단계가 없는 모델(Orchestrator 계열 등)은 강도 선택을 자동으로 비활성화합니다.
    - **`claude`**: `~/.claude/settings.json`에서 화이트리스트 방식으로 `model`, `ANTHROPIC_DEFAULT_*_MODEL` 별칭 매핑, 모델별 `effortLevel`만 추출하며, 추론 강도는 `low`–`max`로 엄격히 제한합니다(미지원 `none` 제외). 토큰이나 Base URL은 절대 읽거나 노출하지 않습니다.
    - **`codex`**: `$CODEX_HOME/config.toml`과 `$CODEX_HOME/models_cache.json`을 읽어 **각 모델별** 실제 `supported_reasoning_levels`(지원 모델의 `ultra`, `persistent` 포함)에 정확히 맞춥니다.
  - 기본 정책에서는 모델과 추론 강도를 모두 비워 두어(`null`), 별도로 재정의하지 않는 한 로컬 각 CLI의 최신 설정을 그대로 따릅니다.
- **블라인드 설계, 듀얼 모드 검증기 및 3라운드 서킷 브레이커**
  - **SQL 계층 블라인드 격리(`DESIGN_BLIND`)**: Worker는 `blind_submit`으로 초안을 제출하며(`blind_locked = 1`), 전원이 제출하기 전까지 동료에게는 보이지 않습니다. 전원 제출이 완료되면 Coordinator가 `blind_reveal`을 호출해 원자적으로 일괄 공개합니다.
  - **듀얼 모드 적대적 검증기(Verifier)**:
    - **`readonly`(V1 정적 반증)**: 제1원리 및 Diff 아키텍처 리뷰. 파일 쓰기와 셸 명령 실행을 금지합니다.
    - **`verify`(V2 테스트 회귀 검증)**: `target_member_id`를 전달해 특정 Worker의 Worktree를 직접 대상으로 단위/통합 회귀 테스트를 실행합니다. 세 CLI 모두에서 비즈니스 코드 편집을 차단하며, 실행 전후로 `HEAD`와 `git status` 스냅샷을 찍어 작업 공간 오염 여부를 자동 감지합니다.
  - **4상태 판정 및 3라운드 자동 차단**: Coordinator가 항목별로 `ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER` / `APPROVE`를 기록합니다. 동일 단계에서 서로 다른 라운드의 `ACCEPT_FIX`가 누적 3회에 도달하면 자동으로 `HALTED` 상태로 전환되어 이후 모든 작업 배분을 차단합니다.
  - **Stop Hook 강제 게이트**: [hooks/stop-audit-check.mjs](../../hooks/stop-audit-check.mjs)가 `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, Worktree 정리, 또는 `swarm_finish` 호출 없이 조기 종료하는 것을 차단합니다.
- **독립 Git Worktree 병렬 격리 및 안전한 병합**
  - 각 `write` Worker는 전용 `.x-swarm/wt/<swarm_id>/<member_id>` 체크아웃과 `x-swarm/<swarm_id>/<member_id>` 브랜치에서 독립적으로 작업해 병렬 코딩 충돌을 원천 차단합니다.
  - `swarm_finish`는 두 단계의 감사 승인, 깨끗한 작업 공간 상태, 그리고 대상 브랜치로의 `git merge` 또는 패치 동등 `git cherry-pick` 반영 여부를 검증한 뒤에야 Worktree를 정리하고 `COMPLETED`로 표시합니다.
- **제로 토큰 유휴 대기 및 `@mention` 세션 재개**
  - 서브 에이전트 프로세스는 한 턴이 끝나면 즉시 종료되며(유휴 토큰 소비 0, 상주 폴링 데몬 없음), 저장된 `session_id`(`agy --conversation` / `claude --resume` / `codex exec resume`)를 통해 이전 대화 맥락을 정확히 이어갑니다.
  - 공개 보드 메시지의 `@member_id` 멘션을 자동 파싱하며(이메일 주소 및 발신자 본인 제외), Sidecar 작성기에서 자동 깨우기 체크, `swarm_dispatch(wake_mentions=true)` 또는 `swarm_wake_mentions`로 대상 멤버를 즉시 깨워 대화를 재개할 수 있습니다(최대 홉 제한 및 `PRE_AUDIT` 읽기 전용 가드 적용).
- **실시간 활동 스트리밍 및 네이티브 Sidecar 보드**
  - 스트리밍 파서(`src/drivers/activity.ts`)가 `agy`, `claude`, `codex`의 도구 호출(파일 읽기/쓰기, 명령 실행, 검색)과 추론 요약을 실시간으로 추출해 보드에 표시합니다.
  - 별도 프론트엔드 번들러가 필요 없는 네이티브 스타일 Sidecar UI에 6개 뷰를 제공합니다: **Overview**(픽셀 스웜 현황, 단계 추적, 감사 차단기), **Board**(검색/필터, 블라인드 초안 비교, 판정 스트림, `@mention` 발신), **Members**(실시간 멤버 추가/삭제, 크로스 벤더 전환, 로컬 카탈로그 동기화, Coordinator 실행), **Graph**(협업 토폴로지 + 단계별 타임라인 재생), **Diff**(Worktree별 커밋 이력 및 구문 강조 Diff), **Raw**(세그먼트별 읽기 전용 SQLite 스냅샷).

---

## 아키텍처 개요

<p align="center">
  <img src="../../assets/architecture.jpg" alt="X-Swarm 아키텍처 개요" width="100%" />
</p>

## Sidecar 보드 미리보기

Antigravity 오른쪽 보조 창(`AUX_PANE`)에 네이티브로 내장되며 실시간 SSE 동기화, 픽셀 벌떼 상태 표시, 6가지 인터랙티브 뷰를 지원합니다(이미지를 클릭하면 2x 고해상도로 볼 수 있습니다):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Overview 탭" width="100%" /><br/>
      <strong>Overview · 단계 현황 및 실시간 활동</strong><br/>
      <sub>단계 진행 표시기, 실시간 도구 실행 텔레메트리, 작업 스레드 및 감사 게이트 모니터링</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Board 탭" width="100%" /><br/>
      <strong>Board · 블라인드 초안 및 레드팀 판정</strong><br/>
      <sub>원자적 일괄 공개 비교, <code>@mention</code> 라우팅 및 4상태 판정 스트림</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Members 탭" width="100%" /><br/>
      <strong>Members · 멀티 벤더 편성 및 검증기</strong><br/>
      <sub><code>write</code> / <code>readonly</code> / <code>verify</code> 모드, 독립 Worktree 및 라이브 세션 추적</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="로컬 카탈로그 및 역할 기본값" width="100%" /><br/>
      <strong>Catalog · 로컬 모델 자동 감지 및 풀</strong><br/>
      <sub>로컬 <code>agy</code> / <code>claude</code> / <code>codex</code> 설정 자동 감지 및 모델별 추론 강도 연동</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Graph 하이브 토폴로지 및 재생" width="100%" /><br/>
      <strong>Graph · 하이브 협업 그래프 및 타임라인 재생</strong><br/>
      <sub>Hive / Mentions 뷰 전환, 판정 연결선 및 단계별 리플레이 슬라이더</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Diff Worktree 변경 추적" width="100%" /><br/>
      <strong>Diff · 실시간 Worktree 커밋 및 코드 비교</strong><br/>
      <sub>브랜치별 커밋 기록, 증감 라인 통계 및 구문 강조 통합 Diff</sub>
    </td>
  </tr>
</table>

---

## 4단계 워크플로 및 게이트

| 단계 | 목표 | 강제 게이트 및 보장 |
|---|---|---|
| **1. `DESIGN_BLIND`** | 크로스 벤더 Worker들의 병렬 블라인드 초안 작성 | 초안은 SQLite에 `blind_locked = 1` 상태로 잠금 유지되며 전원이 제출할 때까지 동료에게 비공개됩니다. 전원 완료 시 `blind_reveal`로 원자적 일괄 공개됩니다. |
| **2. `PRE_AUDIT`** | 코드 작성 전 적대적 설계 사전 감사 | Coordinator가 제1원리에 따라 항목별로 `cast_verdict`(`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`)를 기록합니다. `PRE_AUDIT APPROVE`가 발급되기 전까지 쓰기 작업 배분이 차단됩니다. |
| **3. `EXECUTION`** | 독립 Git Worktree에서의 병렬 구현 | 각 쓰기 Worker가 `.x-swarm/wt/<swarm_id>/<member_id>`를 단독 점유합니다. 사용자 추가 피드백은 `swarm_resume_feedback`을 통해 원문 그대로 전달되며 저장된 `session_id`로 세션을 이어갑니다. |
| **4. `FINAL_AUDIT`** | 실제 Diff 검증(`V1`) + 대상 Worktree 회귀 테스트(`V2`) | Verifier가 `get_worktree_diff`를 검토하고 `verify` 모드(`target_member_id`)로 대상 Worktree에서 직접 테스트를 실행합니다. 유효한 `PRE_AUDIT APPROVE` 이후 Coordinator의 `FINAL_AUDIT APPROVE`가 필수입니다. |
| **5. `COMPLETED`** | 대상 브랜치 병합, 회귀 검증 및 정리 | `swarm_finish`가 브랜치 병합 상태와 깨끗한 체크아웃을 확인한 뒤 Worktree와 브랜치를 제거합니다. 어느 단계든 서로 다른 라운드의 `ACCEPT_FIX`가 3회에 도달하면 `HALTED`로 전환되어 사용자 개입을 요청합니다. |

---

## 사전 요구 사항

- **Node.js 24+** (Node `v25.9.0`에서 검증됨; 내장 TypeScript 실행 및 `node:sqlite` 사용)
- **Git** (`git worktree` 지원)
- **Antigravity** (데스크톱 앱 및/또는 `agy` CLI)
- 협업에 참여시킬 로컬 CLI 설치 및 로그인 완료:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## 설치 및 제거

### 원라인 설치 (권장, 런타임 의존성 없음)

별도의 저장소 클론이나 `npm install` 없이 Antigravity 공식 플러그인 명령으로 바로 설치할 수 있습니다:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

설치 후 정상 반영 여부를 확인합니다:

```bash
agy plugin list
```

> X-Swarm은 외부 전이 의존성이 없는 최소한의 순수 ESM 런타임 헬퍼(`src/vendor/`, [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md) 참고)를 내장하고 있어 `/xswarm`, Coordinator MCP 서버, Stop 훅, 네이티브 Sidecar 보드가 설치 즉시 바로 동작합니다.

### 플러그인 업데이트

```bash
# 설치 명령을 다시 실행하면 기존 설치를 자동으로 덮어써 업데이트합니다
agy plugin install https://github.com/Apparux/x-swarm

# 또는 증분 pull로 빠르게 업데이트
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### 로컬 소스 마운트 (개발 / 수정용)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

`npm run typecheck` 또는 `npm test` 실행이 필요한 경우에만 개발 의존성을 설치하세요:

```bash
npm install
```

기타 로컬 마운트 옵션:

```bash
# 특정 워크스페이스에만 설치
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# 심볼릭 링크 모드 (일부 agy 버전은 루트 밖 심볼릭 링크를 건너뛸 수 있으므로 기본 sync 모드 권장)
node scripts/install-plugin.mjs --mode symlink
```

### 완전 제거

#### 1. 플러그인 제거

```bash
# `agy plugin install`로 설치한 경우:
agy plugin uninstall x-swarm

# `scripts/install-plugin.mjs`로 로컬 소스 마운트한 경우:
node scripts/install-plugin.mjs --uninstall
# (워크스페이스 마운트인 경우 `--scope workspace --target /path/to/your-repo` 추가)
```

> Antigravity 데스크톱 앱의 **Plugins / Customizations** 패널에서 **X-Swarm**을 찾아 직접 비활성화하거나 제거할 수도 있습니다.

#### 2. (선택 사항) 로컬 기본 설정 및 모델 캐시 삭제

```bash
# 저장된 전역 역할 기본값(defaults.json) 및 agy 모델 탐색 캐시 삭제
rm -rf ~/.gemini/config/x-swarm

# 이전 버전에서 남아 있을 수 있는 중복 단축 스킬 정리
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (선택 사항) 프로젝트 단위 Swarm 상태·Worktree·브랜치 정리

> ⚠️ **주의**: 정리하기 전에 필요한 모든 Worker 브랜치 변경 사항이 대상 브랜치에 병합되었는지 확인하세요.

```bash
cd /path/to/your-git-repo

# 남아 있는 x-swarm worktree 제거
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# 남아 있는 x-swarm/* 브랜치 삭제 (macOS 및 Linux 모두 호환)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# 로컬 보드 데이터베이스, 계획 및 런타임 디렉터리 삭제
rm -rf .x-swarm
```

#### 4. 완전 제거 확인

```bash
agy plugin list --json   # x-swarm이 목록에 없는지 확인
```

---

## 빠른 시작

### 1. Antigravity에서 Swarm 시작하기

임의의 Git 저장소 대화창에서 다음 명령을 명시적으로 입력합니다:

```text
/xswarm <개발 목표와 완료 기준을 설명하세요>
```

> **할당량(Quota) 보호**: 일반 단일 에이전트 대화에서는 X-Swarm이 스스로 초기화되거나 외부 CLI를 실행하지 않습니다. `/xswarm`(또는 `/x-swarm:xswarm`)을 명시적으로 호출했거나 현재 저장소의 `.x-swarm/board.db`에 `ACTIVE` 상태의 Swarm이 이미 존재할 때만 활성화됩니다.

### 2. 기본 역할 정책 또는 커스텀 `roster.yaml` 설정

- **동적 로스터 (기본 권장)**: 오른쪽 **X-Swarm** Sidecar → **Members** 탭을 열어 로컬에서 자동 감지된 세 벤더의 모델과 추론 강도를 확인하고, 기본 Coordinator, Worker 크로스 벤더 로테이션 풀, Verifier 전략을 설정하세요(설정은 `~/.gemini/config/x-swarm/defaults.json`에 저장됩니다).
- **선언형 `roster.yaml`**: 저장소 루트에 `.x-swarm/roster.yaml` 또는 `roster.yaml`을 배치하거나(자동 탐색), `swarm_init` 호출 시 `preset_path`(예: `presets/full-roster.yaml`)를 전달합니다.

프리셋 예시 ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null은 로컬 CLI 기본 설정을 그대로 따름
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

### 3. CLI로 원하는 벤더를 Coordinator로 직접 실행하기

`claude`, `codex` 또는 `agy`를 사용해 독립 Coordinator 턴을 실행합니다:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "기능 X 구현 및 테스트 보강" \
  --driver claude \
  --preset presets/full-roster.yaml
```

주요 플래그: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<지시사항>"`, `--allow-merge`.

### 4. `@mention`으로 멤버 호출 및 대화 재개하기

- **Sidecar 보드에서 게시**: **Board** 탭에서 **게시(Post)**를 클릭하고 빠른 `@멤버` 칩을 선택하거나 `@worker_a ...`를 입력한 뒤 **자동 깨우기(Auto-wake)** 체크를 유지하고 전송하세요. 호출된 유휴 멤버는 저장된 `session_id`로 즉시 깨어나 작업을 마친 후 종료됩니다.
- **에이전트 간 연동**: Coordinator가 `swarm_dispatch`에 `wake_mentions: true`를 전달하거나 메시지 ID로 `swarm_wake_mentions(event_id)`를 호출합니다.

### 5. Sidecar 보드 단독 미리보기

Antigravity 없이 로컬 웹 UI만 단독으로 띄워 디버깅할 수도 있습니다:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## 디렉터리 구조

```text
x-swarm/
├── plugin.json                  # Antigravity 플러그인 매니페스트 (v0.10.0)
├── mcp_config.json              # Coordinator MCP 서버 설정
├── hooks.json                   # Stop 훅 등록 매니페스트
├── assets/
│   ├── logo.svg                 # 플러그인 아이콘
│   ├── architecture.jpg         # 아키텍처 개요 다이어그램
│   └── screenshots/             # Sidecar UI 6개 핵심 패널 스크린샷
├── skills/xswarm/SKILL.md       # /xswarm Coordinator 워크플로 지침
├── rules/gatekeeper.md          # 제1원리 감사 및 게이트키퍼 규칙
├── hooks/stop-audit-check.mjs   # Stop 훅 2단계 감사 및 종료 차단기
├── presets/                     # 내장 YAML 프리셋 (default / default-ultra / full-roster)
├── sidecars/xswarm_panel/       # Sidecar AUX_PANE 매니페스트
├── scripts/
│   ├── install-plugin.mjs       # 안전한 sync/symlink 전역 및 워크스페이스 설치 스크립트
│   └── smoke-test.ts            # 3사 실제 CLI 온라인 E2E 스모크 테스트
├── src/
│   ├── db/                      # SQLite WAL 스키마 및 메시지 보드 트랜잭션 코어
│   ├── drivers/                 # agy/claude/codex 드라이버, 로컬 카탈로그 감지, 실시간 활동 파서
│   ├── mcp/                     # 멤버/Coordinator 통합 stdio MCP 서버 및 도구 검증
│   ├── orchestrator/            # 디스패치 오케스트레이터, Worktree 격리, 역할 기본값, Coordinator CLI
│   ├── sidecar/                 # HTTP/SSE 서버, 읽기 전용 스냅샷, Diff API, 무빌드 웹 UI
│   └── vendor/                  # 무설치 실행을 위한 최소 번들 순수 ESM 런타임(zod / yaml)
├── tests/                       # Node 네이티브 테스트 스위트 (79개 단위 및 통합 테스트)
└── docs/                        # 마일스톤 명세 및 구현 기록 (M1–M3)
```

---

## 개발 및 검증

```bash
# TypeScript 정적 타입 검사
npm run typecheck

# 전체 오프라인 테스트 스위트 실행 (79개 테스트: 실제 Git, SQLite WAL, MCP, 무의존성 설치, HTTP/SSE 포함)
npm test

# Antigravity 플러그인 매니페스트 엄격 검증
agy plugin validate . --strict --json

# 선택 사항: 3사 실제 CLI 온라인 E2E 스모크 테스트 (실제 agy / claude / codex 호출)
npm run smoke
```

## 보안 및 경계 보호

- **루프백 전용 Sidecar**: `127.0.0.1`에만 바인딩되며 `Host`/`Origin` 헤더를 엄격히 검증하고, 모든 변경성 `POST` 라우트에 `X-Sidecar-Token`을 필수 적용하며, 요청 본문 크기를 제한하고, `innerHTML` 싱크가 없는 엄격한 CSP를 적용합니다.
- **자격 증명 유출 제로**: 로컬 카탈로그 감지는 모델 및 추론 강도 관련 화이트리스트 키만 읽으며 API 키, 인증 토큰, 커스텀 프록시 주소는 절대 읽거나 노출하지 않습니다.
- **안전한 파일시스템 및 SQLite 접근**: 심볼릭 링크 방어 읽기(`O_NOFOLLOW`, `nlink === 1`), `.x-swarm/wt/` 내부로의 엄격한 Worktree 경로 제한, 활성 WAL이 없을 때 디스크 오염을 방지하는 읽기 전용 `immutable=1` 접근을 사용합니다.
- **비파괴적 정리**: `swarm_finish`는 정리되지 않은 변경 사항이 있거나 병합되지 않은 브랜치의 삭제를 거부하며, `merge` 또는 패치 동등 `cherry-pick` 통합이 검증된 경우에만 Worktree와 브랜치를 제거합니다.
