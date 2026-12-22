import { REVERSE_KEY_MAP } from "../dictionary/core.dict.js";
import { DEFAULT_POLICY, validate, type Backend, type Policy, type UI } from "./validate.js";

export interface StandardUI {
  type: UI["t"];
  id?: string;
  children?: StandardUI[];
  direction?: "row" | "col";
  value?: UI["v"];
  label?: string;
  placeholder?: string;
  action?: string;
}
export interface StandardAPI {
  operation: Backend["op"];
  table: string;
  id?: string;
  where?: Backend["w"];
  order?: Backend["ord"];
  limit?: number;
  offset?: number;
  auth: boolean;
  call?: string;
}
export interface StandardSpec { ui?: StandardUI; be?: StandardAPI[] }

function expand(node: UI | Backend) {
  return Object.fromEntries(Object.entries(node).map(([key, value]) => {
    if (key === "c") return ["children", value.map(expand)];
    if (key === "d") return ["direction", value === "c" ? "col" : "row"];
    return [REVERSE_KEY_MAP[key], value];
  }));
}

export function decode(input: unknown, policy: Policy = DEFAULT_POLICY,
  dict: Readonly<Record<string, string>> = {}): StandardSpec {
  const { ui, be } = validate(input, policy, dict);
  return {
    ...(ui && { ui: expand(ui) as StandardUI }),
    ...(be && { be: be.map(api => expand(api) as StandardAPI) }),
  };
}

export function summarize(input: unknown, policy: Policy = DEFAULT_POLICY) {
  const doc = validate(input, policy);
  const lines: string[] = [];
  const uiNames = { box: "컨테이너", txt: "텍스트", btn: "버튼", inp: "입력창", chk: "체크박스", lst: "목록" };
  function visit(node: UI) {
    const item = [uiNames[node.t], node.d === "c" ? "세로" : node.d === "r" ? "가로" : "",
      JSON.stringify(node.l), JSON.stringify(node.p), JSON.stringify(node.v), node.a].filter(Boolean);
    lines.push(item.join(" "));
    node.c?.forEach(visit);
  }
  if (doc.ui) visit(doc.ui);
  const names = { get: "조회", add: "추가", mod: "수정", del: "삭제" };
  for (const api of doc.be ?? []) {
    lines.push([api.tbl, names[api.op], api.w && JSON.stringify(api.w), api.ord && JSON.stringify(api.ord),
      api.lim && "최대 " + api.lim + "개", api.off && "건너뛰기 " + api.off + "개",
      api.auth ? "인증 필수" : "공개", api.call].filter(Boolean).join(" "));
  }
  return lines.join("\n");
}
