import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { observeRead, readSnapshotSchema, reduceRead, restoreRead, type ReadObservation } from "../optimize/fileReads.js";

let cwd: string, file: string;
const path = "src/checkout.ts";
const cat = "cat ./" + path;
const rows = Array.from({ length: 100 }, (_, i) => "export const item" + i + ' = "상품' + i + '";\n');
const original = rows.join("");

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), "nix-read-")));
  file = join(cwd, path);
  await mkdir(join(cwd, "src"));
  await writeFile(file, original);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  git("init", "--quiet", "--template=");
  git("add", "--", path);
});
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

const event = (command = cat, tool_response: unknown = original) =>
  ({ tool_name: "Bash", cwd, tool_input: { command }, tool_response });
async function valid(e: Record<string, unknown>, bound = cwd): Promise<ReadObservation> {
  const value = await observeRead(e, bound);
  if (!value || "reason" in value) throw Error("Expected verified read, got " + value?.reason);
  return value;
}

describe("automatic file reads", () => {
  it("supports only literal paths and reserves cat -- for raw output", async () => {
    for (const cmd of ["cat -- ./src/checkout.ts", "cat ./src/checkout.ts | head", "cd src && cat checkout.ts",
      "cat ./src/checkout.ts;true", "cat src/checkout.ts README.md", "cat foo.log", "cat ../foo.ts", "cat src/.env.ts",
      "cat src/private/config.ts", "cat node_modules/a.ts", "cat ./src/*.ts", "cat $(pwd)/src/checkout.ts",
      'cat "$HOME/checkout.ts"', "head -n 0 ./src/checkout.ts", "sed -n '2,1p' ./src/checkout.ts",
      "sed -n -e '1,99p' ./src/checkout.ts", "cat /etc/test.ts", "cat -n ./src/checkout.ts",
      "cat src/checkout.ts\ncat src/checkout.ts"]) expect(await observeRead(event(cmd))).toBeUndefined();
    expect(await observeRead({ ...event(), tool_name: "Write" })).toBeUndefined();
    const base = await valid(event());
    expect((await valid(event("/bin/cat 'src/checkout.ts'"))).key).toBe(base.key);
    expect(await observeRead({ ...event(), tool_input: { command: cat, workdir: "/tmp" } })).toEqual({ reason: "read_unverified" });
    expect(await observeRead(event(), join(cwd, "src", "other"))).toEqual({ reason: "read_unverified" });
    const sub = join(cwd, "src");
    expect((await valid({ ...event("cat checkout.ts"), cwd: sub }, sub)).key).not.toBe(base.key);
  });

  it("compares the complete span and stores only line fingerprints and digests", async () => {
    const base = await valid(event());
    const { snapshot, key } = base;
    expect(readSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(JSON.stringify({ key, snapshot })).not.toMatch(/상품|item|checkout|cat |\.ts/u);
    expect(snapshot.lines).toHaveLength(rows.length);
    const duplicate = await reduceRead(await valid(event(cat, { exitCode: 0, output: original, stdout: original })), snapshot);
    if ("reason" in duplicate) throw Error(duplicate.reason);
    expect(duplicate).toMatchObject({ kind: "duplicate", before: countTokens(original), after: countTokens(duplicate.feedback) });
    expect(duplicate.feedback).toContain("NIX-IR file duplicate src/checkout.ts");
    expect(duplicate.feedback).toContain("cat -- src/checkout.ts");
    expect(duplicate.feedback).not.toContain("상품");
    expect(restoreRead(original, duplicate.feedback)).toBe(original);
    expect(() => restoreRead(original + "wrong", duplicate.feedback)).toThrow();
    expect(await observeRead(event(cat, original.slice(0, 500)))).toEqual({ reason: "read_unverified" });
    expect(await observeRead(event(cat, original.trimEnd()))).toEqual({ reason: "read_unverified" });
    const part = await valid(event("head -n 80 ./src/checkout.ts", rows.slice(0, 80).join("")));
    expect(part.key).not.toBe(key);
    expect((await valid(event("sed -n '1,80p' src/checkout.ts", rows.slice(0, 80).join("")))).key).toBe(part.key);
    expect(await observeRead(event("head -n 80 ./src/checkout.ts", original))).toEqual({ reason: "read_unverified" });
  });

  it("rejects unsafe files, partial data, competing fields and uncertain exit codes", async () => {
    for (const response of [{ output: original }, { stdout: original, exit_code: 7 }, { stdout: original, exitCode: null },
      { output: original, exitCode: 0, stderr: "warning" }, { output: original, exitCode: 0, interrupted: true },
      { output: original, exitCode: 0, exit_code: 1 }, { output: original, exitCode: 0, truncated: true },
      { stdout: original, exitCode: 0, timedOut: true }, { output: original, exitCode: 0, extra: "error!" },
      original + "tokens truncated", original + "\ud800", original + ["PASSWORD","invalid"].join("=")]) {
      expect(await observeRead(event(cat, response))).toHaveProperty("reason");
    }
    expect(await observeRead(event(cat, { stdout: original, output: "unique", exit_code: 0 })))
      .toEqual({ reason: "conflicting_output_fields" });
    expect(await observeRead({ ...event(), tool_input: { command: cat, max_output_tokens: 100 } }))
      .toEqual({ reason: "truncated" });
    expect(await observeRead({ ...event(), tool_input: { command: cat, maxOutputTokens: "invalid" } }))
      .toEqual({ reason: "read_unverified" });
    expect(await valid({ ...event(), tool_input: { command: cat, max_output_tokens: countTokens(original) + 96 } }))
      .toHaveProperty("key");
    await writeFile(file, original + ["PASSWORD","invalid-outside-range"].join("="));
    expect(await observeRead(event("head -n 100 src/checkout.ts"))).toEqual({ reason: "read_unverified" });
    await writeFile(file, original);
    const untracked = join(cwd, "other.ts");
    await writeFile(untracked, original);
    expect(await observeRead(event("cat other.ts"))).toEqual({ reason: "read_unverified" });
    await link(file, join(cwd, "hard.ts"));
    expect(await observeRead(event())).toEqual({ reason: "read_unverified" });
    await rm(file);
    await symlink(untracked, file);
    expect(await observeRead(event())).toEqual({ reason: "read_unverified" });
  });

  it("restores several replacements with context, insertion, deletion, CRLF and missing final LF", async () => {
    const base = await valid(event());
    const edits = [...rows];
    edits.splice(0, 0, "const prefix = true;\r\n");
    edits.splice(20, 2);
    edits.splice(40, 1, "const 변경 = 2;\n", "@@ -2,1 +2,1 @@\n");
    edits.splice(42, 1, "another edit\n");
    edits.splice(90, 1, "\r\n");
    edits[edits.length - 1] = "EOF without LF";
    const current = edits.join("");
    await writeFile(file, current);
    const next = await valid(event(cat, current));
    const result = await reduceRead(next, base.snapshot);
    if ("reason" in result) throw Error(result.reason);
    expect(result.kind).toBe("changed");
    expect(result.feedback).toContain("변경");
    expect(result.feedback).toContain("another edit");
    expect(result.feedback).toContain("EOF without LF");
    expect(result.feedback).not.toContain(rows[60]);
    expect(result.feedback).toContain(rows[39]);
    expect(restoreRead(original, result.feedback)).toBe(current);
    expect(() => restoreRead(original, result.feedback.slice(0, -1))).toThrow();
    expect(() => restoreRead(original, result.feedback.replace("변경", "바꿈"))).toThrow();
    expect(() => restoreRead(original, result.feedback.replace("@@ -1,", "@@ -0,"))).toThrow();
    const corrupt = { ...base.snapshot, lines: base.snapshot.lines.slice(1) };
    expect(await reduceRead(next, corrupt)).toEqual({ reason: "roundtrip_mismatch" });
    expect(await reduceRead({ ...next, text: original }, base.snapshot)).toEqual({ reason: "roundtrip_mismatch" });
  });

  it("keeps absolute source coordinates for a slice of a file", async () => {
    const cmd = "sed -n '21,95p' ./src/checkout.ts";
    const span = rows.slice(20,95).join("");
    const first = await valid(event(cmd, span));
    const current = original.replace(rows[50], "NEW\n");
    await writeFile(file, current);
    const part = span.replace(rows[50], "NEW\n");
    const result = await reduceRead(await valid(event(cmd, part)), first.snapshot);
    if ("reason" in result) throw Error(result.reason);
    expect(result.feedback).toContain("@@ -49,5 +49,5 @@");
    expect(result.feedback).toContain("sed -n -e '21,95p' src/checkout.ts");
    expect(restoreRead(span, result.feedback)).toBe(part);
  });

  it("does not replace an uneconomic response or a rewrite of the whole file", async () => {
    const base = await valid(event());
    const changed = original.replaceAll("상품", "제품");
    await writeFile(file, changed);
    const next = await valid(event(cat, changed));
    expect(await reduceRead(next, base.snapshot)).toEqual({ reason: "below_threshold" });
    await writeFile(file, "data ".repeat(35));
    const tiny = await valid(event(cat,"data ".repeat(35)));
    expect(await reduceRead(tiny, tiny.snapshot)).toEqual({ reason: "below_threshold" });
  });
});
