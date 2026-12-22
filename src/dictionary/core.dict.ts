export const KEY_MAP = {
  type: "t", id: "id", children: "c", value: "v", label: "l", placeholder: "p",
  action: "a", direction: "d", operation: "op", table: "tbl", where: "w",
  order: "ord", limit: "lim", offset: "off", auth: "auth", call: "call",
} as const;

export const REVERSE_KEY_MAP = Object.fromEntries(
  Object.entries(KEY_MAP).map(([key, value]) => [value, key])
);
if (Object.keys(REVERSE_KEY_MAP).length !== Object.keys(KEY_MAP).length) {
  throw new Error("Duplicate IR key");
}

export const DIR_MAP = { row: "r", col: "c" } as const;
export const TERM_MAP = {
  화면: "ui", 프론트엔드: "ui", 백엔드: "be", 데이터베이스: "db",
  박스: "box", 컨테이너: "box", 텍스트: "txt", 입력창: "inp", 인풋: "inp",
  텍스트필드: "inp", 버튼: "btn", 목록: "lst", 리스트: "lst", 체크박스: "chk",
  조회: "get", 불러오기: "get", 추가: "add", 등록: "add", 수정: "mod", 변경: "mod",
  삭제: "del", 인증: "auth", 권한: "perm", 정렬: "ord", 제한: "lim", 개수: "lim",
} as const;

// Recommended identifier forms in abbrcode/abbreviations-in-code (MIT).
// See pnpm abbreviations for measurements against serialized term slots.
export const ABBR_MAP = {
  abbreviation: "abbr", asynchronous: "async", auxiliary: "aux",
  concatenation: "concat", declaration: "decl", deletion: "del",
  hexadecimal: "hex", initialization: "init", insertion: "ins",
  miscellaneous: "misc", preference: "pref", specification: "spec",
  statistic: "stat", synchronization: "sync",
} as const;

export function normalizeTerm(term: string): string {
  if (Object.hasOwn(TERM_MAP, term)) return TERM_MAP[term as keyof typeof TERM_MAP];
  if (Object.hasOwn(ABBR_MAP, term)) return ABBR_MAP[term as keyof typeof ABBR_MAP];
  return term;
}
