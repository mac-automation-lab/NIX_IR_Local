import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAll, setCompression, setOptimization, setV3 } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { excerptBase } from "../optimize/excerptReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { restoreOverlap } from "../optimize/overlap.js";
import { active, Project, turnKey } from "../optimize/project.js";
import { workingSet } from "../optimize/workingSet.js";

const ids = { session_id: "excerpt-session", turn_id: "excerpt-turn" }, key = turnKey(ids)!;
const fn = (name: string, n: number) => ["export function " + name + "(total: number) {",
  ...Array.from({ length: n }, (_, i) => "  total += " + i + ";"), "  return total;", "}", ""].join("\n");
const rates = fn("adjustRate", 15), fees = fn("adjustFee", 4);
const unique = "// @@ attached fees.ts [1..7] @@\nexport const uniqueValue = 31;\n";
const single = "Fix rates.ts adjustRate()";
const pair = "Fix rates.ts function adjustRate and fees.ts function adjustFee";
const slice = "sed -n '1,18p' rates.ts";
let temp: string, cwd: string, root: string, project: Project;
async function setup() {
  temp = await realpath(await mkdtemp(join(tmpdir(), "nix-excerpt-")));
  cwd = join(temp, "workspace");
  root = join(temp, "state");
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", ...args], { cwd, stdio: "ignore", env: {
      HOME: temp, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    } });
  git("init", "-q", "--template=");
  await writeFile(join(cwd, "rates.ts"), rates + unique);
  await writeFile(join(cwd, "fees.ts"), fees);
  git("add", "--", "rates.ts", "fees.ts");
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  project = new Project(root, (await active(root, cwd))!);
}

async function submit(prompt = single, extra = {}) {
  const event = { ...ids, cwd, prompt, hook_event_name: "UserPromptSubmit", ...extra };
  await submitted(root, event);
  return (await workingSet(root, event))?.hookSpecificOutput.additionalContext;
}
const read = (command = slice, tool_response: unknown = rates, extra = {}) =>
  lifecycle(root, "result", { ...ids, cwd, hook_event_name: "PostToolUse",
    tool_name: "Bash", tool_input: { command }, tool_response, ...extra });

describe("verified first reread of supplied source", () => {
  beforeEach(setup);
  afterEach(async () => { await rm(temp, { force: true, recursive: true }); });

  it("uses only an admitted excerpt and preserves every previously unseen line", async () => {
    const prompt = await submit();
    expect(prompt).toContain("adjustRate");
    expect(prompt).not.toContain("uniqueValue");
    expect(await project.stats()).toMatchObject({ commands: 0, saved: 0 });
    const result = await read("cat rates.ts", rates + unique);
    expect(result?.decision).toBe("block");
    const feedback = result!.reason!;
    expect(feedback).toContain("@@ attached rates.ts [1..18] @@");
    expect(feedback).toContain("@@ new rates.ts [19..20] @@\n" + unique);
    const prior = [{ path: "rates.ts", start: 1, text: rates }];
    expect(restoreOverlap(prior, feedback)).toBe(rates + unique);
    expect(() => restoreOverlap(prior, feedback.replace("attached", "unchanged"))).toThrow();
    const saved = countTokens(rates + unique) - countTokens(feedback);
    expect(saved).toBeGreaterThanOrEqual(32);
    expect(saved).toBeLessThan(128);
    expect(await project.stats()).toMatchObject({ commands: 1, saved, changed: { folds: 1 }, assistance: { readAgain: 1 } });
    expect((await read())?.reason).toContain("attached rates.ts");
    expect((await project.stats()).assistance?.readAgain).toBe(1);
    const dir = join(root, ".v2");
    const stored = await readFile(join(dir, (await readdir(dir)).find(f => f.endsWith(".json"))!), "utf8");
    for (const value of [cwd, ids.turn_id, ids.session_id, "rates.ts", "adjustRate", "uniqueValue"])
      expect(stored).not.toContain(value);
  });

  it("verifies both operands and reconstructs mixed reads in their actual order", async () => {
    expect(await submit(pair)).toContain("adjustFee");
    const parts = [{ path: "rates.ts", start: 1, text: rates }, { path: "fees.ts", start: 1, text: fees }];
    const command = "cat fees.ts && " + slice;
    expect(await read(command, rates + fees)).toBeUndefined();
    const both = (await read(command, fees + rates))!.reason!;
    expect(restoreOverlap(parts, both)).toBe(fees + rates);
    const full = (await read("cat rates.ts fees.ts", rates + unique + fees))!.reason!;
    expect(restoreOverlap(parts, full)).toBe(rates + unique + fees);
    expect(await project.stats()).toMatchObject({ commands: 3, duplicate: { folds: 1 }, changed: { folds: 1 } });
  });

  it("passes through raw, incomplete and changed reads, even changes outside the requested span", async () => {
    expect(await submit(pair)).toContain("adjustRate");
    expect(await read("cat -- rates.ts", rates + unique)).toBeUndefined();
    expect(await read(slice, { stdout: rates, exit_code: 0, truncated: true })).toBeUndefined();
    expect(await read(slice, rates.trimEnd())).toBeUndefined();
    await writeFile(join(cwd, "rates.ts"), rates + "// changed\n");
    expect(await read("cat fees.ts && " + slice, fees + rates)).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(await project.stats()).toMatchObject({ folds: 0 });
  });

  it("ignores attached rows if V3 turns off after submission, keeping regular V2 reads", async () => {
    expect(await submit()).toContain("adjustRate");
    expect(await project.readCandidates(key, ids.session_id)).toHaveLength(1);
    await setV3(root, false);
    expect(await project.readCandidates(key, ids.session_id)).toEqual([]);
    expect(await read()).toBeUndefined();
    expect(await project.readCandidates(key, ids.session_id)).toHaveLength(1);
    expect(await project.stats()).toMatchObject({ folds: 0, auto: { reasons: { read_baseline: 1 } } });
  });

  it("never transfers the baseline to another session, a compacted conversation or a reference-only turn", async () => {
    expect(await submit()).toContain("adjustRate");
    expect(await project.readCandidates(key, "other")).toEqual([]);
    await project.rememberModel(key, { at: Date.now(), input: 90, cached: 10, uncached: 80, output: 10, total: 100 });
    const later = { turn_id: "next" };
    expect(await submit(single, later)).toContain("Reuse only if visible");
    expect(await read(slice, rates, later)).toBeUndefined();
    // The regular duplicate path still needs 128 tokens of net savings.
    expect(await read(slice, rates, later)).toBeUndefined();
    const own = { session_id: "other", turn_id: "fresh" };
    expect(await submit(single, own)).toContain("adjustRate");
    await lifecycle(root, "session", { ...own, cwd, source: "compact", hook_event_name: "SessionStart" });
    expect(await read(slice, rates, own)).toBeUndefined();
    expect(await project.stats()).toMatchObject({ folds: 0 });
  });
});

it("indexes only literal final blocks and rejects unknown formats, mismatches and ambiguous terminators", () => {
  const build = (data: unknown, source = "one\ntwo\nthree\n") =>
    excerptBase("/workspace", JSON.stringify(["sample.ts", ...(Array.isArray(data) ? data : [data])]),
      new Map([["sample.ts", source]]));
  const compact = build([[1, "one"], [3, "three"]]);
  expect(compact?.ranges).toMatchObject([{ start: 1, size: 1 }, { start: 3, size: 1 }]);
  expect(build("1:one\n… omitted 2-2\n3:three")).toEqual(compact);
  expect(build([1, "one\ntwo"])?.snapshot.lines).toHaveLength(2);
  for (const data of [[1, "different"], [0, "one"], [2, "one"], [[1, "one"], [1, "one"]], "no coordinates"])
    expect(build(data)).toBeUndefined();
  expect(build([1, "one"], "one\r\n")).toBeUndefined();
  expect(build([1, "one"], "one")).toBeUndefined();
});
