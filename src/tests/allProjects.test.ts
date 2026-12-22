import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, lookup, reset, setAll } from "../auto/bindings.js";
import { runAuto } from "../auto/gateway.js";
import { createTextStore } from "../host/textStore.js";
import type { ModelInput } from "../host/project.js";

const status = "NIX-IR 현재 상태 보여줘";
const ir = { be: [{ id: "list", op: "get", tbl: "todos", lim: 20 }] };
const load = "NIX-IR 가져오기 " + JSON.stringify(ir);
const create = "NIX-IR 생성 Todo 목록을 최대 20개 조회하는 API를 만들어줘";
const edit = "조회 개수를 20개에서 10개로 바꿔줘";
const reply = { usage: { input: 100, output: 35 }, answer: ir };

describe("automatic setup from a new Codex chat", () => {
  let temp: string, root: string, a: string, b: string;
  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "nix-ir-projects-"));
    root = join(temp, "store");
    a = join(temp, "A", "project");
    b = join(temp, "B", "project");
    await mkdir(join(a, "src"), { recursive: true });
    await mkdir(b, { recursive: true });
    await setAll(root, true);
  });
  afterEach(() => rm(temp, { recursive: true, force: true }));

  it("answers status without creating fictitious data or capturing requests for app code", async () => {
    const send = vi.fn(() => reply);
    for (const text of ["작업 내용을 검토해줘", edit, "NIX-IR 생성 방법 알려줘"]) {
      expect(await runAuto(root, a, text, send)).toBeUndefined();
    }
    for (const text of [status, "NIX-IR " + edit]) {
      expect(await runAuto(root, a, text, send)).toMatchObject({
        kind: "summary", result: { rev: 0, summary: expect.stringContaining("NIX-IR 생성") },
      });
    }
    expect(send).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([".bindings"]);
  });

  it("imports in chat, inherits in a subfolder and separates identical directory names", async () => {
    const send = vi.fn(() => reply);
    const first = await runAuto(root, a, load, send);
    expect(first).toMatchObject({ kind: "local", result: { rev: 1 } });
    expect(await runAuto(root, join(a, "src"), edit, send)).toMatchObject({
      project: first!.project, result: { rev: 2 },
    });
    const second = await runAuto(root, b, load, send);
    expect(first!.project).not.toBe(second!.project);
    expect(await runAuto(root, b, status, send)).toMatchObject({ result: { rev: 1, summary: expect.stringContaining("20개") } });
    expect(await runAuto(root, a, status, send)).toMatchObject({ result: { rev: 2, summary: expect.stringContaining("10개") } });
    await expect(runAuto(root, a, create, send)).rejects.toThrow("ALREADY_EXISTS");
    await expect(runAuto(root, a, load, send)).rejects.toThrow("ALREADY_EXISTS");
    expect(send).not.toHaveBeenCalled();
  });

  it("only generates on explicit request and validates the new project before one write", async () => {
    const send = vi.fn((input: ModelInput) => {
      expect(input.request).toBe(create.slice("NIX-IR 생성 ".length));
      expect(input.format).toContain("id (API name)");
      expect(input.rev).toBe(0);
      expect(JSON.stringify(input)).not.toContain(temp);
      return reply;
    });
    const result = await runAuto(root, a, create, send);
    expect(result).toMatchObject({ kind: "model", result: { rev: 1 }, usage: reply.usage });
    expect(send).toHaveBeenCalledOnce();
    expect(await createTextStore(root).load(result!.project)).toMatchObject({ version: 1, state: { rev: 1 } });
    const forbidden = { be: [{ op: "get", tbl: "todos", auth: false }] };
    await expect(runAuto(root, b, create, () => ({ ...reply, answer: forbidden }))).rejects.toThrow("AUTH_REQUIRED");
    await expect(runAuto(root, b, "NIX-IR 가져오기 " + JSON.stringify(forbidden))).rejects.toThrow("AUTH_REQUIRED");
    expect(await runAuto(root, b, status)).toMatchObject({ result: { rev: 0 } });
  });

  it("supports intentional sharing by name and ignores disabled projects until reset", async () => {
    const source = (await runAuto(root, a, load))!;
    const link = "NIX-IR 연결 " + source.project;
    for (const text of [link, create, load]) {
      await expect(runAuto(root, b, text, undefined, true)).rejects.toThrow("READ_ONLY");
    }
    await expect(runAuto(root, b, "NIX-IR 연결 missing")).rejects.toThrow("NOT_FOUND");
    expect(await runAuto(root, b, link)).toMatchObject({ project: source.project, kind: "local" });
    await setAll(root, false);
    expect(await runAuto(root, b, status)).toMatchObject({ project: source.project });
    expect(await runAuto(root, a, status)).toBeUndefined();
    await setAll(root, true);
    await disable(root, a);
    expect(await runAuto(root, a, load)).toBeUndefined();
    await reset(root, a);
    expect(await runAuto(root, a, status)).toMatchObject({ project: source.project, result: { rev: 1 } });
  });

  it("does not persist a model response after opt-out", async () => {
    const project = (await lookup(root, a))!.project;
    await expect(runAuto(root, a, create, async () => {
      await disable(root, a);
      return reply;
    })).rejects.toThrow("BINDING_CHANGED");
    expect((await createTextStore(root).load(project)).version).toBe(0);
  });
});
