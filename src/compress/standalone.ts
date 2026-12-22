import { isSensitive } from "./rules.js";

// Routing only. Never strip wording from the request or modify a code literal here.
const style = [
  /^답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 *(?:줘|주세요)$/u,
  /^(?:답변은 )?(?:한국어|영어)로 (?:답해|답변해|작성해|설명해) *(?:줘|주세요)$/u,
  /^(?:답변은 )?최대 [1-9]\d{0,2}(?:문장|단어|줄)(?:으로|로) (?:답해|작성해) *(?:줘|주세요)$/u,
  /^(?:핵심만 |초보자도 )?(?:짧게|간략하게|간단히|자세히|자세하게|상세히|쉽게|이해하기 쉽게|쉽게 이해할 수 있도록|알기 쉽게) (?:설명해|답해) *(?:줘|주세요)$/u,
  /^(?:please )?keep (?:your answer|it) (?:brief|short|concise)(?: and easy to understand)?(?:, focusing on the main points)?$/i,
  /^(?:please )?(?:provide your answer|respond|answer) in (?:plain )?(?:korean|english)$/i,
  /^(?:please )?limit your answer to at most [1-9]\d{0,2} (?:words?|sentences?|lines?)$/i,
  /^(?:please )?explain this in simple terms(?: that a beginner can understand)?$/i,
];
const courtesy = /^(?:(?:혹시 )?가능(?:하시다면|하다면|하면)|부탁드립니다|(?:could|would|can) you(?: please)?|please|if possible)[, ]+/iu;

function singleQuestion(prose: string) {
  const questions = new Set<string>();
  for (const part of prose.split(/\n+|(?<=[.?!。])\s+/u)) {
    const line = part.trim().replace(/[.?!。:]+$/u, "").replace(/\s+/gu, " ");
    if (line.length > 512) return;
    if (line && !style.some(pattern => pattern.test(line))) questions.add(line);
  }
  if (questions.size !== 1) return;
  let [question] = questions;
  while (courtesy.test(question)) question = question.replace(courtesy, "");
  return question.replace(/^(?:briefly |간략하게 |간단히 )/iu, "");
}

// Only a complete question next to one supplied code sample is eligible. No shell
// languages, instructions outside the question, file lookups or execution requests.
const fence = /(?:^|\n)[ \t]*\x60{3}(?:js|ts|jsx|tsx|javascript|typescript|python|py|java|go|rust|rs|c|cpp|csharp|cs|ruby|swift|kotlin)?[ \t]*\n([^\x60]+)\n[ \t]*\x60{3}[ \t]*(?=\n|$)/iu;
const codeRequests = [
  /^(?:(?:이|아래|다음|위)(?:의)? )?(?:함수|코드|프로그램)(?:의|가|는|은)? *(?:어떻게 동작하는지|무엇을 (?:반환)?하는지|동작(?: 원리)?|실행 결과|출력(?:값)?|반환값|시간 복잡도|결과)?(?:을|를|이|가|은|는)? *(?:간략하게 |간단히 )?(?:설명해|알려) *(?:줘|주세요)$/u,
  /^(?:이|아래|다음|위)? *(?:함수|코드)(?:의)? *(?:출력값|반환값|결과|시간 복잡도)(?:은|는|이|가) *(?:뭐야|뭔가요|무엇인가요)$/u,
  /^(?:explain )?what (?:(?:this|the following|the above) (?:code|function|snippet|program) (?:does|returns|prints)|does (?:this|the following|the above) (?:code|function|snippet|program) (?:do|return|print))$/i,
  /^(?:explain |what is )(?:the (?:output|return value|time complexity|space complexity) of )?(?:this|the following|the above) (?:function|code|snippet|program)$/i,
  /^(?:explain how (?:this|the following) (?:function|code) works|how does (?:this|the following) (?:function|code) work)$/i,
];

// A snippet may call its own helpers, or familiar language constructs. Unknown
// calls often depend on the workspace, whose definitions the child cannot see.
const commonCall = /^(?:if|for|while|switch|catch|return|function|print|println|printf|log|len|range|enumerate|zip|int|float|str|list|tuple|dict|set|sorted|sum|min|max|abs|round|pow|sqrt|floor|ceil|String|Number|Boolean|Array|Map|Set|parseInt|parseFloat|map|filter|reduce|forEach|push|pop|slice|split|join|sort|reverse|append|toString|toUpperCase|toLowerCase|upper|lower|trim|strip)$/u;
function hasUnknownCalls(source: string) {
  const declared = new Set<string>();
  for (const match of source.matchAll(/\b(?:function|def|fn|func|fun|class|const|let|var|void|int|double|float|long|bool|boolean|string|String)\s+([$_\p{L}][$_\p{L}\p{N}]*)/gu)) {
    declared.add(match[1]);
  }
  for (const match of source.matchAll(/(?<![$_\p{L}\p{N}])([$_\p{L}][$_\p{L}\p{N}]*)\s*\(/gu)) {
    if (!declared.has(match[1]) && !commonCall.test(match[1])) return true;
  }
  return false;
}

function selfContainedCode(question: string, source: string) {
  if (!codeRequests.some(pattern => pattern.test(question))) return false;
  if (/\b(?:require|import|include|fetch|open|exec|eval|spawn|subprocess|curl|sudo|process|system)\b|https?:\/\/|(?:^|\n)\s*[$>]/iu.test(source)) return false;
  return /\b(?:function|def|fn|func|class|const|let|var|return|print|console\.log|println|printf)\b/u.test(source)
    && !hasUnknownCalls(source);
}

const needsContext = [
  /\b(?:this|that|these|those|it|its|they|them|we|you|your|i|my|our|here|there|above|below|following|former|latter|same|again|previous|earlier|last|next|other|prior|instead|also|too|continue)\b/i,
  /\b(?:nix-ir|conversation|chat|answer|examples?|issues?|errors?|problems?|results?|fail\w*|context|changes|history|instead|more)\b/i,
  /(?:^| )(?:이|그|저|내|전|앞|뒤|위|아래|다음|우리|나의|제)(?: |$)|(?:^| )[이그저](?:것|거|게|건|걸|쪽|번)|이전|방금|아까|직전|앞서|앞의|위의|위에|아래의|해당|여기|거기/u,
  /다시|계속|이어서|추가로|마저|나머지|같은|대화|네가|내가|답변|설명한|오류|문제|결과|이렇게|저렇게|설정|맥락|왜 그런/u,
  /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)) (?:one|option|choice|method|approach|step|part|point|section|item|case|solution)\b/i,
  /\b(?:step|option|choice|method|approach|part|point|section|item|case|solution) (?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i,
  /(?:^| )(?:첫|두|세|네|다섯|여섯|일곱|여덟|아홉|열|\d+) *번째|(?:^| )(?:제 *)?\d+ *(?:번|단계|항목)|(?:^| )(?:둘 중|전자의|후자의|앞선|언급한)/u,
  // Generic references without a named subject, e.g. "the approach" vs
  // "the approach used in binary search", cannot stand alone.
  /^(?:what (?:is|are)|explain|describe|compare|how (?:does|do)) (?:the )?(?:main |underlying |proposed |chosen )?(?:differences?|reasons?|causes?|two|options?|pros and cons|details?|methods?|approaches|approach|plans?|steps?|solutions?|implementation|design|structure|algorithm|system|process)(?: work| in detail| briefly| in simple terms)?$/i,
  /^(?:(?:관련|전체|기존|핵심|주요|구체적인) )?(?:차이(?:점)?|이유|원인|장단점|내용|구조|설계 의도|동작 원리|원리|방법|방식|해결책|대안|대상|과정|흐름|단계|항목|세부 사항|세부사항)(?:은|는|을|를|이|가)? *(?:자세히 |자세하게 |구체적으로 |쉽게 |간략하게 |간단히 )?(?:설명해|비교해|알려|뭐야|뭔가요|무엇인가요|어떻게 되나요)/u,
  /(?:^| )(?:더 |좀 더|그럼|그런데|그런|그렇게|마찬가지|똑같이|아까|방금|관련해서)|(?:차이|장단점|방법|이유)도 /u,
];
const needsHost = [
  /\b(?:files?|folders?|directory|branch|workspace|codebase|code|function|repo|repository|project|attached|attachment|screenshot|document|link|url|logs?|tool|git|npm|pnpm|cli|command|terminal|shell|task|plugin|agent|mcp|prompt)\b/i,
  /\b(?:now|today|recent|latest|newest|current|updated|prices?|cost|weather|news|version|web|online|sources?|cite|search|research|verify|find|look up|check|read|open|run|execute|build|fix|debug)\b/i,
  /\b(?:implement|edit|rewrite|change|update|add|remove|delete|save|create|write|generate|send|deploy|install|quote|exact|exactly|verbatim|translate|ignore|then|copy|repeat|transcribe|print|format|proofread|review|show|give)\b/i,
  /\b(?:readme|status|test|diff|commit|path|browser|yesterday|tomorrow|president|ceo|elections?)\b|(?:^| )-/i,
  /파일|폴더|디렉터리|경로|레포|저장소|프로젝트|작업|코드|함수|소스|명령|도구|플러그인|첨부|이미지|사진|화면|문서|링크|로그|검색|조사|찾아|확인|읽어/u,
  /현재|지금|최근|최신|오늘|올해|실시간|날씨|뉴스|가격|시세|버전|출처|인용|원문|그대로|번역|어제|내일|대통령|선거|시간표|웹에서|경기|순위/u,
  /수정|작성|구현|추가|삭제|편집|저장|실행|배포|설치|만들|생성|바꿔|고쳐|보내|재현|무시|그리고|한 뒤|하고 나서|테스트|코딩|리뷰|복사|생략|교정|직역|의역|출력|정확히|원래대로|설명하고|해서 보여|비교하고/u,
];

// Avoid isolated advice when the host may need to verify facts or use tools.
const needsVerification = [
  /\b(?:health\w*|medic\w*|disease\w*|doctor|treat\w*|pregnan\w*|dose\w*|dosage\w*|symptom\w*|pain|drug\w*|diabetes|cancer|emergency|suicide|therap\w*)\b/i,
  /\b(?:financ\w*|invest\w*|stocks?|loans?|funds?|mortgages?|money|banks?|banking|tax\w*|interest rates?|crypto\w*|bitcoin|legal|law\w*|contracts?|insurance|advice|recommend\w*)\b/i,
  /\b(?:secur\w*|safe\w*|attack\w*|exploit\w*|malware|vulnerab\w*|hack\w*|cve|password\w*|encryption|phishing|authenticat\w*)\b/i,
  /건강|질병|질환|증상|치료|의료|의학|복용|진단|의사|약물|약품|약을|병원|처방|부작용|통증|암세포|자살|응급|임신|가슴|두통|당뇨|혈압|감염|수술/u,
  /금융|투자|주식|주가|증권|대출|금리|이자율|환율|코인|자산|세금|세율|세무|보험|법률|법적|법원|계약|추천|조언|보안|안전|취약|해킹|공격|인증|악성|암호|개인정보|위험|피싱/u,
];

const arithmetic = /^(?:(?:what is|calculate|evaluate) )?[-+(]*\d[\d +*/×÷().%-]*[+*/×÷%-] *[-+(]*\d[\d +*/×÷().%-]*(?: *=|(?:은|는)? *(?:얼마야|얼마인가요|계산해 *(?:줘|주세요)))?$/iu;
const questions = [
  /^(?:what (?:is|are|causes)|why (?:is|are|do|does)|how (?:do|does|many|much)|explain|describe|define|compare) .+/i,
  /.+(?:설명해|비교해|알려|정의해) *(?:줘|주세요|줄래|주실 수 있나요)$/u,
  /.+(?:뭐야|뭔가요|무엇인가요|어떻게 되나요|어떻게 달라|어떤 차이가 있나요|몇 도야|차이는)$/u,
];

export function standalone(text: string): "chat" | "code" | undefined {
  if (typeof text !== "string" || !text.trim() || text.length > 32768 || isSensitive(text)) return;
  const input = text.replace(/\r\n/g, "\n").trim();
  const block = fence.exec(input);
  const question = singleQuestion(block ? input.replace(fence, "\n") : input);
  if (!question || question.length > 240) return;
  if (needsVerification.some(test => test.test(input))) return;
  if (block) return selfContainedCode(question, block[1]) ? "code" : undefined;
  if (/^\d{4}-\d{1,2}-\d{1,2}$/u.test(question)) return;
  if (arithmetic.test(question)) return "chat";
  if (!/^[\p{L}\d][\p{L}\d +#-]*$/u.test(question)) return;
  // "Binary search" names an algorithm, not a request to look something up.
  const hostCheck = question.replace(/\b(binary|linear) search\b/gi, "$1search");
  if (needsContext.some(test => test.test(question)) || needsHost.some(test => test.test(hostCheck))) return;
  if (questions.some(test => test.test(question))) return "chat";
}
