import { fakeApiKey } from "./sensitive-fixtures.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  composerScope, disable, enable, lookup, registerLabel, reset, setAll, setComposer, setCompression, type Binding,
} from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { compose, inline } from "../compress/composer.js";
import { memoryKey } from "../compress/general.js";
import { forget, learningStats } from "../compress/memory.js";
import { createTextStore } from "../host/textStore.js";

const pass = { kind: "pass", forwarded: false };
const style = "작업이 완료되면 변경된 파일 목록과 변경 이유를 함께 알려주세요.";
const shortStyle = "작업 완료 후 변경 파일 목록과 이유를 알려주세요.";
const instruction = "앞서 지정한 파일의 반환값을 앞서 정한 문자열로 수정해줘.";
const context = "그럼 아까 이야기했던 개선사항들을 전부 반영해서 ";
const edit = context + "기존에 구현해놓은 로직은 그대로 유지하고 " + instruction;
const prompt = instruction + "\n" + style;
const compressible = edit + "\n" + style;

describe("same-thread preprocessing", () => {
  let temp: string, root: string, repo: string, other: string, registry: string;
  let active: Binding, second: Binding;
  const label = "작업 A";

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-composer-")));
    root = join(temp, "store");
    registry = join(root, ".bindings");
    repo = join(temp, "private-project-a");
    other = join(temp, "private-project-b");
    for (const path of [repo, other]) await mkdir(join(path, ".git"), { recursive: true });
    await setAll(root, true);
    await setCompression(root, true);
    await setComposer(root, true);
    active = (await lookup(root, repo))!;
    second = (await lookup(root, other))!;
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it("registers a private digest pair, normalizing label case, whitespace and Hangul", async () => {
    await registerLabel(root, active, " " + label.normalize("NFD") + " ");
    await registerLabel(root, active, label.toLowerCase());
    const digest = createHash("sha256").update(label.toLowerCase()).digest("hex");
    const name = digest + "." + memoryKey(active) + ".label";
    expect((await readdir(registry)).filter(file => file.endsWith(".label"))).toEqual([name]);
    expect(await readFile(join(registry, name), "utf8")).toBe("true");
    expect((await stat(join(registry, name))).mode & 0o777).toBe(0o600);
    expect(await composerScope(root, label)).toBe(memoryKey(active));
    await registerLabel(root, second);
    expect(await composerScope(root, basename(other))).toBe(memoryKey(second));
    for (const invalid of ["   ", "a".repeat(257)]) {
      await expect(registerLabel(root, active, invalid)).rejects.toThrow("INVALID_LABEL");
    }
  });

  it("skips an unbounded folder when a parent is excluded after registration", async () => {
    const dir = join(temp, "non-git", "child");
    await mkdir(dir, { recursive: true });
    const b = (await lookup(root, dir))!;
    await registerLabel(root, b, label);
    expect(await composerScope(root, label)).toBe(memoryKey(b));
    await disable(root, join(temp, "non-git"));
    expect(await composerScope(root, label)).toBeUndefined();
  });

  it("rejects ambiguous labels even when one project is excluded", async () => {
    await registerLabel(root, active, label);
    await registerLabel(root, second, label.toLowerCase().normalize("NFD"));
    expect(await composerScope(root, label)).toBeUndefined();
    expect(await compose(root, label, compressible)).toEqual(pass);
    await disable(root, other);
    expect(await compose(root, label, compressible)).toEqual(pass);
    expect(await readdir(root)).not.toContain(".phrases");
    expect(await inline(root, repo, compressible, true)).toMatchObject({ kind: "inline" });
  });

  it("uses stateless rules for unregistered labels only while all projects are eligible", async () => {
    await registerLabel(root, active, label);
    await registerLabel(root, second);
    expect(await composerScope(root, "unknown")).toBe("");
    for (let n = 0; n < 4; n++) {
      expect(await compose(root, "unknown", compressible)).toMatchObject({ kind: "inline", learned: 0 });
    }
    expect(await readdir(root)).not.toContain(".phrases");
    await disable(root, other);
    for (const name of [basename(other), "unknown", ""]) {
      expect(await composerScope(root, name)).toBeUndefined();
      expect(await compose(root, name, compressible)).toEqual(pass);
    }
    expect(await inline(root, other, compressible)).toEqual(pass);
    expect(await compose(root, label, compressible, true)).toMatchObject({ kind: "inline" });
    await reset(root, other);
    expect(await composerScope(root, "unknown")).toBe("");
    expect(await composerScope(root, basename(other))).toBe(memoryKey(second));
  });

  it("keeps the explicit CLI independent of the composer switch and respects project and compression opt-outs", async () => {
    await registerLabel(root, active, label);
    await setComposer(root, false);
    expect(await compose(root, label, compressible)).toEqual(pass);
    expect(await inline(root, repo, compressible, true)).toMatchObject({ kind: "inline" });
    await setComposer(root, true);
    await setCompression(root, false);
    expect(await compose(root, label, compressible)).toEqual(pass);
    expect(await inline(root, repo, compressible)).toEqual(pass);
    await setCompression(root, true);
    await setAll(root, false);
    expect(await composerScope(root, "unknown")).toBeUndefined();
    expect(await compose(root, label, compressible)).toEqual(pass);
    expect(await inline(root, repo, compressible)).toEqual(pass);
    expect(await readdir(root)).not.toContain(".phrases");
    await createTextStore(root).save("local", 0, { rev: 1, spec: { ui: { type: "txt", value: "test" } } });
    await enable(root, repo, "local");
    expect(await composerScope(root, label)).toBe(memoryKey(active));
    expect(await compose(root, label, compressible, true)).toMatchObject({ kind: "inline" });
  });

  it("shares styles between CLI and composer in one project, with read-only previews and independent forgetting", async () => {
    await registerLabel(root, active, label);
    await registerLabel(root, second);
    const nested = join(repo, "src");
    await mkdir(nested);
    for (let n = 0; n < 3; n++) {
      expect(await compose(root, label, prompt, true)).toEqual(pass);
      expect(await inline(root, nested, prompt, true)).toEqual(pass);
    }
    expect(await readdir(root)).not.toContain(".phrases");
    expect(await inline(root, nested, prompt)).toEqual(pass);
    expect(await compose(root, label, prompt)).toEqual(pass);
    expect(await compose(root, label, prompt, true)).toEqual(pass);
    const result = await compose(root, label, prompt);
    const expected = instruction + "\n" + shortStyle;
    expect(result).toEqual({
      kind: "inline", text: expected, before: countTokens(prompt), after: countTokens(expected), learned: 1,
    });
    expect(countTokens(expected)).toBeLessThan(countTokens(prompt));
    expect(await inline(root, repo, prompt, true)).toEqual(result);
    expect(await learningStats(root, memoryKey(active))).toEqual({ entries: 1, learned: 1 });
    expect(await compose(root, basename(other), prompt)).toEqual(pass);
    expect(await learningStats(root, memoryKey(second))).toEqual({ entries: 1, learned: 0 });
    await forget(root, memoryKey(active));
    expect(await compose(root, label, prompt, true)).toEqual(pass);
    expect(await learningStats(root, memoryKey(second))).toEqual({ entries: 1, learned: 0 });
  });

  it("preserves references, fenced code and exact line endings in the returned text", async () => {
    await registerLabel(root, active, label);
    const code = ["```ts", "function label() {", '  return "old";  ', "}", "```"].join("\r\n");
    const body = "다른 파일은 변경하지 말고 src/main.ts만 수정해줘.\r\n" + code + "\r\n";
    const text = edit + "\r\n" + body;
    const result = await compose(root, label, text);
    expect(await inline(root, repo, text, true)).toEqual(result);
    expect(result.kind).toBe("inline");
    if (!("text" in result)) throw Error("Expected a shorter candidate.");
    expect(result.text.endsWith(instruction + "\r\n" + body)).toBe(true);
    expect(result.before).toBe(countTokens(text));
    expect(result.after).toBe(countTokens(result.text));
    expect(result.after).toBeLessThan(result.before);
  });

  it.each([
    "", instruction, context + instruction, "a".repeat(32769), "NIX-IR 현재 상태 보여줘", "Todo 조회 개수를 20개에서 10개로 바꿔줘",
    "NIX_IR " + compressible, "NIX-IR 생성 " + compressible, compressible + "\npassword=private",
    compressible + "\n```js\nconst token = '" + fakeApiKey + "';\n```",
    compressible + "\n원문 그대로 번역해줘.",
  ])("leaves ineligible text, spec commands and secrets untouched (%#)", async text => {
    await registerLabel(root, active, label);
    expect(await compose(root, label, text)).toEqual(pass);
    expect(await inline(root, repo, text)).toEqual(pass);
    expect(await readdir(root)).not.toContain(".phrases");
  });
});
