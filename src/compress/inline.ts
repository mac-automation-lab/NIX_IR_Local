import { analyze, isSensitive, type Phrase } from "./rules.js";

interface Analysis {
  base: string;
  phrases: Phrase[];
}

// Unlike the standalone route, a reference such as "앞서 지정한 파일" is
// meaningful here. Shorten only well-defined prose, never resolve that reference.
const exactTask = [
  /(?:이|아래|다음|위|앞|뒤) ?(?:문장|메시지|텍스트|글|내용)(?:을|를|으로|로|의|이|가|은|는)(?: |$)|토큰 ?(?:수|개수)(?=를|가|는| 계산| 세| 측정| 알려)|몇 토큰(?:이야|인가|인지)|(?:전달|발송|보내|저장)할 (?:내용|문장|메시지)/u,
  /맞춤법|원래 문장|어투|말투|높임말|반말|존댓말|다듬|문구|문장 자체|재현|발음|문법|바꿔 써|문장 부호|대사|표현을 써|따라 ?(?:해|써)|적어 ?(?:줘|주세요)|문장 수/u,
  /\b(?:exact(?:ly)?|verbatim|literal(?:ly)?|quot\w*|translat\w*|transcrib\w*|rewrite|copy|repeat|reproduce|proofread|poem|poetry|lyrics|rhyme|haiku|whitespace|indentation|formatting|word count|character count|line numbers?|line count|(?:output|return|print) only)\b/iu,
  /원문|그대로(?! 유지)|번역|직역|의역|인용|교정|받아쓰기|정확히|정확하게|복사|생략|반복(?! ?표현(?:은|이|을|의|에|도|만| ))|시를 써|운문|가사|띄어쓰기|공백|줄바꿈|줄 번호|줄 수(?! 있)|글자 수|단어 수|만 출력/u,
];
const prose = /^[\p{L}\p{M}\d][\p{L}\p{M}\d .,!?_/-]*$/u;
const command = /^(?:cat|echo|printf|sh|bash|zsh|git|sed|awk|ls|rm|cp|mv|grep|rg|sudo|curl|node|python\d*|npm|pnpm|yarn|npx|brew|cd|export|import|const|let|var|def|function|return) /iu;
const koRequest = /(?:줘|주세요|줄래|주실 수 있나요|해봐|하자|하세요|주십시오|부탁해|부탁드립니다)[.!?]?$/u;
const enRequest = /^(?:(?:could|would|can) you (?:please )?|please )?(?:update|modify|change|fix|edit|implement|refactor|review|check|debug|explain|describe|compare|summarize|add|remove|run|test|keep|ensure|make sure|provide|limit|respond|answer|analyze|inspect|apply)\b/iu;

function shorten(sentence: string): string {
  if (koRequest.test(sentence)) {
    return sentence
      .replace(/^혹시 (?=가능하시다면 |가능하다면 |가능하면 )/u, "")
      .replace(/^(그럼 |그러면 )?(?:아까|앞서|이전에) (?:이야기했던|얘기했던|논의했던|논의한) (개선|변경) ?사항(?:들)?을 ((?:전부 |모두 )?)반영해서 /u,
        "$1앞서 논의한 $2사항 $3반영해 ")
      .replace(/(^| )기존에 (?:구현해 ?놓은|구현해 ?둔|구현되어 있는) (?=[가-힣A-Za-z ]{1,40}(?:은|는|을|를) 그대로 유지)/gu, "$1기존 ")
      .replace(/^(?:그리고 )?(수정|변경|작업)(?:이)? 완료되면 테스트까지 진행해서 문제가 없는지 확인하고 /u,
        "$1 완료 후 테스트로 이상 여부 확인하고 ");
  }
  if (enRequest.test(sentence)) {
    return sentence
      .replace(/^(Could|Would|Can) you please /iu, "$1 you ")
      .replace(/^Please make sure that /u, "Make sure that ")
      .replace(/ according to the changes we discussed earlier(?=[.?!]?$)/u, " per our previously discussed changes");
  }
  return sentence;
}

// Only known response styles can cross the learning boundary. Restrict the
// lookup to one instruction, so code, filenames and subjects cannot become keys.
function style(sentence: string): Phrase | undefined {
  if (sentence.length < 5 || sentence.length > 256 || /[._/-]\p{L}/u.test(sentence)) return;
  if (sentence === "작업이 완료되면 변경된 파일 목록과 변경 이유를 함께 알려주세요.") {
    return { source: sentence, short: "작업 완료 후 변경 파일 목록과 이유를 알려주세요." };
  }
  if (sentence === "When you are finished, please list the changed files and explain why each one changed.") {
    return { source: sentence, short: "When done, list changed files and explain each change." };
  }
  const result = analyze(sentence);
  if (result.base !== sentence || result.phrases.length !== 1) return;
  return result.phrases[0];
}

// Explicit log fences only. Retain the first line and the *total* run length.
// Commands, stack frames, non-adjacent matches and code fences are opaque.
function compactLog(lines: string[]): string {
  const chunks: string[] = [];
  for (let i = 0; i < lines.length;) {
    const raw = lines[i];
    let end = i + 1;
    while (end < lines.length && raw === lines[end]) end++;
    const count = end - i;
    if (count >= 3 && raw.length >= 24 && /^(?:ERROR|WARN|WARNING|INFO|DEBUG)[: ]+[\p{L}\d][\p{L}\d .,!?_/-]*\r?\n$/u.test(raw)) {
      chunks.push(raw, "[previous log line ×" + count + " total]", raw.endsWith("\r\n") ? "\r\n" : "\n");
    } else {
      chunks.push(raw.repeat(count));
    }
    i = end;
  }
  return chunks.join("");
}

/** Same-thread preprocessing only. The caller must also check token savings. */
export function analyzeInline(text: string, chat?: (sentence: string) => string): Analysis {
  const unchanged = { base: text, phrases: [] };
  if (!text || text.length > 32768 || /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u.test(text)
    || isSensitive(text)) return unchanged;
  const out: string[] = [];
  const candidates = new Map<string, string>();
  let fence = "";
  let log = false;
  let logRequest = false;
  let preserveLogs = false;
  const logs = new Map<number, string[]>();
  let hasTask = false;
  let previousStyle = "";
  const content: string[] = [];
  for (const raw of text.split(/(?<=\n)/u)) {
    const line = raw.replace(/\r?\n$/u, "");
    const marker = /^ {0,3}(\x60{3,}|~{3,}) *([a-zA-Z0-9_+-]*) *$/u.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2]) {
        if (log) logs.set(out.length, content.slice());
        out.push(content.join(""), raw);
        content.length = 0;
        fence = "";
      } else content.push(raw);
      continue;
    }
    if (marker) {
      fence = marker[1];
      log = /^(?:log|logs)$/iu.test(marker[2]);
      previousStyle = "";
      out.push(raw);
      continue;
    }
    if (!line) {
      out.push(raw);
      continue;
    }
    // A whole message falls back if prose may actually be a literal, command,
    // here-document, multiline string, list or other structured content.
    if (!prose.test(line) || /  /u.test(line) || (!chat && line.endsWith(" ")) || command.test(line)
      || exactTask.some(pattern => pattern.test(line))) return unchanged;
    if (/\blogs?\b|로그/iu.test(line) && /\b(?:analyze|diagnose|debug|explain|inspect|review)\b|분석|파악|원인|설명/iu.test(line)) logRequest = true;
    if (/\b(?:save|write|keep|paste|include|append|insert|preserve|fixture|sample|count)\b|저장|파일에|붙여|예제|보존|유지|추가|삽입|개수|횟수/u.test(line)) preserveLogs = true;
    const parts: string[] = [];
    const body = line.trimEnd();
    for (const sentence of body.split(/(?<=[.?!]) /u)) {
      if (koRequest.test(sentence) || enRequest.test(sentence)) hasTask = true;
      const normalized = shorten(sentence);
      const phrase = style(normalized);
      const wholeStyle = phrase?.source === normalized ? normalized : "";
      if (wholeStyle && previousStyle === wholeStyle) continue;
      previousStyle = wholeStyle;
      if (phrase) candidates.set(phrase.source, phrase.short);
      if (candidates.size > 32) return unchanged;
      const candidate = chat && !wholeStyle ? chat(normalized) : normalized;
      if (candidate !== normalized) hasTask = true;
      parts.push(candidate);
    }
    if (parts.length) out.push(parts.join(" "), raw.slice(body.length));
  }
  if (fence || !hasTask) return unchanged;
  if (logRequest && !preserveLogs) {
    for (const [index, lines] of logs) out[index] = compactLog(lines);
  }
  const base = out.join("");
  const phrases: Phrase[] = [];
  for (const [source, short] of candidates) {
    // A second copy may be in a string inside code. Never replace it.
    if (base.indexOf(source) >= 0 && base.indexOf(source) === base.lastIndexOf(source) && !base.includes(short)) {
      phrases.push({ source, short });
    }
  }
  return { base, phrases };
}

/** Accept only mappings generated again from the visible, unmodified base. */
export function replaceInline(base: string, phrases: readonly Phrase[]): string {
  if (!phrases.length) return base;
  const checked = analyzeInline(base);
  if (checked.base !== base) return base;
  let result = base;
  for (const { source, short } of checked.phrases) {
    if (phrases.some(p => p.source === source && p.short === short)) {
      result = result.replace(source, short);
    }
  }
  return result;
}
