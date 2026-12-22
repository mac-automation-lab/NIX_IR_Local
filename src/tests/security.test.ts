import { fakeApiKey, fakePhone } from "./sensitive-fixtures.js";
import { describe, expect, it } from "vitest";
import { assertSafe, DEFAULT_POLICY, IRFailure, validate, type Policy, type UI } from "../converter/validate.js";

const query = { op: "get", tbl: "todos" };

describe("IR boundary", () => {
  it("allows the six component types and preserves literal strings", () => {
    const doc = {
      ui: { t: "box", d: "c", c: [
        { t: "txt", v: "@d1" },
        { t: "inp", p: "입력", v: "  그대로  " },
        { t: "btn", l: "등록", a: "addTodo" },
        { t: "lst", c: [{ t: "chk", l: "할 일", v: false }] },
      ] },
    };
    expect(validate(doc)).toEqual(doc);
  });

  it("counts the root as level one and stops at ten", () => {
    let ui: UI = { t: "txt", v: "leaf" };
    for (let i = 1; i < 10; i++) ui = { t: "box", c: [ui] };
    expect(validate({ ui }).ui).toEqual(ui);
    expect(() => validate({ ui: { t: "lst", c: [ui] } })).toThrow(IRFailure);
  });

  it.each([
    {}, { be: [] }, { ui: { t: "script" } }, { ui: { t: "txt" }, extra: 0 },
    { ui: { t: "inp", a: "addTodo" } }, { ui: { t: "btn", a: "unregistered" } },
    { ui: { t: "chk", v: "false" } }, { ui: { t: "txt", c: [] } },
    { ui: { t: "box", c: [{ t: "btn", onclick: "submit" }] } },
    { ui: { t: "txt", style: { color: "black" } } },
    { ui: { t: "txt", dangerouslySetInnerHTML: {} } },
    { ui: { t: "txt", id: "query" }, be: [{ ...query, id: "query" }] },
    { be: [{ ...query, sql: "SELECT 1" }] },
    { be: [{ ...query, auth: false }] }, { be: [{ ...query, call: "unsafe" }] },
    { be: [{ ...query, op: "exec" }] }, { be: [{ ...query, tbl: "toString" }] },
  ])("rejects an unregistered shape or operation (%#)", bad => {
    expect(() => validate(bad)).toThrow(IRFailure);
  });

  it("resolves only the supplied alias and then checks permissions", () => {
    const input = { be: [{ ...query, tbl: "@d1" }] };
    const resolve = (dict: Record<string, string>) => validate(input, DEFAULT_POLICY, dict);
    expect(resolve({ "@d1": "todos" })).toEqual({ be: [{ ...query, auth: true }] });
    expect(input.be[0].tbl).toBe("@d1");
    expect(() => resolve({})).toThrow("UNKNOWN_ALIAS");
    expect(() => resolve({ "@d1": "private" })).toThrow("TABLE_FORBIDDEN");
    expect(() => resolve({ "@d1": "@d2", "@d2": "todos" })).toThrow("INVALID_ALIAS");
  });

  it.each([
    { w: "done = 0" }, { w: { unknown: true } }, { w: { done: "false" } },
    { w: { title: "' OR 1=1 --" } }, { w: { id: { gte: 1 } } },
    { w: { title: { sql: "SELECT 1" } } }, { ord: { created: "earliest" } },
    { ord: { missing: "desc" } }, { lim: 1.5 }, { lim: 0 }, { lim: 101 },
    { off: 0 }, { off: 10001 }, { op: "add", lim: 20 },
  ])("rejects an invalid query (%#)", fields => {
    expect(() => validate({ be: [{ ...query, ...fields }] })).toThrow(IRFailure);
  });

  it("restricts registered operators by field and enforces host permissions", () => {
    const policy: Policy = {
      ...DEFAULT_POLICY,
      tables: { todos: {
        ...DEFAULT_POLICY.tables.todos, operations: ["get"], operators: { id: ["gt"] },
      } },
    };
    const check = (fields: object) => validate({ be: [{ ...query, ...fields }] }, policy);
    expect(check({ w: { id: { gt: 4 }, title: "O'Brien" } }).be?.[0].auth).toBe(true);
    expect(() => check({ w: { created: { gt: "today" } } })).toThrow("OPERATOR_FORBIDDEN");
    expect(() => check({ op: "del" })).toThrow("OP_FORBIDDEN");
  });

  it("returns a safe error path without retaining user content", () => {
    try {
      validate({ be: [{ ...query, lim: -1 }] });
      expect.fail("invalid limit was accepted");
    } catch (error) {
      expect(JSON.parse(JSON.stringify(error))).toEqual({
        code: "LIMIT_OUT_OF_RANGE", stage: "validate", path: "be[0].lim",
      });
    }
  });

  it.each([
    fakeApiKey, "Bearer exampletoken", "test@example.com",
    "password = hidden", "비밀번호: 임시값", fakePhone, "api_key=example",
    "password is example", "비밀번호는 임시값", "secret key: example",
  ])("redacts sensitive input before parsing (%#)", value => {
    expect(() => assertSafe(value)).toThrow("SENSITIVE_INPUT");
    expect(() => validate({ ui: { t: "txt", v: value } })).toThrow("SENSITIVE_INPUT");
    expect(() => assertSafe({ [value]: true })).toThrow("SENSITIVE_INPUT");
  });

  it("refuses unsafe properties and cycles before traversal", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const getter = { get t() { throw new Error("getter invoked"); } };
    for (const unsafe of [
      JSON.parse('{"__proto__":{"auth":false}}'), { constructor: {} },
      Object.create({ t: "txt" }), cyclic, getter, { v: undefined },
    ]) {
      expect(() => assertSafe(unsafe)).toThrow(IRFailure);
    }
  });
});
