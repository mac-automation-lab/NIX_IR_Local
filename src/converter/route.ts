import { TERM_MAP } from "../dictionary/core.dict.js";
import type { Scope } from "./patch.js";
import { assertSafe, DEFAULT_POLICY, IRFailure, type Backend, type IR, type Policy, type UI } from "./validate.js";

export type Decision =
  | { kind: "local"; changes: { target: string; set: Record<string, unknown> }[] }
  | { kind: "ask"; question: string }
  | { kind: "model"; scope: Scope };

function ask(question: string): Decision {
  return { kind: "ask", question };
}

function change(target: string, field: string, value: unknown): Decision {
  return { kind: "local", changes: [{ target, set: { [field]: value } }] };
}

function interpret(target: string, field: string): Decision {
  return { kind: "model", scope: { [target]: [field] } };
}

function selectQuery(queries: Backend[], name?: string): Backend | undefined {
  if (!name) return queries.length === 1 ? queries[0] : undefined;
  const exact = queries.find(api => api.id === name);
  if (exact) return exact;
  const table = name === "할일" ? "todos" : name.toLowerCase();
  const matches = queries.filter(api => [table, table + "s"].includes(api.tbl.toLowerCase()));
  return matches.length === 1 ? matches[0] : undefined;
}

const sortDirection = {
  최신순: "desc", 오래된순: "asc", 내림차순: "desc", 오름차순: "asc",
  newest: "desc", oldest: "asc", desc: "desc", asc: "asc",
} as const;

function order(id: string, current: Backend["ord"], value: string, dateField?: string): Decision {
  const words = value.replace(/\s+/gu, "").toLowerCase().replace(/(?:으로|로)?(?:정렬(?:해줘)?)?$/u, "");
  const parts = words.split(/에서|to/u);
  const date = /최신순|오래된순|newest|oldest/u.test(words);
  const keys = Object.keys(current ?? {});
  const field = date ? dateField : keys[0];
  if (!field || keys.length > 1) return ask("어느 필드를 기준으로 정렬할까요?");
  if (parts.length > 2 || parts.some(word => !Object.hasOwn(sortDirection, word))) {
    return interpret(id, "ord");
  }
  const directions = parts.map(word => sortDirection[word as keyof typeof sortDirection]);
  if (parts.length === 2 && current?.[field] !== directions[0]) {
    return ask("현재 정렬과 입력한 기존 정렬이 다릅니다. 정렬 기준을 확인해 주세요.");
  }
  return change(id, "ord", { [field]: directions.at(-1) });
}

function changeLimits(queries: Backend[], value: string): Decision {
  const ids = queries.map(query => query.id);
  if (!ids.length || !ids.every((id): id is string => Boolean(id))) {
    return ask("조회 API마다 고유한 ID를 지정해 주세요.");
  }

  // A stale precondition also blocks a model-assisted change, e.g. "30개에서 절반으로".
  const old = /^(?:from\s+)?(\d+)(?:\s*(?:개|건))?\s*(?:에서|to|→|->)\s*/iu.exec(value);
  if (old && queries.some(query => Number(old[1]) !== query.lim)) {
    return ask("현재 조회 개수와 입력한 기존 값이 다릅니다. 조회 개수를 다시 확인해 주세요.");
  }
  const next = old ? value.slice(old[0].length) : value;
  if (!next) return ask("조회 개수를 어떻게 바꿀까요?");
  const limit = /^(-?\d+)\s*(?:개|건)?(?:으로|로)?$/u.exec(next);
  if (!limit) return { kind: "model", scope: Object.fromEntries(ids.map(id => [id, ["lim"]])) };
  return { kind: "local", changes: ids.map(target => ({ target, set: { lim: Number(limit[1]) } })) };
}

function queryEdit(queries: Backend[], policy: Policy, name: string | undefined, field: string, value: string): Decision {
  const query = selectQuery(queries, name);
  if (!query?.id) return ask("어느 조회 API를 변경할까요? 대상 ID를 알려 주세요.");
  if (!value) return ask("조회 조건을 어떻게 바꿀까요?");
  if (!field || /^(정렬|sort|order)/iu.test(field)) {
    return order(query.id, query.ord, value, policy.tables[query.tbl]?.dateField);
  }
  if (/조건|필터|filter/iu.test(field)) return interpret(query.id, "w");
  if (/오프셋|offset/iu.test(field)) return interpret(query.id, "off");
  return changeLimits([query], value);
}

function* uiTree(node: UI): Generator<UI> {
  yield node;
  for (const child of node.c ?? []) yield* uiTree(child);
}

const quoted = /^(?:"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’)$/u;

function unquote(value: string): string {
  return quoted.test(value) ? value.slice(1, -1) : value;
}

function displayEdit(doc: IR, name: string | undefined, component: string, value: string): Decision {
  const button = /버튼|button/iu.test(component);
  const type = button ? TERM_MAP.버튼 : TERM_MAP.입력창;
  const field = button ? "l" : "p";
  const selector = name && unquote(name);
  const matches = doc.ui ? [...uiTree(doc.ui)].filter(node =>
    node.t === type && (!selector || node.id === selector || node[field] === selector),
  ) : [];
  const node = matches[0];
  if (matches.length !== 1 || !node?.id) return ask("변경할 구성 요소의 ID나 현재 문구를 알려 주세요.");
  if (!value) return ask("어떤 문구로 바꿀까요?");

  // Quoted labels are literals, including spaces, action words and Korean particles.
  const label = value.replace(/(?:으로|로)$/u, "").trimEnd();
  if (quoted.test(label)) return change(node.id, field, unquote(label));
  const transition = /^("[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|\S+)(?:에서|을|를)\s+(.+)$/u.exec(label);
  if (transition && unquote(transition[1]) !== node[field]) {
    return ask("입력한 기존 문구가 현재 값과 다릅니다. 문구를 확인해 주세요.");
  }
  const next = transition?.[2] ?? label;
  if (quoted.test(next) || (label !== value && /^[\p{L}\d_-]+$/u.test(next))) {
    return change(node.id, field, unquote(next));
  }
  return interpret(node.id, field);
}

export function route(text: string, doc?: IR, policy: Policy = DEFAULT_POLICY): Decision {
  if (typeof text !== "string" || !text.trim()) throw new IRFailure("INVALID_INPUT", "route", "text");
  assertSafe(text);
  const command = text.trim().replace(/[.?!。]+$/u, "").trimEnd();
  if (/^(?:저장(?:\s*해\s*(?:줘|주세요))?|save(?: it)?)$/iu.test(command)) {
    return ask("새 항목을 추가할까요, 기존 항목을 수정할까요?");
  }
  if (!doc) return { kind: "model", scope: {} };

  // A conjunction outside literals must never result in a partially applied command.
  const instruction = command.replace(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu, "");
  if (/(?:바꾸|변경하|수정하|설정하)(?:고|면서)|그리고|[;\n]|\band\b/iu.test(instruction)) {
    return ask("변경할 대상과 값을 한 가지씩 지정해 주세요.");
  }
  if (/(?:삭제|제거|추가)(?:해|해줘|해주세요)$/u.test(instruction)) {
    return ask("현재 화면에서 수정할 문구나 조회 조건을 지정해 주세요.");
  }
  const body = command.replace(/(?:바꿔|해|(?:변경|수정|설정)(?:\s*해)?)(?:\s*(?:줘|주세요))?$/u, "").trimEnd();

  // The two language forms capture the same three parts: selector, subject and value.
  const ui = /^(?:("[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|\S+)\s+)??(버튼|입력창|입력|플레이스홀더)(?:의)?\s*(?:라벨|레이블|이름|안내\s*문구|문구|텍스트|플레이스홀더|placeholder)?(?:을|를)?\s*(.*)$/iu.exec(body)
    ?? /^(?:set|change|rename)\s+(?:the\s+)?(?:(\S+)\s+)??(button(?: label)?|input placeholder|placeholder)\s+to\s+(.+)$/iu.exec(body);
  if (ui) return displayEdit(doc, ui[1], ui[2], ui[3]);

  const queries = doc.be?.filter(api => api.op === TERM_MAP.조회) ?? [];
  const allLimits = /^(?:모든|전체)\s+조회(?:\s*API)?(?:의)?\s*(?:개수|한도|제한|건수)(?:을|를)?\s*(.*)$/iu.exec(body);
  if (allLimits) return changeLimits(queries, allLimits[1]);

  const query = /^(?:(?:set|change)\s+)?(?:the\s+)?(?:(\S+)\s+)??(?:query\s+)?(limit|sort(?: order)?|order|filter|offset)\s+(?:to\s+|by\s+)?(.+)$/iu.exec(body)
    ?? /^(?:(\S+)\s+)??(?:(?:조회|목록|불러오기)(?:\s*결과)?\s*)?(개수|한도|제한|건수|정렬(?:\s*방향)?|조건|필터|오프셋|limit|(?=최신|오래된|오름|내림))(?:을|를)?\s*(.*)$/iu.exec(body);
  if (query) return queryEdit(queries, policy, query[1], query[2], query[3]);
  return ask("어떤 UI 요소나 조회 API의 어떤 항목을 변경할까요?");
}
