import { describe, expect, it } from "vitest";
import { TODO } from "../benchmark/fixtures.js";
import { decode, summarize, type StandardUI } from "../converter/decode.js";
import { encode, fromSpec, toWire } from "../converter/encode.js";
import { DEFAULT_POLICY, IRFailure, type Policy } from "../converter/validate.js";

describe("full-stack conversion", () => {
  it("round-trips the Todo fixture through JSON without mutating the source", () => {
    const original = structuredClone(TODO);
    const wire = JSON.stringify(toWire(TODO));
    const spec = decode(JSON.parse(wire));
    expect(spec.ui?.direction).toBe("col");
    expect(spec.ui?.children?.[2]).toEqual({ type: "btn", id: "submit", label: "Add", action: "addTodo" });
    expect(spec.be?.[0]).toMatchObject({ operation: "get", table: "todos", limit: 20, auth: true });
    expect(fromSpec(spec)).toStrictEqual(original);
    expect(JSON.stringify(encode(spec))).toBe(wire);
    expect(TODO).toStrictEqual(original);
  });

  it("preserves nested literals and omitted IDs at every supported depth", () => {
    let ui: StandardUI = { type: "txt", value: '  추가 @d1 "children" \n\t  ' };
    for (let depth = 1; depth <= 10; depth++) {
      const wire = encode({ ui });
      expect(decode(wire)).toStrictEqual({ ui });
      expect(encode(decode(wire))).toStrictEqual(wire);
      ui = { type: "box", direction: depth % 2 ? "row" : "col", children: [ui] };
    }
    expect(() => encode({ ui })).toThrow(IRFailure);
  });

  it("omits true defaults, preserves permitted false and normalizes structural key order", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      tables: { todos: { ...DEFAULT_POLICY.tables.todos, publicOps: ["get"] } },
    };
    const spec = { be: [
      { operation: "get", table: "todos", auth: false },
      { operation: "add", table: "todos", auth: true },
    ] };
    const wire = encode(spec, policy);
    expect(wire.be).toStrictEqual([{ op: "get", tbl: "todos", auth: false }, { op: "add", tbl: "todos" }]);
    expect(decode(wire, policy)).toStrictEqual(spec);
    expect(JSON.stringify(encode({ be: [
      { auth: false, table: "todos", operation: "get" }, { table: "todos", operation: "add" },
    ] }, policy))).toBe(JSON.stringify(wire));
    expect(() => decode(wire)).toThrow("AUTH_REQUIRED");
  });

  it("does not translate record keys or reorder sort precedence", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      tables: { records: {
        fields: { type: "string", c: "string", limit: "number", children: "boolean" },
        operations: ["get"],
      } },
    };
    const where = { type: "수정", c: "row", children: false, limit: 5 };
    const order = { type: "desc", c: "asc" };
    const spec = { be: [{ operation: "get", table: "records", where, order, auth: true }] };
    const wire = encode(spec, policy);
    expect(wire.be?.[0]).toStrictEqual({ op: "get", tbl: "records", w: where, ord: order });
    expect(Object.keys(wire.be![0].ord!)).toEqual(["type", "c"]);
    expect(decode(wire, policy)).toStrictEqual(spec);
  });

  it("emits identical JSON for equivalent condition and comparison orders", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      tables: { todos: { ...DEFAULT_POLICY.tables.todos, operators: { id: ["gte", "lt"] } } },
    };
    const serialized = (where: object) => JSON.stringify(encode({
      be: [{ operation: "get", table: "todos", where }],
    }, policy));
    expect(serialized({ done: false, id: { gte: 1, lt: 5 } }))
      .toBe(serialized({ id: { lt: 5, gte: 1 }, done: false }));
  });

  it("expands only table aliases from the request snapshot", () => {
    const wire = { ui: { t: "btn", l: "@d1" }, be: [{ op: "get", tbl: "@d1", w: { title: "@d1" } }] };
    const spec = decode(wire, DEFAULT_POLICY, { "@d1": "todos" });
    expect(spec.ui?.label).toBe("@d1");
    expect(spec.be?.[0]).toEqual({ operation: "get", table: "todos", where: { title: "@d1" }, auth: true });
    expect(() => decode(wire)).toThrow("UNKNOWN_ALIAS");
    expect(() => decode(wire, DEFAULT_POLICY, { "@d1": "private" })).toThrow("TABLE_FORBIDDEN");
  });

  it.each([
    { ui: { type: "btn", l: "저장" } }, { ui: { type: "box", direction: "r" } },
    { ui: { type: "box", children: [{ type: "txt", onclick: "x" }] } },
    { be: [{ table: "todos", operation: "get", lim: 10 }] },
    { ui: { type: "txt" }, unknown: true },
  ])("refuses mixed or unknown long-form keys (%#)", input => {
    expect(() => encode(input)).toThrow(IRFailure);
  });

  it("describes checked UI, query filters, ordering, limits, authentication and actions", () => {
    const text = summarize(toWire(TODO));
    for (const phrase of ["세로", "Task", "Add", "조회", "done", "false", "desc", "20개", "인증 필수", "addTodo"]) {
      expect(text).toContain(phrase);
    }
    expect(() => summarize({ ui: { t: "btn", a: "unknown" } })).toThrow(IRFailure);
  });

  it("keeps values alongside labels and placeholders in the summary", () => {
    const text = summarize({ ui: { t: "box", c: [
      { t: "chk", l: "완료", v: false }, { t: "inp", p: "할 일", v: "장보기" },
    ] } });
    expect(text).toMatch(/완료.*false/);
    expect(text).toMatch(/할 일.*장보기/);
  });
});
