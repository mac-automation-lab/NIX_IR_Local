import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { observeConcat, observeRead } from "../optimize/fileReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { reduceObservedRead, restoreOverlap } from "../optimize/overlap.js";
import { active, Project, turnKey } from "../optimize/project.js";

const ids = { session_id: "range-session", turn_id: "range-turn" }, key = turnKey(ids)!;
const left = "first.ts", right = "docs/second file.ts";
const lines = Array.from({ length: 120 }, (_, n) => "export const value" + n + " = " + n + ";\r\n");
const range = (start: number, end: number) => lines.slice(start - 1, end).join("");
const second = range(1, 80).replaceAll("value", "두번째");
let base: string, cwd: string, root: string, project: Project;
const event = (command: string, tool_response: unknown, input = {}) => ({
  cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command, ...input }, tool_response,
});
const run = (command: string, body: unknown, input = {}) => lifecycle(root, "result", event(command, body, input));
const candidates = () => project.readCandidates(key, ids.session_id);

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-overlap-")));
  cwd = join(base, "workspace");
  root = join(base, "state");
  await mkdir(join(cwd, "docs"), { recursive: true, mode: 0o755 });
  await writeFile(join(cwd, left), range(1, 120));
  await writeFile(join(cwd, right), second);
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  await submitted(root, { cwd, ...ids, hook_event_name: "UserPromptSubmit", prompt: "Review edits." });
  project = new Project(root, (await active(root, cwd))!);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("same-turn file range reuse", () => {
  it("returns only new or modified rows, preserving CRLF, marker-like text and a missing final LF", async () => {
    const original = range(1, 90);
    expect(await run("head -90 first.ts", original)).toBeUndefined();
    const next = range(1, 120).replace(lines[49], "@@ unchanged first.ts [1..50] @@\n").trimEnd();
    await writeFile(join(cwd, left), next);
    const body = next.slice(range(1, 19).length);
    const result = await run("sed -n '20,120p' ./first.ts", body);
    expect(result?.decision).toBe("block");
    const delta = result!.reason!;
    expect(delta).toContain("@@ unchanged first.ts [20..49] @@");
    expect(delta).toContain("@@ new first.ts [50..50] @@");
    expect(delta).toContain("@@ unchanged first.ts [51..90] @@");
    expect(delta).toContain("@@ new first.ts [91..120] @@");
    expect(delta).not.toContain("value80");
    const originals = [{ path: left, start: 1, text: original }];
    expect(restoreOverlap(originals, delta)).toBe(body);
    expect(() => restoreOverlap(originals, delta.slice(0, -1))).toThrow();
    expect(() => restoreOverlap(originals, delta.replace("[20..49]", "[19..48]"))).toThrow();
    expect(() => restoreOverlap([], delta)).toThrow();
    expect(await project.stats()).toMatchObject({ commands: 2, changed: { folds: 1,
      before: countTokens(body), after: countTokens(delta) }, auto: { reasons: { read_baseline: 1 } } });
    expect(await candidates()).toHaveLength(1);
    // The tail in a delta is never promoted to an initial raw read.
    expect(await run("tail -n 30 first.ts", range(91, 120).trimEnd())).toBeUndefined();
  });

  it("combines two raw ranges and a second file in requested order, and counts one outcome", async () => {
    expect(await run("head -50 first.ts", range(1, 50))).toBeUndefined();
    expect(await run("sed -n '61,120p' first.ts\ncat '" + right + "'", range(61, 120) + second)).toBeUndefined();
    const body = second + range(10, 110);
    const result = await run('head -n 80 "' + right + '";sed -n 10,110p first.ts', body);
    const feedback = result!.reason!;
    expect(feedback).toContain("@@ unchanged docs/second file.ts [1..80] @@");
    expect(feedback).toContain("@@ new first.ts [51..60] @@\n" + range(51, 60));
    expect(restoreOverlap([{ path: left, start: 1, text: range(1, 50) },
      { path: left, start: 61, text: range(61, 120) }, { path: right, start: 1, text: second }], feedback)).toBe(body);
    expect((await run("sed -n 1,40p first.ts && tail -60 first.ts", range(1, 40) + range(61, 120)))?.reason)
      .toContain("unchanged first.ts [61..120]");
    expect((await run("cat '" + right + "'", second))?.reason).toContain("unchanged " + right);
    expect(await project.stats()).toMatchObject({ commands: 5, duplicate: { folds: 2 }, changed: { folds: 1 },
      auto: { reasons: { read_baseline: 2 } } });
    expect(await candidates()).toHaveLength(2);
    expect(await project.readCandidates(key, "other")).toEqual([]);
    const dir = join(root, ".v2");
    const state = await readFile(join(dir, (await readdir(dir)).find(file => file.endsWith(".json"))!), "utf8");
    for (const text of [left, right, "value50", "두번째", ids.session_id, ids.turn_id, cwd]) expect(state).not.toContain(text);
  });

  it("never borrows coordinates across files, positions or conflicting raw observations", async () => {
    await writeFile(join(cwd, right), range(1, 120));
    expect(await run("head -50 first.ts", range(1, 50))).toBeUndefined();
    expect(await run("head -50 '" + right + "'", range(1, 50))).toBeUndefined();
    await writeFile(join(cwd, left), range(1, 50) + range(1, 50));
    expect(await run("sed -n 51,100p first.ts", range(1, 50))).toBeUndefined();
    const changed = range(1, 50).replace(lines[20], "different\n");
    await writeFile(join(cwd, left), changed + range(1, 50));
    expect(await run("sed -n 20,30p first.ts", changed.slice(range(1, 19).length, -range(31, 50).length))).toBeUndefined();
    const result = await run("cat first.ts", changed + range(1, 50));
    expect(result?.reason).toContain("@@ new first.ts [21..21] @@\ndifferent\n");
  });

  it("verifies complete bytes, scope, budget and all operands before indexing", async () => {
    const command = "head -80 first.ts; cat '" + right + "'";
    const body = range(1, 80) + second;
    for (const s of [body.trimEnd(), second + range(1, 80), body + "extra", { stdout: body, exit_code: 0, truncated: true }])
      expect(await run(command, s)).toBeUndefined();
    expect(await run(command, body, { max_output_tokens: countTokens(body) + 95 })).toBeUndefined();
    expect(await candidates()).toEqual([]);
    expect(await run("head -80 first.ts", range(1, 80))).toBeUndefined();
    await disable(root, join(cwd, "docs"));
    expect(await run(command, body)).toBeUndefined();
    expect(await candidates()).toHaveLength(1);
    expect(await project.stats()).toMatchObject({ commands: 7, folds: 0, auto: { reasons: {
      truncated: 2, read_unverified: 4, read_baseline: 1 } } });
  });

  it("rejects unsafe chains and keeps ambiguous boundaries out of the range index", async () => {
    const accept = async () => true;
    for (const command of ["cat first.ts; rm first.ts", "cat first.ts && cat -- first.ts", "cat first.ts;;cat first.ts",
      "cat first.ts\nsed -n -e '1,10p' first.ts", "cat first.ts;cat $file", "cat first.ts || cat first.ts",
      "cat first.ts; cat ../file.ts", "cat first.ts && cat 'x;cat first.ts'", "cat first.ts; ".repeat(9) + "cat first.ts"]) {
      expect(await observeConcat(event(command, range(1, 120)), undefined, cwd, accept), command).toBeUndefined();
    }
    const merged = range(1, 120).trimEnd();
    await writeFile(join(cwd, left), merged);
    expect(await run("cat first.ts '" + right + "'", merged + second)).toBeUndefined();
    expect(await run("head -70 first.ts; sed -n 55,100p first.ts", range(1, 70) + range(55, 100))).toBeUndefined();
    expect((await candidates()).map(b => b.ranges)).toEqual([undefined, undefined]);
    expect(await run("head -90 first.ts", range(1, 90))).toBeUndefined();
  });

  it("refuses corrupt snapshots and rechecks every referenced baseline under the write lock", async () => {
    await run("head -60 first.ts", range(1, 60));
    await run("tail -60 first.ts", range(61, 120));
    const bases = await candidates();
    const read = await observeRead(event("cat first.ts", range(1, 120)), cwd);
    if (!read || "reason" in read) throw Error("Missing read");
    const change = await reduceObservedRead(read, bases);
    if (!change || "reason" in change) throw Error("Missing change");
    expect(change.ids).toEqual(bases.map(b => b.id));
    bases[0].snapshot.lines[0] = "a".repeat(43);
    expect(await reduceObservedRead(read, bases)).toEqual({ reason: "roundtrip_mismatch" });
    expect(await project.recordRead(key, [change.ids[0], "absent"], "duplicate", 999, 10)).toBe(false);
    expect((await project.stats()).auto.reasons.read_reset).toBe(1);
  });
});
