import { describe, expect, it, vi } from "vitest";
import { CREATE_TEXT, EDIT_TEXT, TODO } from "../benchmark/fixtures.js";
import { IRFailure } from "../converter/validate.js";
import type { Project } from "../host/project.js";
import { invoke, publicError, tools, type Store } from "../host/tools.js";

class MemoryStore implements Store {
  readonly projects = new Map<string, { version: number; state: Project }>();

  async load(name: string) {
    return structuredClone(this.projects.get(name) ?? { version: 0, state: { rev: 0 } });
  }

  async save(name: string, version: number, state: Project) {
    if ((this.projects.get(name)?.version ?? 0) !== version) throw new IRFailure("REV_CONFLICT");
    this.projects.set(name, { version: version + 1, state: structuredClone(state) });
  }
}

const project = "todo";
const create = { project, format: "ir", json: JSON.stringify(TODO) };
const read = { project, format: "ir" };

async function propose(store: Store, text: string, rev = 1) {
  const result = await invoke("nix_request", { project, rev, text }, store);
  expect(result).toMatchObject({ kind: "model", proposal: expect.any(String), input: { request: text, rev } });
  if (!("proposal" in result) || typeof result.proposal !== "string") throw new Error("Expected proposal ID");
  return result.proposal;
}

describe("NIX-IR host tools", () => {
  it("rejects a partial answer to an all-queries request without committing changes", async () => {
    const store = new MemoryStore();
    const be = ["one", "two"].map(id => ({ id, op: "get", tbl: "todos", lim: 20 }));
    await invoke("nix_create", { ...create, json: JSON.stringify({ be }) }, store);
    const proposal = await propose(store, "모든 조회 개수를 작은 화면에 맞게 조절해줘");
    const before = await store.load(project);
    const json = JSON.stringify({ rev: 1, changes: [{target: "one", set: {lim: 8}}] });
    await expect(invoke("nix_apply", {project, proposal, rev: 1, json}, store)).rejects.toThrow("INCOMPLETE_PATCH");
    expect(await store.load(project)).toEqual(before);
  });
  it("converts a standard spec and terms using read-only tools without saving", async () => {
    const store = new MemoryStore();
    const spec = { be: [{ operation: "get", table: "todos", auth: true }] };
    const ir = { be: [{ op: "get", tbl: "todos" }] };
    const convert = (mode: string, value: unknown) =>
      invoke("nix_convert", { mode, json: JSON.stringify(value) }, store);
    expect(tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name).sort())
      .toEqual(["nix_convert", "nix_read"]);
    expect(await convert("encode", spec)).toEqual({ ir });
    expect(await convert("decode", ir)).toEqual({ spec });
    expect(await convert("validate", ir)).toEqual({ ir });
    expect(await convert("summary", ir)).toMatchObject({ summary: expect.stringContaining("인증 필수") });
    expect(await convert("terms", ["버튼", "조회", "저장"])).toEqual({ terms: ["btn", "get", "저장"] });
    expect(store.projects.size).toBe(0);
  });

  it("assigns stable IDs during import and protects saved state on reads and duplicate creates", async () => {
    const store = new MemoryStore();
    await expect(invoke("nix_read", read, store)).rejects.toThrow("NOT_FOUND");
    const result = await invoke("nix_create", create, store);
    const before = await store.load(project);
    expect(before.state.spec?.ui?.id).toBeTruthy();
    expect(await invoke("nix_read", read, store)).toEqual(result);
    expect(await invoke("nix_read", { project, format: "spec" }, store))
      .toEqual({ rev: 1, spec: before.state.spec });
    expect(await invoke("nix_read", { project, format: "summary" }, store))
      .toMatchObject({ rev: 1, summary: expect.stringContaining("최대 20개") });
    await expect(invoke("nix_create", create, store)).rejects.toThrow("ALREADY_EXISTS");
    expect(await store.load(project)).toEqual(before);
    const copy = await invoke("nix_create", {
      project: "copy", format: "spec", json: JSON.stringify(before.state.spec),
    }, store);
    expect(copy).toEqual(result);
  });

  it("asks without writing and commits a local edit once without preparing a model request", async () => {
    const store = new MemoryStore();
    await invoke("nix_create", create, store);
    const before = await store.load(project);
    const optimize = vi.fn();
    const request = (text: string) => invoke("nix_request", { project, rev: 1, text }, store, undefined, optimize);
    expect(await request("저장해줘")).toMatchObject({ kind: "ask", rev: 1, question: expect.any(String) });
    expect(await store.load(project)).toEqual(before);
    expect(await request(EDIT_TEXT)).toEqual({ rev: 2, changes: [{ target: "listTodos", set: { lim: 10 } }] });
    await expect(request(EDIT_TEXT)).rejects.toThrow("REV_CONFLICT");
    expect(optimize).not.toHaveBeenCalled();
    const expected = structuredClone(before);
    expected.version++;
    expected.state.rev++;
    expected.state.spec!.be![0].limit = 10;
    expect(await store.load(project)).toEqual(expected);
  });

  it("creates from prose using only the validated response to the pending request", async () => {
    const store = new MemoryStore();
    const proposal = await propose(store, CREATE_TEXT, 0);
    const pending = await store.load(project);
    expect(pending.state.spec).toBeUndefined();
    expect(JSON.stringify(pending)).not.toContain(CREATE_TEXT);
    const apply = (input: unknown) =>
      invoke("nix_apply", { project, rev: 0, proposal, json: JSON.stringify(input) }, store);
    await expect(apply({ be: [{ op: "get", tbl: "todos", auth: false }] })).rejects.toThrow("AUTH_REQUIRED");
    expect(await store.load(project)).toEqual(pending);
    const result = await apply(TODO);
    expect(result).toMatchObject({ rev: 1, ir: { ui: { t: "box" } } });
    expect(await invoke("nix_read", read, store)).toEqual(result);
    expect((await store.load(project)).state.pending).toBeUndefined();
    await expect(apply(TODO)).rejects.toThrow("REV_CONFLICT");
  });

  it("rejects superseded and out-of-scope changes without consuming the current proposal", async () => {
    const store = new MemoryStore();
    await invoke("nix_create", create, store);
    const stale = await propose(store, "버튼 문구를 더 친근하게 바꿔줘");
    const current = await propose(store, "Todo 조회 개수를 작은 화면에 어울리게 조절해줘");
    const pending = await store.load(project);
    expect(pending.state.pending?.scope).toEqual({ listTodos: ["lim"] });
    const apply = (proposal: string, set: object) => invoke("nix_apply", {
      project, rev: 1, proposal, json: JSON.stringify({ rev: 1, changes: [{ target: "listTodos", set }] }),
    }, store);
    await expect(apply(stale, { lim: 5 })).rejects.toThrow("PROPOSAL_EXPIRED");
    await expect(apply(current, { lim: 5, off: 1 })).rejects.toThrow("OUT_OF_SCOPE");
    expect(await store.load(project)).toEqual(pending);
    expect(await apply(current, { lim: 5 }))
      .toEqual({ rev: 2, changes: [{ target: "listTodos", set: { lim: 5 } }] });
    expect((await store.load(project)).state.pending).toBeUndefined();
  });

  it("does not persist secrets or return them in public errors", async () => {
    const store = new MemoryStore();
    const proposal = await propose(store, CREATE_TEXT, 0);
    const initial = await store.load(project);
    const email = "example@example.test";
    const json = JSON.stringify({ ui: { t: "txt", v: email } });
    for (const [tool, args] of [
      ["nix_create", { project, format: "ir", json }],
      ["nix_request", { project, rev: 0, text: email }],
      ["nix_apply", { project, rev: 0, proposal, json }],
    ] as const) {
      const error = await invoke(tool, args, store).catch(publicError);
      expect(error).toMatchObject({ code: "SENSITIVE_INPUT" });
      expect(JSON.stringify(error)).not.toContain(email);
      expect(await store.load(project)).toEqual(initial);
    }
    expect(JSON.stringify(publicError(new Error(email)))).not.toContain(email);
  });

  it.each([
    ["other", {}, "UNKNOWN_TOOL"],
    ["nix_read", { ...read, project: "../outside" }, "INVALID_ARGUMENTS"],
    ["nix_create", { ...create, unexpected: true }, "INVALID_ARGUMENTS"],
    ["nix_request", { project, text: "조회", rev: -1 }, "INVALID_ARGUMENTS"],
    ["nix_create", { ...create, json: "{" }, "INVALID_JSON"],
    ["nix_convert", { mode: "terms", json: "[1]" }, "INVALID_TERMS"],
  ] as const)("rejects invalid %s arguments before saving", async (tool, args, code) => {
    const store = new MemoryStore();
    await expect(invoke(tool, args, store)).rejects.toThrow(code);
    expect(store.projects.size).toBe(0);
  });
});
