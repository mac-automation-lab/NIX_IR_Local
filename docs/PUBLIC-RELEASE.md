# 공개 전 검사와 독립 사본

이미 공개 저장소가 있다면 [Homebrew 버전 배포](#homebrew-버전-배포)를 참고하세요. 아래 독립 사본 내보내기는 최초 공개용입니다.

**개발 저장소는 비공개로 유지하세요.** 현재 파일을 정리해도 이전 이력에는 작성자·커미터 정보, 삭제한 파일, 태그 등이 남을 수 있습니다. [공개용 내보내기](../scripts/public-export.mjs)는 새 디렉터리에 현재 커밋의 파일만 기록하고 `main`에 중립적인 첫 커밋 하나를 만듭니다. 원본 브랜치와 원격은 바꾸지 않습니다.

## 1. 저장소 검사

저장소 루트에서 실행합니다. 감사에는 Node.js와 Git을 사용하며 모델을 호출하지 않습니다.

```sh
node scripts/public-audit.mjs
node scripts/public-audit.mjs --history
```

- 기본 검사는 Git 인덱스, 현재 추적 파일과 무시되지 않은 미추적 파일을 대상으로 합니다. `--history`를 붙이면 로컬에 있는 모든 참조에서 도달할 수 있는 과거 파일, 커밋 정보, 주석 태그와 경로도 검사합니다. 얕은 복제에서는 이력 검사를 중단합니다.
- `findings`에는 범주와 파일 지문, 줄 번호를 표시합니다. `observedTerms`는 탐지 코드·문서·테스트를 포함한 단어 출현 횟수입니다. 한 값이 여러 범주에서 검출될 수 있습니다. 종료 코드는 0이면 통과, 1이면 검토 필요, 2이면 검사 실패입니다.
- 개발자 홈 경로, 개인 이메일, 인증 문자열, 내부 주소, 웹훅, 로컬 상태 파일 등을 확인합니다. 검토한 메뉴 미리보기와 이전 버전의 미리보기만 이미지 지문으로 허용합니다. 이미지가 바뀌면 화면 내용과 메타데이터를 확인한 뒤 허용 목록을 갱신합니다.
- 코드에 쓰이는 일반 단어와 실제 고객명·프로젝트명을 자동으로 구별하는 데 한계가 있습니다. 별도 확인할 이름·도메인은 저장소 밖의 개인 파일에 한 줄에 하나씩 적습니다. 파일 내용은 대소문자를 구분하지 않는 문자열로만 사용됩니다. 이 파일을 커밋하거나 보고서에 붙이지 마세요.

```sh
node scripts/public-audit.mjs --history --patterns-file "$HOME/nix-release-private-terms.txt"
```

검출 파일은 경로 자체가 노출되지 않도록 상대 경로의 SHA-256 앞 12자리로 표시합니다. 로컬에서 추적 파일에 대응하는 지문을 확인하려면 아래 명령을 사용합니다. 출력은 외부에 공유하지 마세요.

```sh
git ls-files -z | node -e 'for (const path of require("fs").readFileSync(0,"utf8").split("\0").filter(Boolean)) console.log("file-"+require("crypto").createHash("sha256").update(path).digest("hex").slice(0,12),path)'
```

## 2. 검증과 내보내기

발견한 내용을 검토하고 현재 파일을 정리한 뒤 로컬에 커밋합니다. 실제 인증 정보가 노출된 경우에는 별도로 폐기·교체하세요. 사용자별 Codex 설정과 설치 백업은 저장소에 포함하지 않습니다. 명세·벤치마크에는 합성 입력과 집계 수치만 사용하고 개인 대화나 실행 로그를 추가하지 마세요.

```sh
pnpm install --frozen-lockfile
pnpm -s typecheck
pnpm -s test
pnpm -s build
pnpm -s composer:build
pnpm -s setup:test
pnpm -s plugin:verify
node scripts/public-audit.mjs
git status --short
```

플러그인 검증은 검토한 설치본이 있는 Mac에서 실행합니다. 신규 환경의 설치와 권한 승인은 [자동 설치 절차](../README.md#자동-설치-절차)를 참고하세요.

작업 트리가 깨끗해지면 아래처럼 저장소 밖에 존재하지 않는 새 경로를 지정합니다. 상위 디렉터리는 미리 존재해야 합니다. 필요한 경우 내보내기에도 같은 `--patterns-file` 옵션을 붙입니다.

```sh
out="$HOME/nix-ir-public"
node scripts/public-export.mjs "$out"
git -C "$out" rev-list --all --count
git -C "$out" remote
(cd "$out" && node scripts/public-audit.mjs --history && git fsck --full)
```

내보내기는 원본과 동일한 파일 트리인지 대조하고 공개용 사본의 커밋 전후를 모두 검사합니다. 결과는 커밋 1개, 원격 0개, 공개용 이력 검출 0건이어야 합니다. 원본의 이력 검토 결과는 별도로 보관합니다. 새 사본에는 기존 브랜치·태그·원격 설정·이전 커밋이 들어가지 않습니다.

## 3. 공개 범위 확인

새 사본을 다른 PC로 전달할 때는 해당 사본에서만 번들을 만들 수 있습니다.

```sh
git -C "$out" bundle create "$HOME/nix-ir-public.bundle" refs/heads/main
git -C "$out" bundle verify "$HOME/nix-ir-public.bundle"
git clone -b main "$HOME/nix-ir-public.bundle" "$HOME/nix-ir-check"
```

자동 검사는 GitHub의 이슈·PR·Actions 로그·릴리스 첨부·다른 복제본을 검사하거나 삭제하지 않습니다. 공개할 때는 권한과 배포 조건을 검토한 뒤 독립 사본을 새 빈 원격 저장소에 연결하세요. 기존 비공개 원격의 공개 전환, 강제 푸시, 원본 미러링은 이 절차에 포함되지 않습니다.

## Homebrew 버전 배포

기존 공개 저장소의 `main`은 Homebrew 탭으로도 사용됩니다. 사용자는 [한 줄 업데이트](../README.md#기존-사용자-업데이트)로 새 Cask를 받습니다. 문서만 수정할 때는 버전과 고정 커밋을 유지합니다. 같은 버전으로 다른 설치 파일을 배포하면 기존 사용자에게 업데이트가 표시되지 않고 빌드 폴더 대조에도 실패할 수 있습니다.

### 1. 새 소스 버전 준비

- [ ] 두 설치 경로를 함께 배포할 때는 `package.json`의 `installerVersion`과 `composerVersion`을 같은 새 버전으로 올립니다. Cask와 Formula가 각각 이 값을 빌드 폴더 이름으로 사용합니다.
- [ ] 플러그인을 변경했다면 `package.json`의 `version`, `plugins/nix-ir-local/plugin.json`의 `version`, `src/version.ts`를 일치시키고 관련 테스트의 기대값을 갱신합니다.
- [ ] 변경한 구성 요소와 버전을 README 및 하단 JSON에 반영합니다. 타입 검사, 테스트, 빌드, 설치기 검증과 공개 범위 검사를 거쳐 **소스 커밋**을 먼저 공개 `main`에 올립니다. 이전 Cask와 Formula는 이 시점까지 그대로 둡니다.

### 2. 배포 파일 고정

검증한 공개 소스 커밋에서 다음 명령으로 배포 URL과 체크섬을 구합니다. 공개 저장소와 비공개 저장소의 커밋 ID는 다를 수 있습니다.

```sh
(
  set -eu
  pin=$(git rev-parse --verify 'HEAD^{commit}')
  url="https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/$pin"
  tmp=$(mktemp -d)
  trap 'rm -f "$tmp/source.tar.gz" && rmdir "$tmp"' EXIT
  curl -fsSL "$url" -o "$tmp/source.tar.gz"
  tar -tzf "$tmp/source.tar.gz" "NIX_IR_Local-$pin/scripts/nix-ir-setup"
  printf '%s\n' "$url"
  shasum -a 256 "$tmp/source.tar.gz"
)
```

- [ ] [Cask](../Casks/nix-ir.rb)의 `version`, `url`, `sha256`을 갱신합니다. `installer script`와 `binary`의 두 경로도 압축 파일 안의 `NIX_IR_Local-<공개 커밋 ID>`로 맞춥니다.
- [ ] 메뉴가 이 파일을 데이터로 읽습니다. 버전은 숫자 세 부분으로 지정합니다. `version`, `url`, `sha256`은 각각 한 줄의 큰따옴표 문자열을 사용합니다. 배포 전에 `pnpm setup:test`와 `pnpm composer:verify`로 파서와 화면을 검사합니다.
- [ ] [Formula](../Formula/nix-ir-local.rb)의 `version`과 `revision`을 갱신합니다. 두 저장소 모두 같은 공개 소스를 가리켜야 합니다.
- [ ] 새 설치와 이전 버전에서의 업데이트를 별도 시험 환경에서 검증합니다. 기존 설정·제외·통계 보존, 권한 검토 후 재개, 시간 초과 후 재시도, 같은 버전 재실행을 확인합니다. 사용자 승인이나 신뢰 기록을 배포 파일에 포함하지 않습니다.

### 3. 게시 후 확인

Composer 3.26.0 이상에서 **해골 → 업데이트 확인…**을 열어 현재 버전과 배포 버전을 확인합니다. **지금 업데이트**를 누른 뒤 권한 검토와 앱 재실행을 거쳐 **업데이트 및 검증 완료**가 나타나는지 확인합니다. 다시 확인하면 최신 버전으로 표시되어야 합니다.

두 배포 정의를 검사하고 **배포 커밋**으로 반영합니다. 이전 버전이 설치된 시험용 Mac에서 다음 명령으로 새 버전이 표시되는지 확인합니다.

```sh
brew update
brew outdated --cask --verbose mac-automation-lab/nix-ir-local/nix-ir
brew upgrade --dry-run --cask mac-automation-lab/nix-ir-local/nix-ir
```

예상한 버전과 작업 범위가 맞으면 실제 업그레이드 후 `nix-ir-setup --version && nix-ir-setup verify`를 실행합니다. 배포 버전, `verified`, 훅 3개와 Composer 상태를 확인합니다. 동일 버전에서의 모의 실행만으로는 이전 버전에서의 업그레이드를 검증할 수 없습니다.
