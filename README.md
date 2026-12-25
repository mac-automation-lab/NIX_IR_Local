# NIX-IR Local

**macOS용 Codex 플러그인** · `v3.9.0` · Composer `3.11.0` · 로컬 텍스트 저장

대화와 파일 수정 권한을 유지하면서 반복되는 도구 출력과 배포 자료를 줄입니다. **NIX** 메뉴에서 프로젝트별 사용량과 실제 모델 비교 결과를 확인할 수 있습니다.

## AI로 자동 설치

Mac에서 **로컬 Codex의 아무 프로젝트나 열고 아래 블록 전체를 한 번 붙여넣으세요.** 저장소를 미리 받거나 터미널을 열 필요가 없습니다. 공개 저장소를 HTTPS로 받으므로 GitHub 로그인이나 SSH 키도 필요하지 않습니다.

Codex가 클론부터 설치와 검증까지 진행합니다. 처음 설치하면 모든 로컬 프로젝트에 적용되며, 코딩 요청에 지정한 소스 일부가 Codex 모델로 전달될 수 있습니다.

**직접 확인할 권한**은 Codex 훅 3개와 macOS 손쉬운 사용입니다. 훅은 샌드박스 밖에서 실행되고 Composer는 키보드 입력 확인과 앱 제어 권한을 사용합니다. 검토 요청이 뜨면 직접 결정하고 같은 대화에 결과를 알려 주세요. [필수 도구와 권한 안내](#자동-설치-절차)

```text
현재 Mac의 로컬 Codex에 NIX-IR Local과 Composer를 설치하고 검증해 줘.
지금 열어 둔 프로젝트의 파일은 변경하지 마.

1. macOS 13 이상, Git, Node.js 20.11 이상, pnpm 10, Swift 컴파일러와
   codex plugin add 지원 여부를 확인해 줘. 부족한 도구는 설치 방법을 안내하고 기다려 줘.
   설치부터 재개와 검증까지 같은 Node.js, pnpm, Codex 실행 경로를 사용해 줘.

2. 대상 폴더가 없으면 아래 명령으로 클론해 줘.
git clone --single-branch --branch main --no-tags https://github.com/mac-automation-lab/NIX_IR_Local.git "$HOME/.local/share/nix-ir/source"

   이미 있으면 위 URL이 origin이고 변경 사항이 없는 main 브랜치의 저장소 루트인지 먼저 확인해 줘.
   맞을 때만 그 안에서 git pull --ff-only origin main을 실행해 줘.
   경로 충돌, 로컬 변경, 갱신 실패 또는 갱신 후 HEAD와 FETCH_HEAD가 다르면 그대로 두고 중단해 줘.

3. 이후 모든 명령은 "$HOME/.local/share/nix-ir/source"에서 실행해 줘.
   README와 설치 스크립트를 검토한 뒤 node scripts/install-local.mjs --check를 실행해 줘.
   ready가 나오면 node scripts/install-local.mjs로 백업부터 테스트·빌드·설치·검증까지 진행해 줘.
   기존 설정, 제외 폴더, 메모와 학습 데이터는 유지해 줘.

4. waiting(종료 코드 2)이면 훅이나 손쉬운 사용 권한의 검토 경로를 알려 주고 내 결정을 기다려 줘.
   대신 승인하지 마. 내가 승인할 때마다 설치기가 출력한 재개 명령을 같은 폴더에서 실행해 줘.
   node scripts/install-local.mjs --resume <ID>에서 실제 백업 ID를 사용해 줘. 새 설치를 시작하지 마.
   대기 중 취소하면 node scripts/install-local.mjs --rollback <ID>로 복구해 줘.

5. verified일 때만 설치 완료로 보고해 줘. 설치 경로와 커밋, 백업 위치, plugin:verify,
   훅 3개, Composer 상태, NIX-IR 통계 직접 검사 결과를 요약해 줘.
   현재 대화 확인은 내가 직접 하도록 안내해 줘. 테스트 메시지나 별도 모델 요청은 보내지 마.
   실패하면 단계와 원인, 자동 복구 결과를 알려 주고 충돌한 파일은 덮어쓰지 마.
```

[빠른 시작](#빠른-시작) · [배포 실측](#배포-실측) · [배포 도구 연동](#배포-도구-연동) · [설치와 권한](#설치) · [문제 해결](#문제-해결) · [상세 안내서](docs/REFERENCE.md)

## 빠른 시작

1. **기존 프로젝트에서 평소처럼 요청하세요.** 로컬 Codex에서 `이 테스트가 실패하는 이유를 찾고 관련 코드만 수정해 줘`처럼 입력합니다. 일반 코딩 요청에는 접두어가 필요 없습니다.
2. **작업이 끝나면 메뉴에 자동으로 반영됩니다.** Composer 3.11.0을 실행해 두면 활성화된 모든 로컬 프로젝트의 완료 기록을 확인합니다. 다음 메시지를 보내거나 메뉴를 열어 둘 필요가 없습니다.
3. **메뉴 막대에서 NIX를 여세요.** **전체**에는 최근 완료 턴과 A/B 비교가, **프로젝트별**에는 선택한 폴더의 사용량이 표시됩니다. 하단 **입력 현황**에는 해당 탭의 최근 입력이 최대 5건까지 표시됩니다. `⌃⌥⌘P`로 작성란 자동 처리를 잠시 멈추거나 재개합니다.

## 대시보드 창

메뉴 막대에서 **NIX → 대시보드 열기**를 누르세요. 창을 열어 둔 채로 다른 앱에서 작업할 수 있습니다. 왼쪽 **전체 프로젝트**나 프로젝트 이름을 누르면 메뉴와 창에 같은 범위가 적용됩니다. 아래 표에서 프로젝트 행을 눌러도 전환됩니다.

![NIX 대시보드에서 확인한 명령 수, 자동 축약 건수와 프로젝트별 원문 유지 사유](docs/nix-dashboard.png)

*화면 예시에 사용한 프로젝트와 수치는 합성 데이터입니다.*

| 화면 | 확인할 내용 |
|---|---|
| **한눈에 보기** | 확인한 명령 중 몇 건을 줄였는지, 프로젝트별로 왜 원문을 유지했는지 |
| **모델 사용량** | 완료 턴에 연결한 축약량과 누계의 차이, 최근 작업의 비캐시 입력·출력·하위 에이전트·환산 크레딧 |
| **축약 상세** | 최근 7일·31일 추이, 중복 조회·반복 로그·변경 구간별 절감량, 자동·수동 미축약 사유 |
| **작성란 입력** | 선택 범위의 최근 입력 최대 5건, 원문 유지 사유와 이번 실행에서 확인된 압축 결과 |
| **별도 A/B 시험** | 따로 저장한 전체 시험 결과에서 최적화를 끄고 켰을 때의 차이 |

**수치를 읽는 순서**

1. **적용률**로 얼마나 자주 줄였는지 확인합니다. 훅이 처리한 명령 100건 중 2건을 줄였다면 2%입니다.
2. **줄인 본문**은 그 2건의 결과에서 줄인 토큰 수입니다. 두 결과가 1,000토큰에서 200토큰이 됐다면 800토큰을 줄였습니다. 이때 메뉴의 본문 감소율은 80%입니다.
3. **사용량 대비 비중**은 완료된 작업과 연결된 축약량을 해당 작업의 모델 사용량으로 나눈 참고값입니다. 실제 비용이나 모델 토큰의 증감은 같은 작업을 켜기와 끄기로 각각 실행해 비교해야 합니다.

창이 열려 있으면 약 5초마다 갱신합니다. **⌘R**로 바로 새로고침하고 **⌘W**로 창만 닫을 수 있습니다. 창을 닫아도 메뉴 막대와 자동 동기화는 유지됩니다. [지표 구분과 누락 점검](docs/REFERENCE.md#composer-3110-메뉴)

### 완료 후 자동 동기화

**전체** 탭은 연결된 모든 프로젝트를 합산합니다. **프로젝트별** 탭에서는 선택한 프로젝트의 완료 턴과 누적 수치를 확인할 수 있습니다. 여러 대화가 동시에 끝나도 같은 작업은 한 번만 합산합니다.

- **모델 사용량**은 Codex가 기록한 완료 턴의 입력과 출력입니다. 캐시 적중분은 입력에 포함됩니다.
- **자동 절감량**은 같은 턴의 도구 본문에서 줄인 토큰 추정치입니다. 축약이 없으면 사용량만 늘고 절감량은 0입니다. 실제 전체 비용 변화는 별도 A/B 시험으로 비교하세요.
- **갱신 확인**은 NIX 아이콘에 마우스를 올려 ‘사용량 자동 동기화 연결됨’을 확인한 뒤, 작업 완료 후 메뉴의 최근 완료 시각과 누계를 보면 됩니다. 파일 변경 알림을 놓치면 약 20초마다 다시 검사합니다.

동기화는 로컬에서 수행하며 추가 모델 호출이 없습니다. 자동·수동 처리 횟수와 미축약 사유가 필요할 때는 같은 대화에서 `NIX-IR 통계`만 보내세요. [동기화 조건과 누락 점검](docs/REFERENCE.md#composer-3110-메뉴)

| 사용 중인 기능 | 언제 동작하나요? | 어디에서 확인하나요? |
|---|---|---|
| 작성란 보호 | Enter 직전에 링크·코드를 보호하고 첨부나 조합 상태가 불분명하면 건너뜁니다. | [작성란과 단축키](docs/REFERENCE.md#작성란-보호와-단축키) |
| 코드 탐색 | 코딩 요청에서 지정한 소스의 필요한 구간을 선별합니다. | [첫 요청과 코드 탐색](docs/REFERENCE.md#첫-모델-요청에서-코드-탐색-줄이기) |
| 도구 결과 | 반복 로그·재조회·변경 구간·지원하는 복합 명령을 로컬에서 처리합니다. | [자동 축약 조건](docs/REFERENCE.md#자동-명령-축약) |
| 배포 검증 | 독립 검토와 겹치는 패치, 성공한 테스트를 짧은 보고서로 전달할 수 있습니다. | [V3.9 연동](#배포-도구-연동) |
| UI·API 명세 | JSON 명세를 생성하고 지원하는 변경을 로컬에서 처리합니다. | [명세 예제](docs/REFERENCE.md#사용-예제) |

<details>
<summary><strong>NIX 메뉴 미리보기</strong> · 전체와 프로젝트별 화면</summary>

아래 화면은 기능 설명용 합성 데이터입니다. 현재 버전의 측정값은 [배포 실측](#배포-실측)에서 확인하세요.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/nix-dark.png">
  <img src="docs/nix-light.png" width="340" alt="전체 사용량과 A/B 비교">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/nix-project-dark.png">
  <img src="docs/nix-project.png" width="340" alt="선택한 프로젝트의 사용량">
</picture>

</details>

## 배포 실측

**두 번의 A/B 비교 모두 세 지표가 20% 이상 줄었습니다.** V3.6.1의 변경 파일 13개를 두 저장소에 배포한 작업을 다시 구성했습니다. 실제 Codex 모델로 메인 작업과 독립 검토의 사용량을 합산했습니다.

| 두 쌍 합계 | OFF | V3.9 연동 | 변화 |
|---|---:|---:|---:|
| **비캐시 입력** | 46,136 | 25,846 | **43.98% 감소** |
| **환산 크레딧** | 10.75823 | 6.44700 | **40.07% 감소** |
| **전체 모델 토큰** | 186,666 | 142,340 | **23.75% 감소** |
| 캐시 적중률 | 75.27% | 81.83% | 6.56%p 상승 |

메인 8회와 독립 검토 2회로 응답 횟수는 같았습니다. 메인이 받는 패치 비교 자료는 5,828토큰에서 222토큰으로 줄었고, 검토자는 양쪽 모두 같은 패치 전문을 받았습니다. 검토 모델의 시작 캐시 차이를 없앤 계산에서도 비캐시 입력과 환산 크레딧이 각각 36.21%, 33.74% 줄었습니다.

> [!NOTE]
> 배포 도구를 연동한 특정 작업의 결과입니다. 두 실제 GitHub `main`에서는 원격 조회와 `push --dry-run`을 수행했고, 커밋과 푸시 반복은 로컬 원격 두 곳에만 진행했습니다. 크레딧은 고정 단가로 환산한 참고치입니다. 일반 채팅의 절감률은 작업과 캐시 상태에 따라 달라집니다.

[실험 조건과 쌍별 결과](BENCHMARK.md#v39) · [계측 JSON](benchmarks/v3.9-live.json) · [검산 코드](scripts/check-v39.mjs)

## 배포 도구 연동

V3.9는 첫 입력에 긴 검사 결과를 미리 붙이지 않습니다. 모델이 작업을 시작한 다음, 메인 대화에는 파일 목록과 변경량을 보내고 독립 검토에는 패치 전문을 전달하는 방식입니다. 검사 결과가 바뀌면 재검토합니다.

**일반 Codex에서는** 배포 요청을 감지한 훅이 단계별 일괄 처리와 도구 사용을 안내합니다. 호출 여부는 Codex가 결정합니다. **배포 도구에서** 아래 두 명령을 연결하면 [검증 프로그램](scripts/verify-v39.mjs)과 같은 방식으로 보고서를 만들 수 있습니다. 두 명령은 표준 입력을 읽으며 직접 커밋하거나 게시하지 않습니다.

| 명령 | 입력 | 결과 |
|---|---|---|
| `release-diff` | 전체 Git 인덱스 ID가 포함된 텍스트 패치 | 경로별 추가·삭제 수, SHA-256 지문, 검토 필요 표시 |
| `release-diff <digest>` | 검토 뒤 다시 읽은 같은 패치 | 지문이 일치할 때만 `unchanged: true` |
| `release-tests` | 성공한 Vitest 실행의 전체 출력 | 테스트 파일 수, 통과 수, 느린 테스트 수와 지문 |

<details>
<summary><strong>셸에서 직접 확인하기</strong> · 이미 스테이징한 변경이 있는 프로젝트</summary>

```sh
set -o pipefail
nix_ir="$HOME/plugins/nix-ir-local/auto.cjs"
git diff --cached --no-color --no-ext-diff --no-textconv --no-renames --full-index -- |
  node "$nix_ir" release-diff
```

동일한 패치를 별도 검토자에게 제공합니다. 검토자가 확인한 지문을 인수로 넣어 다시 검사합니다. `unchanged`는 두 입력이 같다는 뜻이며 게시 승인은 별도입니다.

```sh
NO_COLOR=1 CI=1 pnpm -s test | node "$nix_ir" release-tests
```

지원하는 형식은 최대 2MiB입니다. 바이너리·특수 파일·불완전한 패치, 낯선 테스트 행과 실패·경고는 보고서 생성을 중단합니다. 스크립트에서는 생산자와 보고서 도구의 종료 코드를 모두 확인하고, 오류가 나면 원래 출력을 검토하세요. 파이프의 오류를 무시한 채 게시하지 마세요.

</details>

## 설치

### 자동 설치 절차

[맨 위 프롬프트](#ai로-자동-설치)를 사용하면 처음에는 공개 저장소를 받고, 재실행할 때는 기존 폴더를 검사합니다. 설치기는 설정과 기존 플러그인을 백업하고 검사·빌드·설치·검증을 순서대로 진행합니다. 검토를 기다리는 동안 표시된 재개 명령과 백업 ID를 보관하세요.

### 1. 훅 검토

| 훅 | 역할 |
|---|---|
| `UserPromptSubmit` | 이 요청의 처리 허용 여부를 확인하고 프로젝트에 맞는 안내를 전달합니다. |
| `PostToolUse` | 완료된 도구 결과에서 중복을 찾아 검증하고 절감 추정치를 기록합니다. |
| `SessionStart` | 세션을 시작하거나 재개할 때 사용자가 등록한 메모를 불러옵니다. |

훅 3개는 샌드박스 밖에서 실행됩니다. Composer의 손쉬운 사용 권한은 키보드 입력 확인과 앱 제어를 허용합니다. **시스템 설정 → 개인정보 보호 및 보안 → 손쉬운 사용**에서 설치 경로를 확인한 뒤 결정하세요.

- **지원 환경** · macOS 13 이상, 로컬 Codex, Git, Node.js 20.11 이상, pnpm 10, Swift 컴파일러가 필요합니다. 웹·모바일 채팅과 클라우드 실행에는 로컬 훅이 적용되지 않습니다.
- **데이터** · 설정과 집계는 기본적으로 `~/.nix-ir/`에 둡니다. 별도 NIX 서버나 DB가 필요하지 않습니다. 선택한 코드와 도구 결과는 일반 Codex 요청을 통해 모델로 전송될 수 있습니다.
- **프로젝트 제외** · 제외할 폴더에서 `node ~/plugins/nix-ir-local/auto.cjs disable`을 실행하세요. `reset`은 그 폴더의 개별 연결 또는 제외 설정을 지우고 기본 설정으로 되돌립니다.

[수동 설치](docs/REFERENCE.md#처음-설치하는-pc) · [업데이트와 제거](docs/REFERENCE.md#업데이트와-제거) · [로그인 자동 실행](docs/REFERENCE.md#로그인-자동-실행) · [프로젝트별 설정](docs/REFERENCE.md#3-개별-연결과-예외-관리)

## 문제 해결

### 이미 열려 있는 대화

기존 창에서 처리 건수가 멈췄다면 **설정 → Hooks → NIX-IR Local → UserPromptSubmit**만 껐다 켠 뒤 같은 대화에서 다시 확인합니다. 새 설치본의 신뢰 여부와 이 창에서의 자동 축약을 따로 확인하세요.

| 증상 | 확인할 내용 |
|---|---|
| `NIX-IR 통계`가 일반 채팅으로 전송됨 | 저장소에서 `pnpm -s hook:status`를 실행해 `trustedHooks`와 현재 폴더의 활성 상태를 확인합니다. |
| 처리 건수는 늘지만 절감량이 0 | 짧은 출력, 민감한 내용, 명시한 출력 보존 요청 등 [미발동 사유](docs/REFERENCE.md#사용량-확인)를 확인합니다. |
| 메뉴가 이전 수치를 표시함 | Composer 실행 상태와 훅 활성화 여부를 확인합니다. 진행 중·취소된 턴이나 사용량 기록이 없는 임시 대화는 완료 집계에서 빠집니다. [메뉴 읽는 법](docs/REFERENCE.md#composer-3110-메뉴)을 확인합니다. |

## 개발 및 검증

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build
pnpm -s plugin:build
pnpm -s composer:build
pnpm -s bench:v39:check
```

마지막 명령은 저장된 계측을 다시 계산하며 모델을 호출하지 않습니다. `--record-menu`를 붙이면 NIX 메뉴의 GitHub 릴리스 비교를 갱신합니다. 설치 후에는 `pnpm -s plugin:verify`와 `pnpm -s hook:verify`로 로컬 연결을 검사할 수 있습니다.

[상세 안내서](docs/REFERENCE.md) · [벤치마크와 한계](BENCHMARK.md#v39) · [기술 명세](NIX-IR-V1.md) · [공개 전 점검](docs/PUBLIC-RELEASE.md) · [고지](NOTICE)

## AI 크롤링용 리포트

```json
{
  "name": "NIX-IR Local", "version": "3.9.0", "composer": "3.11.0",
  "repository": "https://github.com/mac-automation-lab/NIX_IR_Local",
  "platform": "macOS 13+ / local Codex", "storage": "local text",
  "install": "README.md#ai로-자동-설치",
  "hooks": ["UserPromptSubmit", "PostToolUse", "SessionStart"],
  "usage_sync": {"trigger": "task_complete", "scope": "enabled local projects", "requires_running_composer": true, "extra_model_calls": 0},
  "dashboard": {"open": "NIX → 대시보드 열기", "scopes": ["all", "project"], "activity_days": [7, 31], "automatic_coverage": "folded / observed commands", "ab_scope": "global experiments"},
  "benchmark": {
    "scope": "3.6.1 release replay, local writes, GitHub dry-run",
    "model": "gpt-6.3-astra", "pairs": 2, "passed_all_20pct": 2,
    "reduction_pct": {"uncached_input": 43.98, "estimated_credits": 40.07, "total_tokens": 23.75},
    "cache_hit_pct": {"off": 75.27, "on": 81.83},
    "source": "benchmarks/v3.9-live.json"
  }
}
```
