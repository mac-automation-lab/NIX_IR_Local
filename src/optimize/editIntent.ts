// Analyze only actionable prose outside the path. "update.sql" itself is
// not an instruction to update. No inferred path, SQL, or shell is emitted.
const change = /수정해|수정하|수정\s*후|고쳐|변경해|바꿔|추가해|제거해|삭제해|구현해|리팩터링해|\b(?:edit|fix|modify|change|update|remove|replace|rename|refactor|add)\b/iu;
const refuse = /질문|예시|예제|설명|방법|계획|예를|이런\s*식|검토만|읽기\s*전용|하지|금지|말고|마세요|제외|없이|취소|따로|하나씩|단계별|먼저|순서대로|승인|위임|병렬|에이전트|\b(?:before|first|separately|plan|only|skip|without|parallel|approval|instead|not|never|don't|how|example|explain|review|agents?)\b|[?？;&|<>$\\]|\s--?/iu;
const field = /(?:^|[\s(`])([A-Za-z_][A-Za-z_0-9]{1,79})`?\s*(?:필드|컬럼|속성|변수|상수|옵션|키값|파라미터|매개변수)|\b(?:field|column|property|variable|constant|parameter|option)\s+`?([A-Za-z_][A-Za-z_0-9]{1,79})\b/giu;
const self = /(?:DB|데이터베이스)\s*(?:에\s*)?(?:적용|반영|실행)(?:은|는|을)?\s*(?:내가|제가)|\bI(?:'ll| will) (?:apply|run)\b/iu;
const deploy = /(?:DB|데이터베이스|마이그레이션|배포|실행해|적용해|반영해)|\b(?:deploy|execute|run|apply|database|migrate)\b/iu;

export function editIntent(prose: string, path: string) {
  if (prose.length > 1200 || !change.test(prose) || refuse.test(prose) ||
      /보여|출력|상세|전체|그대로|빠짐없이|생략|\b(?:show|full|print|verbatim|details?|verbose)\b/iu.test(prose) ||
      /(?:수정|변경|추가|실행|제거|삭제)(?:해|하)\s*(?:달라|달라면|라는|라고|려면|려는|야\s*하나)|\b(?:suppose|hypothetical|whether)\b/iu.test(prose)) return;
  const names = new Set(Array.from(prose.matchAll(field), m => m[1] ?? m[2]));
  if (names.size > 4) return;
  if (/\.sql$/iu.test(path)) {
    // Keep explicit database operations and ambiguous requests out of the
    // batch path. Even the positive case authorizes file edits only.
    if (deploy.test(prose.replace(self, " "))) return;
    if (/\bjsonb?\b/iu.test(prose)) names.add("JSON");
    if (!names.size) return;
    const counts = [...prose.matchAll(/테이블\s*([1-9]\d?)\s*개|\b([1-9]\d?)\s+tables\b/giu)];
    // A "from 2 tables to 3" request must not turn the first number
    // into an assertion about the result. Keep the original constraints.
    const tables = counts.length === 1 && !/\d+\s*개?\s*(?:에서|→|->)|\bfrom\s+\d+/iu.test(prose)
      ? Number(counts[0][1] ?? counts[0][2]) : undefined;
    return { kind: "sql" as const, terms: [...names], tables, userApplies: self.test(prose) };
  }
  if (names.size && /\.(?:[cm]?[jt]sx?|py|go|rs|swift|java|kt|rb|php)$/iu.test(path))
    return { kind: "field" as const, terms: [...names] };
}

export type EditFocus = NonNullable<ReturnType<typeof editIntent>>;

// Preserve the original user message and host permissions. Batch only
// dependent operations on hosts that can await a successful native patch.
export function focusedPlan(focus: EditFocus) {
  // Only static checks. No path or executable code from the user's text.
  // Preserve the host's tool boundaries, including failure of the patch.
  if (focus.kind === "field")
    return "If sufficient, batch native patch then check references on success. Counts/errors only.";
  const checks = "grep -inE 'CREATE TABLE|REFERENCES|JSON' on file." +
    (focus.tables ? " Verify " + focus.tables + " tables." : "") + " No DB execution.";
  return "If sufficient, one functions.exec: await tools.apply_patch, on success await tools.exec_command for git diff --check and " + checks;
}
