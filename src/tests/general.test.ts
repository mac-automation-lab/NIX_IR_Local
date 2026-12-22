import { fakeApiKey } from "./sensitive-fixtures.js";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, enable, lookup, setAll, setCompression } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { memoryKey, permitsGeneral, prepare, runGeneral } from "../compress/general.js";
import { forget, learningStats } from "../compress/memory.js";
import { createTextStore } from "../host/textStore.js";

const style = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
const question = "스택과 큐의 차이를 설명해줘.";
const normal = [question, style].join("\n");
const repeated = [question, style, style].join("\n");
const sample = ["```js", "function answer() {", "  return 6 * 7;", "}", "```"].join("\r\n");
const code = ["아래 함수의 반환값을 설명해 주세요.", sample, style, style].join("\r\n");
const reply = { answer: "설명", usage: { input: 42, output: 5, cached: 3 } };

describe("standalone compression in a local project", () => {
  let temp: string, root: string, repo: string, key: string;
  beforeEach(async () => {
    vi.stubEnv("NIX_IR_CHILD", undefined);
    vi.stubEnv("NIX_IR_LOCAL_ONLY", undefined);
    temp = await mkdtemp(join(tmpdir(), "nix-ir-general-"));
    root = join(temp, "data");
    repo = join(temp, "project");
    await mkdir(join(repo, ".git"), { recursive: true });
    await setAll(root, true);
    await setCompression(root, true);
    key = memoryKey((await lookup(root, repo))!);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  });

  it("sends only shorter prose, preserves the code bytes and separates estimated from real usage", async () => {
    const send = vi.fn((_prompt: string) => reply);
    const result = await runGeneral(root, repo, code, "code", send);
    expect(send).toHaveBeenCalledOnce();
    const shortened = send.mock.calls[0][0];
    expect(shortened.trimEnd()).toBe(["아래 함수의 반환값을 설명해 주세요.", sample, style].join("\r\n"));
    expect(result).toEqual({
      ...reply, kind: "code", learned: 0, before: countTokens(code), after: countTokens(shortened),
    });
    expect(result!.after).toBeLessThan(result!.before);
  });

  it("leaves unchanged turns with the host until three distinct uses and ignores previews and retries", async () => {
    const send = vi.fn((_prompt: string) => reply);
    const preview = () => prepare(root, repo, normal, { preview: true });
    expect(await preview()).toMatchObject({ kind: "chat", text: normal, learned: 0 });
    expect(await readdir(root)).not.toContain(".phrases");
    for (const event of ["first", "first", "second"]) {
      expect(await runGeneral(root, repo, normal, event, send)).toBeUndefined();
      expect(await preview()).toMatchObject({ text: normal, learned: 0 });
    }
    expect(send).not.toHaveBeenCalled();
    expect(await learningStats(root, key)).toEqual({ entries: 1, learned: 0 });
    const result = await runGeneral(root, repo, normal, "third", send);
    expect(result).toMatchObject({ ...reply, kind: "chat", learned: 1 });
    expect(result!.after).toBeLessThan(result!.before);
    const compact = (await preview())!.text;
    expect(compact).toContain(question);
    expect(compact).not.toContain(style);
    expect(send.mock.calls).toEqual([[compact]]);
    expect(await learningStats(root, key)).toEqual({ entries: 1, learned: 1 });
    await forget(root, key);
    expect(await preview()).toMatchObject({ text: normal, learned: 0 });
    expect(await learningStats(root, key)).toEqual({ entries: 0, learned: 0 });
  });

  it("shares learning with subdirectories but isolates two folders bound to the same UI spec", async () => {
    const other = join(temp, "other");
    const sub = join(repo, "src");
    await mkdir(other);
    await mkdir(sub);
    await createTextStore(root).save("shared", 0, { rev: 1, spec: { ui: { type: "txt", value: "hello" } } });
    await enable(root, repo, "shared");
    await enable(root, other, "shared");
    const first = (await prepare(root, repo, repeated, { eventId: "a" }))!;
    expect(first.text.trimEnd()).toBe(normal);
    expect(first.learned).toBe(0);
    await prepare(root, sub, repeated, { eventId: "b" });
    const third = (await prepare(root, repo, repeated, { eventId: "c" }))!;
    expect(third.learned).toBe(1);
    expect(third.after).toBeLessThan(first.after);
    expect(await prepare(root, other, repeated, { eventId: "d" })).toEqual(first);
  });

  it("does not record or dispatch sensitive, contextual, file-edit or unsupported requests", async () => {
    const send = vi.fn(() => reply);
    for (const input of [
      question, "a".repeat(32769), repeated.replace(question, "이전에 말한 내용을 설명해 주세요."),
      repeated.replace(question, "README를 수정해 주세요."), code.replace("6 * 7", JSON.stringify(fakeApiKey)),
    ]) {
      expect(await runGeneral(root, repo, input, "turn", send)).toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain(".phrases");
  });

  it("requires both activation and compression before observing a phrase", async () => {
    const send = vi.fn(() => reply);
    const run = () => runGeneral(root, repo, repeated, "turn", send);
    await setCompression(root, false);
    expect(await run()).toBeUndefined();
    await setAll(root, false);
    await setCompression(root, true);
    expect(await run()).toBeUndefined();
    await setAll(root, true);
    await disable(root, repo);
    expect(await run()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain(".phrases");
  });

  it.each(["NIX_IR_CHILD", "NIX_IR_LOCAL_ONLY"])("respects %s before learning or sending", async flag => {
    vi.stubEnv(flag, "1");
    const send = vi.fn(() => reply);
    expect(await runGeneral(root, repo, repeated, "turn", send)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain(".phrases");
  });

  it("leaves preflight errors with the host but propagates dispatch failures without retry", async () => {
    const failure = new Error("response unavailable");
    const send = vi.fn(async () => { throw failure; });
    await expect(runGeneral(root, repo, repeated, "first", send)).rejects.toBe(failure);
    expect(send).toHaveBeenCalledOnce();
    const dir = join(root, ".phrases");
    const [file] = await readdir(dir);
    await writeFile(join(dir, file), "{");
    expect(await runGeneral(root, repo, repeated, "second", send)).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("host data required for a turn", () => {
  it("permits plain text with empty optional metadata", () => {
    expect(permitsGeneral({ prompt: repeated, permission_mode: "default", images: [], attachments: [], selection: null })).toBe(true);
  });
  it.each([
    { permission_mode: "plan" }, { agent_id: "subagent" }, { agent_type: "worker" },
    { attachments: ["doc"] }, { local_images: ["image"] }, { files: ["sample.ts"] }, { file: "sample.ts" },
    { selection: "snippet" }, { mentions: ["app"] }, { context: { document: "file" } },
    { input_items: [{ type: "image" }] },
  ])("keeps plans, subagents and non-text inputs in the host (%#)", data => {
    expect(permitsGeneral({ prompt: repeated, ...data })).toBe(false);
  });
});
