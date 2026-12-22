// An opt-in project still receives normal coding prompts. Match full, imperative
// requests only. The router subsequently checks the target and current values.
const prefix = /^NIX-IR +/iu;
const summary = /^(?:(?:현재 +)?(?:상태|명세)(?:를)? +(?:보여|요약해) *(?:줘|주세요)|요약(?:해 *(?:줘|주세요))?|상태|summary|status)$/iu;
const changeVerb = / *(?:바꿔|변경 *해|수정 *해|설정 *해) *(?:줘|주세요)$/u;
const limitSubject = /^(?:([a-z_][\w-]{0,127}|할일|모든|전체) +)?조회(?: *결과)? *(?:개수|한도|제한|건수)(?:을|를)? *(.*)$/iu;
const groupSubject = /^(모든|전체) +조회 *API(?:의)? *(?:개수|한도|제한|건수)(?:을|를)? *(.*)$/iu;
const limitValue = /^(?:\d+ *(?:개|건)?에서 *)?\d+ *(?:개|건)?(?:으로|로)$/u;
const adaptive = /^작은 +화면에 +(?:어울리게|맞게) +(?:조절해|바꿔) *(?:줘|주세요)$/u;
const halfLimit = /^절반으로 +(?:줄여|바꿔|변경해) *(?:줘|주세요)$/u;
const completionFilter = /^(?:(?:[a-z_][\w-]{0,127}|할일) +)?조회 *(?:조건|필터)(?:을|를)? *(?:완료된|미완료|완료되지 않은) +(?:항목|할 일)만 +보이게$/iu;
const rowConstraint = /\. +각 +조회는 +(?:한|두|세|네|[1-9]\d?) +줄에 +한 +건씩 +빈 +칸 +없이 +채워 *(?:줘|주세요)$/u;
const sort = /^(?:(?:[a-z_][\w-]{0,127}|할일) +)?(?:(?:조회|목록) *)?정렬(?: *방향)?(?:을|를)? *(?:(?:최신|오래된|오름차|내림차) *순에서 *)?(?:최신|오래된|오름차|내림차) *순(?:으로|로)$/iu;
const directSort = /^(?:최신|오래된|오름차|내림차) *순(?:으로|로) *정렬해 *(?:줘|주세요)$/u;
const englishLimit = /^(?:change|set) +(?:the +)?(?:[a-z_][\w-]{0,127} +)?query +limit +(?:from +\d+ +)?to +\d+$/iu;

export function cleanText(text: string): string {
  return text.trim().replace(prefix, "");
}

function isDisplayEdit(command: string): boolean {
  // Match only complete quoted literals. The sentinel is forbidden in input.
  // Keep the original text, including quotes and inner whitespace, for route().
  const masked = command.replace(/"[^"\\]+"|'[^'\\]+'|“[^“”\\]+”|‘[^‘’\\]+’/gu, "\0");
  if (/^(?:set|change|rename) +(?:the +)?(?:[\w-]+ +)?(?:button +label|input +placeholder) +to +\0$/iu.test(masked)) {
    return true;
  }
  if (!changeVerb.test(masked)) return false;
  const descriptor = /^(?:(?:[\p{L}_][\p{L}\d_-]{0,127}|\0) +)?(?:버튼(?:의)? *(?:라벨|레이블|문구|텍스트|이름)?|(?:입력창|입력)(?:의)? *(?:안내 *문구|플레이스홀더|placeholder)|플레이스홀더)(?:을|를)? */iu;
  const body = masked.replace(changeVerb, "");
  if (!descriptor.test(body)) return false;
  const value = body.replace(descriptor, "");
  return /^(?:\0(?:에서|을|를) +)?\0(?:으로|로)$/u.test(value) || value === "더 친근하게";
}

export function intent(text: string): "summary" | "request" | undefined {
  if (typeof text !== "string" || text.length > 8192 || /[\0\r\n\u2028\u2029\x60]/u.test(text)) return;
  // Collapse runs only for matching, never in cleanText or in the saved label.
  const command = cleanText(text).replace(/ +/gu, " ").replace(/[.!。]$/u, "").trimEnd();
  if (prefix.test(text.trim()) && summary.test(command)) return "summary";
  const limit = groupSubject.exec(command) ?? limitSubject.exec(command);
  if (limit) {
    const [, selector, value] = limit;
    if (halfLimit.test(value) || (changeVerb.test(value) && limitValue.test(value.replace(changeVerb, "")))) {
      return "request";
    }
    // Only an all-queries sizing request may include a second row constraint.
    const all = selector === "모든" || selector === "전체";
    if (adaptive.test(all ? value.replace(rowConstraint, "") : value)) return "request";
    return;
  }
  if (directSort.test(command) || englishLimit.test(command) || isDisplayEdit(command)) return "request";
  if (changeVerb.test(command)) {
    const body = command.replace(changeVerb, "");
    if (sort.test(body) || completionFilter.test(body)) return "request";
  }
}
