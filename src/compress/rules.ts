import { assertSafe } from "../schema/safety.js";

export interface Phrase {
  source: string;
  short: string;
}

// Only complete, self-contained instructions are eligible for learning.
// Local text, paths, identifiers and code never become dictionary entries.
const catalog = new Map([
  ["답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.", "핵심 위주로 쉽고 간결하게 설명해 주세요."],
  ["답변은 한국어로 작성해 주세요.", "한국어로 답하세요."],
  ["초보자도 쉽게 이해할 수 있도록 설명해 주세요.", "초보자도 알기 쉽게 설명해 주세요."],
  ["변경 후에도 기존 테스트가 모두 통과하도록 해 주세요.", "변경 후에도 기존 테스트 모두 통과 필수."],
  ["수정한 코드와 그 변경 이유를 함께 설명해 주세요.", "코드 변경 내용과 이유를 설명해 주세요."],
  ["Please keep your answer concise and easy to understand, focusing on the main points.", "Answer briefly and clearly, focusing on key points."],
  ["Please provide your answer in Korean.", "Answer in Korean."],
  ["Please explain this in simple terms that a beginner can understand.", "Explain this simply for a beginner."],
  ["Make sure that all existing tests continue to pass after the changes.", "Keep all existing tests passing after changes."],
  ["Please explain the root cause of the problem in detail.", "Explain the root cause in detail."],
]);

const credential = /\b(?:api[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|password|passwd|passphrase|authorization|set-cookie|session[-_ ]?id|[\w-]{1,64}_(?:TOKEN|SECRET_ACCESS_KEY))\b|비밀 *번호|비밀 *키|인증 *토큰|주민등록 *번호|계좌 *번호/iu;
const token = /\b(?:glpat-|ya29\.|pk_live_|rk_live_|AIza|ASIA|Basic +)[\w.+/=-]{10,}|:\/\/[^\s/:@]+:[^\s/@]+@/iu;
const personalNumber = /(?:^|\D)(?:\d[ -]?){12,18}\d(?:$|\D)|\+\d{1,3}[- .]?\d{2,4}[- .]?\d{3,4}[- .]?\d{4}\b/u;

export function isSensitive(text: string): boolean {
  try {
    assertSafe(text);
  } catch {
    return true;
  }
  return credential.test(text) || token.test(text) || personalNumber.test(text);
}

// A literal or language task can depend on every word or space in the prompt.
const literalTasks = [
  /\b(?:exact(?:ly)?|verbatim|literal(?:ly)?|quote|translat\w*|transcrib\w*|poem|poetry|haiku|lyrics|rhyme|verse)\b/iu,
  /\b(?:whitespace|indentation|formatting|proofread|rewrite|repeat|copy|word count|character count|(?:output|return|print) only|markdown|json|csv|yaml|xml)\b/iu,
  /번역|직역|의역|시를 써|시를 지어|시 한 편|시 작성|운문|가사|원문|그대로|정확히|띄어쓰기|공백|줄바꿈|인용|받아쓰기|교정|글자 *수|단어 *수|반복|복사|만 *출력/u,
];
const simpleProse = /^[\p{L}\p{M}\d ,.!?%-]*$/u;
const restricted = /\d|\b(?:not|no|never|except|without|unless|only|before|after|again|twice|another|different|more|instead)\b|금지|말아|마세요|않|없이|제외|말고|다시|한 번 더|반드시|절대|오직|하지 마/iu;
const explanation = /^(?:(?:could|would|can) you )?(?:please )?(?:explain|summarize|describe|review|clarify|compare)\b|(?:설명|요약|검토|비교|정리)해 *(?:줘|주세요|주십시오)[.!?]?$/iu;

function answerLimit(line: string): string | undefined {
  const korean = /^(?:답변은 )?최대 ([1-9]\d{0,2})(문장으로|단어로|줄로) (?:답해|작성해) *(?:주세요|줘)[.!?]?$/u.exec(line);
  if (korean) return "최대 " + korean[1] + korean[2] + " 답변.";
  const english = /^(?:please )?limit your answer to at most ([1-9]\d{0,2} (?:words?|sentences?|lines?))[.!?]?$/iu.exec(line);
  if (english) return "At most " + english[1] + ".";
}

// Learn ordinary variations in tone and spacing without keeping the topic.
// The match must occupy a whole sentence, or a supported Korean request ending.
function stylePhrase(sentence: string): Phrase | undefined {
  const canonical = sentence.replace(/설명해(?:주세요|줘| 줘)(?=[.!?]?$)/u, "설명해 주세요").replace(/[.!?]?$/u, ".");
  const catalogEntry = catalog.get(canonical);
  if (catalogEntry) return { source: sentence, short: catalogEntry };
  const language = /^(?:답변은 )?(한국어|영어)로 (?:답해|답변해|작성해|설명해) *(?:줘|주세요)[.!?]?$/u.exec(sentence);
  if (language) return { source: sentence, short: language[1] + "로 답변." };
  const en = /^(?:please )?(?:provide your answer|respond|answer) in (plain )?(korean|english)[.!?]?$/iu.exec(sentence);
  if (en) return { source: sentence, short: "Answer in " + (en[1] ?? "") + en[2] + "." };
  const brevity = /^(?:please )?keep (?:your answer|it) (brief|short|concise)[.!?]?$/iu.exec(sentence);
  if (brevity) return { source: sentence, short: "Keep it " + brevity[1] + "." };
  const tone = /(?:^| )((핵심만 |초보자도 )?(짧게|간략하게|간단히|자세히|자세하게|상세히|쉽게|이해하기 쉽게|쉽게 이해할 수 있도록|알기 쉽게) (설명해|답해) *(?:줘|주세요)[.!?]?)$/u.exec(sentence);
  if (tone) {
    const qualifier = tone[3].replace(/^(?:이해하기 쉽게|쉽게 이해할 수 있도록|알기 쉽게)$/u, "쉽게")
      .replace(/^간략하게$/u, "간략히").replace(/^자세하게$/u, "자세히");
    return { source: tone[1], short: (tone[2] ?? "") + qualifier + (tone[4] === "설명해" ? " 설명." : " 답변.") };
  }
}

function normalize(sentence: string): string {
  return sentence.replace(/^(Could|Would|Can) you please /iu, "$1 you ")
    .replace(/^혹시 (?=.+(?:설명해|비교해) *(?:주세요|줘)[.!?]?$)/u, "")
    .replace(/^Please make sure that /u, "Make sure that ");
}

interface Analysis {
  base: string;
  phrases: Phrase[];
}

export function analyze(text: string): Analysis {
  const unchanged = { base: text, phrases: [] };
  if (isSensitive(text)) return unchanged;

  const output: string[] = [];
  const candidates = new Map<string, string>();
  let fence = "";
  let previous = "";
  let previousParagraph = "";
  let blanks = "";
  for (const raw of text.split(/(?<=\n)/u)) {
    const line = raw.replace(/\r?\n$/u, "");
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(line);
    if (fence || marker) {
      output.push(blanks, raw);
      blanks = "";
      previous = "";
      previousParagraph = "";
      if (!fence && marker) fence = marker[1];
      else if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (!line) {
      blanks += raw;
      continue;
    }
    // Outside a closed code fence, ambiguous Markdown, quotations, paths, data
    // and code syntax cause the whole request to pass through byte-for-byte.
    if (!simpleProse.test(line) || /^(?: |- |---|\d+\. )|  $|\p{L}\.\p{L}/u.test(line)
        || literalTasks.some(pattern => pattern.test(line))) {
      return unchanged;
    }
    // Parameterized limits must occupy their own line. Keep the original
    // number and unit verbatim, and never turn an upper bound into equality.
    const limit = answerLimit(line);
    if (limit) {
      candidates.set(line, limit);
      // Bound the number of whole-request collision checks on generated text.
      if (candidates.size > 32) return unchanged;
    }
    const sentences = line.replace(/ {2,}/gu, " ").split(/(?<=[.!?]) +/u).map(normalize);
    const styles = sentences.map(stylePhrase);
    const eligible = sentences.every((sentence, i) =>
      styles[i]?.source === sentence || (explanation.test(sentence) && !restricted.test(sentence)));
    if (!eligible) {
      output.push(blanks, raw);
      previous = "";
      previousParagraph = "";
      blanks = "";
      continue;
    }

    const paragraph = sentences.join(" ");
    if (paragraph.length >= 24 && paragraph === previousParagraph) {
      blanks = "";
      continue;
    }
    previousParagraph = paragraph;
    const kept: string[] = [];
    for (const [index, source] of sentences.entries()) {
      const phrase = styles[index];
      // Global style requirements can surround a code block. Ordinary
      // questions are deduplicated only when immediately adjacent.
      if (phrase?.source === source && candidates.has(source)) continue;
      if (source.length >= 24 && source === previous) continue;
      if (phrase && phrase.source !== phrase.short) candidates.set(phrase.source, phrase.short);
      if (candidates.size > 32) return unchanged;
      kept.push(source);
      previous = source;
    }
    if (kept.length) output.push(blanks, kept.join(" "), raw.slice(line.length));
    blanks = "";
  }
  if (fence) return unchanged;
  const base = output.join("") + blanks;
  const phrases: Phrase[] = [];
  for (const [source, short] of candidates) {
    // Do not offer a global substitution if the same literal also occurs in
    // protected content or if the reverse mapping would be ambiguous.
    if (base.indexOf(source) === base.lastIndexOf(source) && !base.includes(short)) {
      phrases.push({ source, short });
    }
  }
  return { base, phrases };
}

export function replaceLearned(text: string, phrases: readonly Phrase[]): string {
  if (!phrases.length) return text;
  const checked = analyze(text);
  if (checked.base !== text) return text;
  let result = text;
  for (const { source, short } of checked.phrases) {
    if (phrases.some(item => item.source === source && item.short === short)) {
      result = result.replace(source, short);
    }
  }
  return result;
}
