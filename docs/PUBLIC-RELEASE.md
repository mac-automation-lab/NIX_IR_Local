# 공개 전 검사와 독립 사본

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
