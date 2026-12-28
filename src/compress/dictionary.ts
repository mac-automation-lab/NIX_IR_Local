import { createHash } from "node:crypto";
import { analyzeInline } from "./inline.js";
import { counts, observe } from "./memory.js";

// Only complete, audited language fragments are eligible. A key denotes a
// rule, never a pair of user-supplied words. No names or slot values are
// looked up or sent to the model as abbreviations.
type Entry = readonly [sources: string[], first: string, familiar?: string];
const entries: Entry[] = [
  [["기존 대화 문맥이랑 파일 수정 권한 유지하면서", "기존 대화 문맥과 파일 수정 권한 유지하면서"],
    "기존 대화 문맥과 파일 수정 권한 유지하며", "기존 대화 문맥과 파일 수정권 유지하며"],
  [["기존 대화 문맥 유지하면서"], "기존 대화 문맥 유지하며"],
  [["공개랑 비공개 레포 main에 둘 다 올려둬", "공개랑 비공개 레포 main에 둘다 올려둬"],
    "공개와 비공개 레포 main에 모두 올려둬", "공개와 비공개 레포 main에 모두 올려"],
  [["실제 개발 작업 기준으로"], "실제 개발 작업 기준", "실제 개발 기준"],
  [["전체 모델 토큰이랑"], "전체 모델 토큰과"],
  [["모델 호출 횟수"], "모델 호출 수"],
  [["지금 이 대화에서도"], "현재 대화에서도"],
  [["자동 압축이 실제로 적용되는지 확인해봐", "실제로 자동 압축이 적용되는지 확인해봐"],
    "자동 압축 실제 적용 여부 확인해봐", "자동 압축 실제 적용 여부 확인해"],
  [["실제로 적용되는지 확인해봐", "실제로 적용되는지 확인해줘"], "실제 적용 여부 확인해줘"],
  [["실제로 동작하는지 확인해줘", "실제로 작동하는지 확인해줘"], "실제 동작 여부 확인해줘"],
  [["실제로 적용되고 있는지"], "실제 적용 중인지"],
  [["정상으로 돌아가고 있는지", "정상적으로 돌아가고 있는지"], "정상 작동 중인지"],
  [["원인 찾아서 수정하고", "원인을 찾아서 수정하고"], "원인 찾아 수정하고"],
  [["원인 찾아서 수정해줘", "원인을 찾아서 수정해줘"], "원인 찾아 고쳐줘"],
  [["자동으로 적용되게 해줘"], "자동 적용되게 해줘"],
  [["자동으로 처리되게 해줘"], "자동 처리되게 해줘"],
  [["실제 동작 검증한 다음", "실제 동작 검증하고 나서"], "실제 동작 검증 후"],
  [["실제로 검증한 다음", "실제로 검증하고 나서"], "실제 검증 후"],
  [["얼마나 줄었는지 보여줘"], "얼마나 줄었나 보여줘", "감소폭 보여줘"],
  [["얼마나 줄어드는지 확인해봐"], "감소폭 확인해봐"],
  [["줄어드는지 검증해서"], "감소 여부 검증 후"],
  [["줄어드는지 확인해봐"], "감소 여부 확인해봐"],
  [["작업이 끝나면", "작업이 완료되면"], "작업 완료 후"],
  [["테스트까지 진행해줘", "테스트까지 진행해 줘"], "테스트까지 해줘"],
  [["테스트 진행하고", "테스트를 진행하고"], "테스트하고"],
  [["검증 진행하고", "검증을 진행하고"], "검증하고"],
  [["구현 진행해줘", "구현을 진행해줘"], "구현해줘"],
  [["변경된 부분이 어디인지"], "변경 위치"],
  [["업데이트할때마다", "업데이트할 때마다", "업데이트 할 때마다"], "업데이트마다"],
  [["설치할때마다", "설치할 때마다"], "설치마다"],
  [["처음 설치할때", "처음 설치할 때", "처음 설치했을 때"], "첫 설치 때"],
  [["처음 사용할 때", "처음 사용할때"], "첫 사용 시"],
  [["다시 등록해야 되는지", "다시 등록해야 하는지"], "재등록해야 하는지"],
  [["보여줄 수 있도록"], "보여줄 수 있게"],
  [["확인해볼 수 있게", "확인해 볼 수 있도록", "확인할 수 있도록"], "확인 가능하게"],
  [["어떻게 하면 되는지 알려줘", "어떻게 하는 건지 알려줘", "어떻게 해야 하는지 알려줘"], "방법 알려줘"],
  [["차이점이 뭔지 설명해줘", "차이점이 무엇인지 설명해줘"], "차이점을 설명해줘", "차이를 설명해줘"],
  [["사용할 수 있는지 없는지 확인해줘"], "사용 가능 여부 확인해줘"],
  [["할 수 있는지 없는지 확인해줘"], "가능 여부 확인해줘"],
  [["어떤 차이가 있는지 알려줘", "어떤 차이점이 있는지 알려줘"], "차이점 알려줘", "차이 알려줘"],
  [["이해하기 쉽도록 설명해줘", "이해하기 쉽게 설명해줘"], "알기 쉽게 설명해줘", "쉽게 설명해줘"],
  [["한눈에 알아볼 수 있도록", "한눈에 알아볼 수 있게"], "한눈에 보이게"],
  [["알아보기 쉽게 정리해줘", "보기 쉽게 정리해 줘"], "보기 쉽게 정리해줘"],
  [["그게 무슨 뜻인지 알려줘"], "그 뜻을 알려줘"],
  [["이유가 무엇인지 설명해줘"], "이유를 설명해줘"],
  [["정확한 이유가 뭔지 알려줘"], "정확한 이유를 알려줘"],
  [["어떻게 해야 하는 거야", "어떻게 하면 되는 거야"], "어떻게 해야 해"],
  [["할수없어"], "할 수 없어"],
];

// One pass, longest exact span first. No cascading rules, no matches within
// Korean words, identifiers, masked items or file paths.
const lexicon = new Map<string, { first: string; familiar?: string; key?: string }>();
for (const [sources, first, familiar] of entries) {
  const key = familiar && createHash("sha256").update("composer-v1\0" + sources[0]).digest("hex");
  for (const source of sources) lexicon.set(source, { first, familiar, key });
}
const alternatives = [...lexicon.keys()].sort((a, b) => b.length - a.length)
  .map(source => source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const pattern = new RegExp("(^| )(" + alternatives + ")(?=[ ,.?!]|$)", "gu");

export async function dictionaryCandidates(root: string, project: string, masked: string, preview: boolean, prior?: string) {
  if (masked.length > 8192 || !/[가-힣]/u.test(masked)) return [];
  // Preserve Korean middle dots without changing the shared hook's prose
  // grammar. A pre-existing marker makes this extra pass ineligible.
  const dot = "NIXDOT__";
  if (masked.includes(dot)) return [];
  const keys = new Set<string>();
  let matched = false;
  function rewrite(input: string, seen?: Record<string, number>) {
    // Reuse the same whole-message vetoes for verbatim requests, code,
    // malformed lines and private material. Collect hits only speculatively.
    return analyzeInline(input.replaceAll("·", dot), sentence => {
      if (sentence.length > 1024 || !/(?:[?]|줘|해봐|해|둬|줄래|주세요|궁금해|있어|없어|되나|되나요|있나요|가능해|알려줘|부탁해|하자|싶어|해라|하세요|진행|적용|정리|확인|검증)[.!]?$/u.test(sentence)) return sentence;
      return sentence.replace(pattern, (_, space: string, source: string) => {
        const { first, familiar, key } = lexicon.get(source)!;
        matched = true;
        if (key) keys.add(key);
        return space + (key && familiar && seen && seen[key] >= 3 ? familiar : first);
      });
    }).base.replaceAll(dot, "·");
  }
  const first = rewrite(masked);
  if (!matched || first === masked) return [];
  const seen = project && keys.size ? await (preview ? counts : observe)(root, project, [...keys]) : {};
  const results = [first];
  if ([...keys].some(k => seen[k] >= 3)) results.push(rewrite(masked, seen));
  // Count only matches in the initial draft. A successful legacy rewrite
  // can be shortened further, but must never train the dictionary again.
  if (prior && !prior.includes(dot)) results.push(rewrite(prior, seen));
  return results;
}
