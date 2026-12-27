import { safePath, safeReadPath } from "./focus.js";

// The trusted part of a batch is a fixed ordering, never a command from a
// repo, prompt or tool response. Execution stays in the current host. A
// conditional continuation is possible with functions.exec, not with
// parallel tool calls. A host without that capability must use separate calls.
const disallow = /[;&|<>$\\\x60]|\s--?|금지|말고|제외|없이|취소|하지|마세요|읽기\s*전용|계획만|먼저|따로|하나씩|단계별|병렬|순서대로|승인\s*(?:후|전)|확인\s*받|\b(?:skip|avoid|except|not|never|don't|without|no|plan|only|separately|first|before|parallel|approval|permission|dry.run)\b/iu;

// Qualify with two explicit predicates before spending the space on a
// complete conditional body. Do not assume a state based on a noun alone.
export const guardedEdit = (text: string) =>
  /때만|경우에만|조건부|\bonly if\b/iu.test(text) &&
  /(?:된|상태|상황).{1,48}(?:있을|있는|존재)|\b(?:status|state)\b.{1,48}\b(?:present|exists?)\b/iu.test(text);

export function editBatch(text: string, context: "source" | "search" | "none" = "none") {
  const search = context === "search";
  if (text.length > 1600) return;
  const plain = text.replace(/\x60[A-Za-z_$][\w$]*(?:\(\))?\x60/gu, " ");
  if (disallow.test(plain) ||
      !/수정|고쳐|고치|변경|추가|개선|구현|바꿔|\b(?:fix|edit|update|change|modify|implement|adjust|replace)\b/iu.test(text) ||
      !/실행|돌려|\brun\s+pnpm\b/iu.test(text)) return;
  // Require a literal requested check. Never infer permission from the
  // project having a test script or from an unqualified file reference.
  const checks = [...text.matchAll(/(?:^|\s)pnpm (?:exec vitest run ((?:\.\/)?[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)|test|typecheck)(?=\s|$)/gu)];
  if (!checks.length || checks.length > 3 || checks.length !== text.match(/\bpnpm\b/gu)?.length) return;
  for (const [,file] of checks) {
    const path = file?.replace(/^\.\//u, "");
    if (path && (!safePath(path) || !safeReadPath(path))) return;
  }
  // Keep the command intact. Explicit sequencing matters for hosts where
  // a successful patch and its checks can share one tool response.
  // A completed wrapper with no visible result can trigger an extra turn.
  // Ask for evidence in the same call, never generate or run shell text here.
  const read = search ? /\b[a-zA-Z]+_[a-zA-Z][\w]*\b/u.test(text)
    ? "Search source once for exact error tag, two context lines. "
    : "Find the definition once, two context lines. " : "";
  const conditional = /때만|경우에만|조건부|\bonly if\b/iu.test(text);
  const guards = guardedEdit(text) ? "Guard status AND presence. " : "Preserve requested conditions. ";
  // Only summarize a clean result when explicitly asked. Keep the command
  // and the host's evidence intact, including warnings and failure details.
  const brief = /간단히|간략히|짧게|요약|\b(?:briefly|succinctly|summari[sz]e)\b/iu.test(text) &&
    !/원문|로그|상세|자세|전부|전체|그대로|\b(?:raw|full|logs?|verbatim|details?|verbose)\b/iu.test(text);
  const report = brief ? "No pipes. JS prints ONLY counts or issues." : "Print pass counts or failures.";
  // Spend the same space on reuse when the host has actually supplied code.
  // A possible path, a search hint and a generic task are not source code.
  const reuse = context === "source";
  return (conditional && !search ? guards : read) + (reuse ? "Skip redundant reads. " : "") +
    "One functions.exec if ready: Await native patch. On success await checks verbatim" +
    (reuse ? ". " : " in SAME call. ") + report + " Stop on failure.";
}

// A named test runner is not authorization to run it. Offer static scheduling
// advice only for an explicit edit + check, with no command interpolation.
// Agent permissions, user sequencing and test evidence stay with the host.
export function nodeTestPlan(text: string) {
  if (text.length > 1600 || !/(?:구현|수정|고쳐|추가|개선|완성|마무리|변경|바꿔|\b(?:implement|edit|fix|add|update|change|finish|refactor)\b)/iu.test(text)) return;
  const command = /(?:^|\s)node --test(?=\s|[로를와도]|[.,!](?:\s|$)|$)/gu;
  const tokens = [...text.matchAll(command)];
  // A business constraint being tested is not a ban on running the test.
  // Leave any other negative or sequencing instruction intact.
  const instructions = text.replace(command, " ").replace(
    /(?:중복|겹치는)\s+(?:예약|주문|가입|등록|결제|저장)\s+금지를\s+(?=검증|테스트)/gu, " ");
  if (tokens.length !== 1 || /[;&|<>$\\\x60]|\s--?|\?\s*$|[？]|\b(?:avoid|skip|except|without|never|don't|not|only|before|separately|approval|read.only|plan)\b|읽기\s*전용|계획만|승인|금지|말고|따로|하나씩|순서대로|먼저|병렬|위임|에이전트|하지\s*마|마세요|실행\s*전/iu.test(instructions)) return;
  if (!/(?:^|\s)node --test(?:[로를와도]?\s*(?:실행|돌려|확인|검증|테스트)|와\s*[^.\n]{1,32}(?:확인|검증))|\brun node --test(?=\s*(?:[.,!]|$))/iu.test(text) ||
      /node --test[^.\n]{0,60}(?:않|제외|없이|나중|취소|중지|대신|보류|필요 없|생략)/iu.test(text)) return;
  return "Batch missing reads. One functions.exec: minimal native diff then checks on success.";
}

// A UI implementation request alone is not a request for browser validation.
const uiWork = /(?:브라우저|모바일|화면|키보드|반응형|두 탭|\b(?:browser|viewport|mobile|keyboard|responsive)\b)/iu;
export function uiCheck(text: string) {
  return uiWork.test(text)
    && /점검|시각적|화면.{0,15}확인|\b(?:preview|verify|inspect|visually)\b/iu.test(text);
}

export type BrowserHint = "no-local" | "playwright" | "puppeteer" | "unknown";

// Keep the prefix stable. Never interpolate a path, transcript or tool output.
// Spend the optional hint on one source of repeated work, not every match.
export function nodeAdvice(text: string, plan: string, followup: boolean, browser?: BrowserHint) {
  const edit = followup
    ? "Reuse visible edits. Batch minimal patch then checks on success."
    : plan;
  const terse = /간단히|간략히|짧게|요약|\b(?:briefly|brief|concise|summarize)\b/iu.test(text)
    && !/원문|로그|그대로|상세|자세|전문|전부|붙여|설명|전체\s*출력|출력\s*전체|\b(?:logs?|details?|verbose|explain|verbatim|full)\b/iu.test(text);
  const report = terse ? " Report counts and issues." : "";
  if (!uiCheck(text)) {
    const reuse = !followup && /화면|반응형|레이아웃|\b(?:responsive|layout|UI|CSS|HTML)\b/iu.test(text) ? " Share markup and styles." :
      /테스트.{0,20}(?:추가|만들)|\b(?:add|write) tests?\b/iu.test(text)
        ? " Parameterize similar tests." : "";
    return edit + reuse + report;
  }
  const local = browser === "no-local" ? " No node_modules here." :
    browser === "playwright" ? " Local Playwright directory." :
    browser === "puppeteer" ? " Local Puppeteer directory." : "";
  return edit + local + " Probe once for availability only. Report unverified UI." + report;
}
