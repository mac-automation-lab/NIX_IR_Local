import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enable } from "../auto/bindings.js";
import { runAuto } from "../auto/gateway.js";
import { EDIT_TEXT, TODO } from "../benchmark/fixtures.js";
import { IRFailure } from "../converter/validate.js";
import type { ModelInput } from "../host/project.js";
import { createTextStore } from "../host/textStore.js";
import { invoke, type Store } from "../host/tools.js";

const project = "todo";
const adaptive = "Todo 조회 개수를 작은 화면에 어울리게 조절해줘";
const summary = "NIX-IR 현재 상태 보여줘";
const usage = { input: 120, output: 24, cached: 16 };

function reply(input: ModelInput, lim = 5) {
  return {
    usage,
    answer: { rev: input.rev, changes: [{ target: "listTodos", set: { lim } }] },
  };
}

describe("automatic routing for a bound local project", () => {
  let temp: string;
  let root: string;
  let cwd: string;
  let store: Store;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "nix-ir-auto-"));
    root = join(temp, "data");
    const workspace = join(temp, "workspace");
    cwd = join(workspace, "src");
    await mkdir(cwd, { recursive: true });
    store = createTextStore(root);
    await invoke("nix_create", { project, format: "ir", json: JSON.stringify(TODO) }, store);
    await enable(root, workspace, project);
  });
  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it("passes through unbound requests and unrelated prompts in a bound directory", async () => {
    const send = vi.fn(reply);
    const before = await store.load(project);
    expect(await runAuto(root, temp, adaptive, send)).toBeUndefined();
    expect(await runAuto(root, temp, EDIT_TEXT, send)).toBeUndefined();
    expect(await runAuto(root, cwd, "조회 기능 테스트를 추가해줘", send)).toBeUndefined();
    expect(await runAuto(root, cwd, "git 상태를 알려줘", send)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(await store.load(project)).toEqual(before);
  });

  it("saves a deterministic edit once and asks on a stale precondition without sending a request", async () => {
    const send = vi.fn(reply);
    const expected = await store.load(project);
    expected.version++;
    expected.state.rev++;
    expected.state.spec!.be![0].limit = 10;
    expect(await runAuto(root, cwd, EDIT_TEXT, send)).toMatchObject({
      project, kind: "local", result: { rev: 2, changes: [{ target: "listTodos", set: { lim: 10 } }] },
    });
    expect(await store.load(project)).toEqual(expected);
    expect(await runAuto(root, cwd, EDIT_TEXT, send)).toMatchObject({
      project, kind: "ask", result: { question: expect.any(String) },
    });
    expect(send).not.toHaveBeenCalled();
    expect(await store.load(project)).toEqual(expected);
  });

  it("allows an explicit summary in read-only mode and blocks both kinds of write before generation", async () => {
    const send = vi.fn(reply);
    const before = await store.load(project);
    expect(await runAuto(root, cwd, summary, send, true)).toMatchObject({
      project, kind: "summary", result: { rev: 1, summary: expect.stringContaining("최대 20개") },
    });
    for (const text of [EDIT_TEXT, adaptive]) {
      await expect(runAuto(root, cwd, text, send, true)).rejects.toThrow("READ_ONLY");
    }
    expect(send).not.toHaveBeenCalled();
    expect(await store.load(project)).toEqual(before);
  });

  it("rejects sensitive display text before any external call or write", async () => {
    const send = vi.fn(reply);
    const before = await store.load(project);
    const text = "Add 버튼을 'example@example.org'로 바꿔줘";
    await expect(runAuto(root, cwd, text, send)).rejects.toThrow("SENSITIVE_INPUT");
    expect(send).not.toHaveBeenCalled();
    expect(await store.load(project)).toEqual(before);
  });

  it("preserves an existing interactive proposal across automatic write attempts", async () => {
    await invoke("nix_request", { project, rev: 1, text: adaptive }, store);
    const before = await store.load(project);
    expect(before.state.pending).toBeDefined();
    const send = vi.fn(reply);
    for (const text of [EDIT_TEXT, adaptive]) {
      await expect(runAuto(root, cwd, text, send)).rejects.toThrow("PROPOSAL_PENDING");
    }
    expect(send).not.toHaveBeenCalled();
    expect(await store.load(project)).toEqual(before);
  });

  it("submits only the relevant context and commits one scoped response with its usage", async () => {
    const send = vi.fn(reply);
    const expected = await store.load(project);
    const response = await runAuto(root, cwd, adaptive, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      request: adaptive, rev: 1, scope: { listTodos: ["lim"] },
    });
    expect(send.mock.calls[0][0].context).toEqual([{ id: "listTodos", op: "get", lim: 20 }]);
    expect(response).toMatchObject({
      project, kind: "model", usage, result: { rev: 2, changes: [{ target: "listTodos", set: { lim: 5 } }] },
    });
    expected.version++;
    expected.state.rev++;
    expected.state.spec!.be![0].limit = 5;
    expect(await store.load(project)).toEqual(expected);
  });

  it("limits completion edits to done in both directions, preserving private sibling conditions", async () => {
    const { state, version } = await store.load(project);
    state.spec!.be![0].where = { id: 12, title: "private title", done: false };
    await store.save(project, version, state);
    const text = "Todo 조회 조건을 완료된 항목만 보이게 바꿔줘";
    const send = (w: object) => (input: ModelInput) => {
      expect(input.context).toEqual([{ id: "listTodos", op: "get", w: { done: false } }]);
      expect(input.format).toContain('"target":"listTodos","set":{"w":VALUE}');
      return { usage, answer: { rev: input.rev, changes: [{ target: "listTodos", set: { w } }] } };
    };
    await expect(runAuto(root, cwd, text, send({ done: true, title: "new" }))).rejects.toThrow("OUT_OF_SCOPE");
    const result = await runAuto(root, cwd, text, send({ done: true }));
    expect(JSON.stringify(result)).not.toContain("private title");
    expect((await store.load(project)).state.spec!.be![0].where)
      .toEqual({ id: 12, title: "private title", done: true });
  });

  it("keeps both versions unchanged when the model selects the current limit", async () => {
    const before = await store.load(project);
    expect(await runAuto(root, cwd, adaptive, input => reply(input, 20))).toMatchObject({
      project, kind: "model", usage, result: { rev: 1, changes: [], unchanged: true },
    });
    expect(await store.load(project)).toEqual(before);
  });

  it("leaves no proposal on transport errors, malformed answers, rejected scope or stale output", async () => {
    const before = await store.load(project);
    const unavailable = () => { throw new IRFailure("MODEL_UNAVAILABLE", "codex"); };
    await expect(runAuto(root, cwd, adaptive, unavailable)).rejects.toThrow("MODEL_UNAVAILABLE");
    expect(await store.load(project)).toEqual(before);
    const changes = [{ target: "listTodos", set: { lim: 5 } }];
    const outside = { rev: 1, changes: [{ target: "listTodos", set: { lim: 5, off: 1 } }] };
    await expect(runAuto(root, cwd, adaptive, () => ({ usage, answer: outside }))).rejects.toThrow("OUT_OF_SCOPE");
    await expect(runAuto(root, cwd, adaptive, () => ({ usage, answer: { rev: 0, changes } })))
      .rejects.toThrow("REV_CONFLICT");
    await expect(runAuto(root, cwd, adaptive, () => ({ usage, answer: null }))).rejects.toThrow();
    expect(await store.load(project)).toEqual(before);
  });

  it.each([5, 20])("rejects a stale model reply proposing limit %i, including a no-op", async limit => {
    const before = await store.load(project);
    const send = async (input: ModelInput) => {
      expect(await store.load(project)).toEqual(before);
      await invoke("nix_request", { project, rev: input.rev, text: EDIT_TEXT }, store);
      return reply(input, limit);
    };
    await expect(runAuto(root, cwd, adaptive, send)).rejects.toThrow("REV_CONFLICT");
    const saved = await store.load(project);
    expect(saved.version).toBe(2);
    expect(saved.state.rev).toBe(2);
    expect(saved.state.spec?.be?.[0].limit).toBe(10);
    expect(saved.state.pending).toBeUndefined();
  });

  it("discards the reply when the active directory is rebound during generation", async () => {
    const before = await store.load(project);
    await store.save("second", 0, before.state);
    const send = async (input: ModelInput) => {
      await enable(root, cwd, "second");
      return reply(input);
    };
    await expect(runAuto(root, cwd, adaptive, send)).rejects.toThrow("BINDING_CHANGED");
    expect(await store.load(project)).toEqual(before);
    expect(await store.load("second")).toEqual(before);
  });
});
