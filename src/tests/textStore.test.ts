import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREATE_TEXT, TODO } from "../benchmark/fixtures.js";
import { decode } from "../converter/decode.js";
import { toWire } from "../converter/encode.js";
import { DEFAULT_POLICY } from "../converter/validate.js";
import { createTextStore } from "../host/textStore.js";
import { invoke } from "../host/tools.js";

const project = "todo";
const initial = { rev: 1, spec: decode(TODO) };

describe("personal text store", () => {
  let temporary: string;
  let root: string;
  let path: string;

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), "nix-ir-store-"));
    root = join(temporary, "projects");
    path = join(root, project + ".json");
  });
  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true });
  });

  it("uses a compact private JSON snapshot and restores the standard spec on restart", async () => {
    const store = createTextStore(root);
    expect(await store.load(project)).toEqual({ version: 0, state: { rev: 0 } });
    expect(await readdir(temporary)).toEqual([]);
    await store.save(project, 0, initial);
    const text = await readFile(path, "utf8");
    const legacy = JSON.stringify({ version: 1, state: initial });
    expect(text).toBe(JSON.stringify({ v: 1, r: 1, i: toWire(TODO) }));
    expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(legacy));
    expect(await readdir(root)).toEqual(["todo.json"]);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await createTextStore(root).load(project)).toEqual({ version: 1, state: initial });
  });

  it("migrates a legacy project only after a successful write and preserves a pending edit", async () => {
    const pending = { id: randomUUID(), scope: { listTodos: ["lim"] }, dict: {} };
    const expected = toWire(TODO);
    expected.ui!.id = "screen";
    expected.ui!.c![0].id = "title";
    const old = { version: 4, state: { rev: 1, spec: decode(expected), pending } };
    await mkdir(root);
    await writeFile(path, JSON.stringify(old));
    const store = createTextStore(root);
    expect(await store.load(project)).toEqual(old);
    await expect(store.save(project, 3, initial)).rejects.toThrow("REV_CONFLICT");
    expect(await readFile(path, "utf8")).toBe(JSON.stringify(old));
    await invoke("nix_apply", {
      project, rev: 1, proposal: pending.id,
      json: JSON.stringify({ rev: 1, changes: [{ target: "listTodos", set: { lim: 10 } }] }),
    }, store);
    expected.be![0].lim = 10;
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ v: 5, r: 2, i: expected });
  });

  it("restores open proposals and request-scoped aliases without persisting the prompt", async () => {
    const args = { project, rev: 0, text: CREATE_TEXT };
    await invoke("nix_request", args, createTextStore(root), DEFAULT_POLICY,
      async input => ({ ...input, dict: { "@d1": "todos" } }));
    const first = await createTextStore(root).load(project);
    const text = await readFile(path, "utf8");
    expect(JSON.parse(text)).toEqual({ v: 1, r: 0, p: first.state.pending });
    expect(text).not.toContain(CREATE_TEXT);
    const ir = { ui: { t: "txt", v: "  새 목록  " }, be: [{ id: "list", op: "get", tbl: "@d1" }] };
    await invoke("nix_apply", {
      project, rev: 0, proposal: first.state.pending!.id, json: JSON.stringify(ir),
    }, createTextStore(root));
    await invoke("nix_request", {
      project, rev: 1, text: "조회 개수를 작은 화면에 어울리게 바꿔줘",
    }, createTextStore(root));
    const edit = await createTextStore(root).load(project);
    expect(edit.version).toBe(3);
    expect(edit.state.rev).toBe(1);
    expect(edit.state.pending?.scope).toEqual({ list: ["lim"] });
    expect(edit.state.spec?.ui?.value).toBe("  새 목록  ");
    expect(edit.state.spec?.be?.[0].table).toBe("todos");
  });

  it("preserves explicit auth=false only under a policy allowing it", async () => {
    const table = { ...DEFAULT_POLICY.tables.todos, publicOps: ["get"] as const };
    const policy = { ...DEFAULT_POLICY, tables: { todos: table } };
    const store = createTextStore(root, policy);
    const state = structuredClone(initial);
    state.spec.be![0].auth = false;
    await store.save(project, 0, state);
    expect(JSON.parse(await readFile(path, "utf8")).i.be[0].auth).toBe(false);
    expect((await store.load(project)).state).toEqual(state);
    await expect(createTextStore(root).load(project)).rejects.toThrow("INVALID_PROJECT");
  });

  it("allows only one concurrent writer per version and recovers a stale lock", async () => {
    await createTextStore(root).save(project, 0, initial);
    await mkdir(path + ".lock");
    await utimes(path + ".lock", 1, 1);
    const updates = ["첫 번째", "두 번째"].map(value => ({
      rev: 2, spec: { ui: { type: "txt" as const, value } },
    }));
    const outcomes = await Promise.allSettled(updates.map(update => createTextStore(root).save(project, 1, update)));
    expect(outcomes.filter(outcome => outcome.status === "rejected"))
      .toMatchObject([{ reason: { code: "REV_CONFLICT" } }]);
    const winner = outcomes.findIndex(outcome => outcome.status === "fulfilled");
    expect(await createTextStore(root).load(project)).toEqual({ version: 2, state: updates[winner] });
    expect(await readdir(root)).toEqual(["todo.json"]);
  });

  it("fails closed on malformed UTF-8, damaged snapshots and unsafe scopes, then accepts a repaired file", async () => {
    await mkdir(root);
    const store = createTextStore(root);
    const badScope = { id: randomUUID(), scope: { listTodos: ["auth"] }, dict: {} };
    for (const data of [
      Buffer.from([0xff]), "{", "null", '{"v":1,"r":1}', '{"version":1,"state":null}',
      JSON.stringify({ v: 1, r: 1, i: TODO, p: badScope }),
      JSON.stringify({ v: 1, r: 1, i: { ui: { t: "txt", v: "test@example.org" } } }),
    ]) {
      await writeFile(path, data);
      await expect(store.load(project)).rejects.toThrow("INVALID_PROJECT");
      await expect(store.save(project, 1, initial)).rejects.toThrow("INVALID_PROJECT");
      expect(await readFile(path)).toEqual(Buffer.from(data));
    }
    await writeFile(path, JSON.stringify({ v: 1, r: 1, i: toWire(TODO) }));
    expect((await store.load(project)).state).toEqual(initial);
  });

  it("does not write sensitive values even through direct store calls", async () => {
    const store = createTextStore(root);
    await store.save(project, 0, initial);
    const before = await readFile(path);
    await expect(store.save(project, 1, {
      rev: 2, spec: { ui: { type: "txt", value: "test@example.org" } },
    })).rejects.toThrow("SENSITIVE_INPUT");
    expect(await readFile(path)).toEqual(before);
    expect(await readdir(root)).toEqual(["todo.json"]);
  });

  it("rejects unsafe project names, file links and symlinked data roots", async () => {
    const store = createTextStore(root);
    for (const name of ["../elsewhere", "/tmp/file", "a/b", "a.json", ""]) {
      await expect(store.load(name)).rejects.toThrow("INVALID_PROJECT");
      await expect(store.save(name, 0, initial)).rejects.toThrow("INVALID_PROJECT");
    }
    const original = join(temporary, "original.json");
    const text = JSON.stringify({ version: 1, state: initial });
    await writeFile(original, text);
    await mkdir(root);
    await symlink(original, path);
    await expect(store.load(project)).rejects.toThrow("INVALID_PROJECT");
    await expect(store.save(project, 1, initial)).rejects.toThrow("INVALID_PROJECT");
    expect(await readFile(original, "utf8")).toBe(text);
    const alias = join(temporary, "mirror");
    await symlink(root, alias);
    await expect(createTextStore(alias).load(project)).rejects.toThrow("INVALID_PROJECT");
    await expect(createTextStore(alias).save("other", 0, initial)).rejects.toThrow("INVALID_PROJECT");
  });
});
