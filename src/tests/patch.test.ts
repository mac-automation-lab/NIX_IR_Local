import { describe, expect, it } from "vitest";
import { applyPatch } from "../converter/patch.js";
import { DEFAULT_POLICY, IRFailure, validate, type Policy } from "../converter/validate.js";

const policy: Policy = {
  ...DEFAULT_POLICY,
  tables: { todos: { ...DEFAULT_POLICY.tables.todos, publicOps: ["get"] } },
};
const source = validate({
  ui: { t: "box", c: [{ t: "btn", id: "submit", a: "addTodo", l: "추가" }] },
  be: [
    { id: "query", op: "get", tbl: "todos", w: { done: false }, ord: { created: "desc" }, lim: 20, auth: false },
    { id: "add", op: "add", tbl: "todos", call: "addTodo" },
  ],
}, policy);
const scope = { query: ["lim", "w", "ord"], submit: ["l"] };
const edit = { target: "query", set: { lim: 10 } };

describe("scoped atomic changes", () => {
  it("preserves auth and all omitted fields, without mutating the original", () => {
    const result = applyPatch(source, 7, { rev: 7, changes: [edit] }, scope, policy);
    const expected = structuredClone(source);
    expected.be![0].lim = 10;
    expect(result).toEqual(expected);
    expect(result.be?.[0].auth).toBe(false);
    expect(source.be?.[0].lim).toBe(20);
  });

  it("replaces each query object and updates a nested UI node", () => {
    const changes = [
      { target: "query", set: { w: { id: 3 }, ord: { id: "asc" } } },
      { target: "submit", set: { l: "등록" } },
    ];
    const result = applyPatch(source, 7, { rev: 7, changes }, scope, policy);
    expect(result.be?.[0].w).toEqual({ id: 3 });
    expect(result.be?.[0].ord).toEqual({ id: "asc" });
    expect(result.ui?.c?.[0].l).toBe("등록");
    expect(source.ui?.c?.[0].l).toBe("추가");
  });

  it("refuses stale proposals and rechecks changed host policy", () => {
    const patch = { rev: 7, changes: [edit] };
    expect(() => applyPatch(source, 8, patch, scope, policy)).toThrow("REV_CONFLICT");
    expect(() => applyPatch(source, 7, patch, scope)).toThrow("AUTH_REQUIRED");
  });

  it.each([
    { changes: [] }, { changes: [edit], force: true },
    { changes: [edit, edit] }, { changes: [{ ...edit, set: {} }] },
    { changes: [{ ...edit, set: { lim: undefined } }] },
    { changes: [{ ...edit, set: { off: 10 } }] },
    { changes: [{ ...edit, target: "missing" }] },
    { changes: [{ ...edit, set: { lim: 101 } }] },
    { changes: [{ ...edit, set: { w: { done: "false" } } }] },
    { changes: [edit, { target: "submit", set: { a: "addTodo" } }] },
  ])("rejects an invalid batch without partial updates (%#)", proposal => {
    const original = structuredClone(source);
    expect(() => applyPatch(source, 7, { rev: 7, ...proposal }, scope, policy)).toThrow(IRFailure);
    expect(source).toEqual(original);
  });

  it.each([
    { target: "query", set: { tbl: "todos" } }, { target: "query", set: { auth: true } },
    { target: "query", set: { op: "del" } }, { target: "add", set: { w: { id: 1 } } },
    { target: "query", set: { id: "new" } }, { target: "submit", set: { p: "Task" } },
  ])("enforces the schema even for an oversized host scope (%#)", proposal => {
    const unsafe = { [proposal.target]: Object.keys(proposal.set) };
    expect(() => applyPatch(source, 7, { rev: 7, changes: [proposal] }, unsafe, policy)).toThrow(IRFailure);
  });
});
