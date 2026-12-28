import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, registerRoot, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { restoreRead } from "../optimize/fileReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, dashboard, Project, turnKey } from "../optimize/project.js";

const ids = { session_id: "workspace-session", turn_id: "first-turn" };
const body = Array.from({ length: 60 }, (_, i) => "export const value" + i + " = " + i + ";\n").join("");
const other = "export const code = 80;\n";
let base: string, root: string, workspace: string, app: string, parent: Project, child: Project;
function git(cwd: string, ...args: string[]) {
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    { cwd, stdio: "ignore", env: { HOME: base, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}
const submit = (extra = {}) => submitted(root, {
  cwd: workspace, ...ids, hook_event_name: "UserPromptSubmit", prompt: "Check these edits.", ...extra,
});
const result = (cwd: string, command = "cat file.ts", tool_response = body, extra = {}) =>
  lifecycle(root, "result", { cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash",
    tool_input: { command }, tool_response, ...extra });

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-routing-")));
  root = join(base, "state");
  workspace = join(base, "workspace");
  app = join(workspace, "app");
  await mkdir(app, { recursive: true, mode: 0o755 });
  git(app, "init", "-q");
  await writeFile(join(app, "file.ts"), body);
  await writeFile(join(app, "other.ts"), other);
  await writeFile(join(app, "untracked.ts"), body);
  git(app, "add", "--", "file.ts", "other.ts");
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  parent = new Project(root, (await active(root, workspace))!);
  child = new Project(root, (await active(root, app))!);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("PostToolUse when the working directory differs from the submitting workspace", () => {
  it.each(["child", "parent"])("attributes a tracked read from the %s directory to its submitting turn", async origin => {
    await submit();
    const read = () => origin === "child" ? result(app) : result(workspace, "cat app/file.ts");
    expect(await read()).toBeUndefined();
    const same = await read();
    expect(same).toMatchObject({ decision: "block", reason: expect.stringContaining("file duplicate") });
    expect(restoreRead(body, same!.reason!)).toBe(body);
    const stats = await parent.stats();
    expect(stats).toMatchObject({ commands: 2, duplicate: { folds: 1 }, auto: { reasons: { read_baseline: 1 } } });
    expect(stats.saved).toBeGreaterThan(0);
    expect(await parent.evidence(turnKey(ids)!)).toMatchObject({ firstBashAt: expect.any(Number), automaticFolds: 1 });
    expect(await child.stats()).toMatchObject({ commands: 0, saved: 0 });
    await parent.rememberModel(turnKey(ids)!, { at: Date.now(), total: 3000, input: 2800, cached: 2000, uncached: 800, output: 200 });
    expect((await dashboard(root)).matched).toEqual({ turns: 1, total: 3000, saved: stats.saved });
    expect(await read()).toBeUndefined(); // no late reuse after this receipt settles
    expect((await parent.stats()).commands).toBe(2);
  });

  it("can route an ordinary unregistered non-Git working directory", async () => {
    const docs = join(workspace, "docs");
    await mkdir(docs, { mode: 0o755 });
    await writeFile(join(docs, "file.ts"), body, { mode: 0o644 });
    await submit();
    expect(await result(docs)).toBeUndefined();
    expect((await result(docs))?.decision).toBe("block");
    expect(await parent.stats()).toMatchObject({ commands: 2, duplicate: { folds: 1 } });
  });

  it("can reach a tracked source below a Git child root without losing the parent receipt", async () => {
    const src = join(app, "src");
    await mkdir(src, { mode: 0o755 });
    await writeFile(join(src, "file.ts"), body);
    git(app, "add", "--", "src/file.ts");
    await submit();
    for (const [dir, command] of [[workspace, "cat app/src/file.ts"], [app, "cat src/file.ts"], [src, "cat file.ts"]]) {
      expect(await result(dir, command)).toBeUndefined();
      expect((await result(dir, command))?.decision, command).toBe("block");
    }
    expect(await parent.stats()).toMatchObject({ commands: 6, duplicate: { folds: 3 } });
    expect((await child.stats()).commands).toBe(0);
  });

  it("requires both turn and session and never borrows a parent receipt for another workspace or agent", async () => {
    const sibling = workspace + "-other";
    await mkdir(sibling);
    await writeFile(join(sibling, "file.ts"), body);
    await submit();
    expect(await result(app)).toBeUndefined();
    for (const extra of [{ turn_id: "next-turn" }, { session_id: "other-session" }, { agent_id: "subagent" }])
      expect(await result(app, "cat file.ts", body, extra)).toBeUndefined();
    expect(await result(sibling)).toBeUndefined();
    expect(await parent.stats()).toMatchObject({ commands: 1, folds: 0 });
    await submit({ prompt: "raw output" });
    expect(await result(app)).toBeUndefined();
    expect(await parent.stats()).toMatchObject({ commands: 2, folds: 0, auto: { reasons: { raw_requested: 1 } } });
  });

  it.each(["excluded", "registered"])("rechecks a newly %s child before reusing either baseline", async kind => {
    await submit();
    expect(await result(app)).toBeUndefined();
    expect(await result(workspace, "cat app/file.ts")).toBeUndefined();
    expect(await parent.stats()).toMatchObject({ auto: { reasons: { read_baseline: 2 } } });
    if (kind === "excluded") await disable(root, app);
    else await registerRoot(root, app);
    expect(await result(app)).toBeUndefined();
    expect(await result(workspace, "cat app/file.ts")).toBeUndefined();
    expect((await parent.stats()).folds).toBe(0);
    expect((await child.stats()).commands).toBe(0);
  });

  it("cannot route an alias into a child or cross an enclosing Git repository", async () => {
    await symlink(app, join(workspace, "alias"));
    await submit();
    for (let i = 0; i < 2; i++)
      expect(await result(workspace, "cat alias/file.ts")).toBeUndefined();
    git(workspace, "init", "-q");
    for (let i = 0; i < 2; i++) {
      expect(await result(app)).toBeUndefined();
      expect(await result(workspace, "cat app/file.ts")).toBeUndefined();
    }
    expect((await parent.stats()).folds).toBe(0);
  });

  it("verifies each range in a chain before allowing a repeated result", async () => {
    await submit();
    const command = "cat file.ts | head -20 && sed -n '31,60p' file.ts && cat other.ts";
    const rows = body.split(/(?<=\n)/u);
    const bytes = [...rows.slice(0, 20), ...rows.slice(30), other].join("");
    expect(await result(app, command, body)).toBeUndefined();
    expect(await result(app, command, bytes)).toBeUndefined();
    expect((await result(app, command, bytes))?.decision).toBe("block");
    expect((await result(app, command + " && cp file.ts temp.ts", bytes))).toBeUndefined();
    expect((await parent.stats()).auto).toMatchObject({ folds: 1, commands: 4,
      reasons: { read_unverified: 1, read_baseline: 1, unsupported_compound: 1 } });
  });

  it("checks tracking and exact concatenated bytes of every file before seeding a compound read", async () => {
    await submit();
    const command = "cat app/file.ts && cat app/other.ts";
    for (let i = 0; i < 2; i++) {
      expect(await result(app, "cat untracked.ts")).toBeUndefined();
      expect(await result(workspace, "cat app/untracked.ts && cat app/other.ts", body + other)).toBeUndefined();
      expect(await result(workspace, command, other + body)).toBeUndefined();
    }
    expect(await result(workspace, command, body + other)).toBeUndefined();
    expect((await result(workspace, command, body + other))?.decision).toBe("block");
    expect(await parent.stats()).toMatchObject({ commands: 8, duplicate: { folds: 1 },
      auto: { reasons: { read_unverified: 6, read_baseline: 1 } } });
    expect((await child.stats()).commands).toBe(0);
  });

  it("reuses a listing pipeline only when all returned bytes still match", async () => {
    await submit();
    const command = "ls -1 | head -n 40";
    const listing = Array.from({ length: 40 }, (_, i) => "example-widget-" + i + ".ts\n").join("");
    expect(await result(app, command, listing)).toBeUndefined();
    const again = await result(app, command, listing);
    expect(again?.reason).toContain("NIX-IR identical output");
    expect(restoreRead(listing, again!.reason!)).toBe(listing);
    const changed = listing.replace("widget-5", "button-5");
    expect(await result(app, command, changed)).toBeUndefined();
    expect(await parent.stats()).toMatchObject({ commands: 3, duplicate: { folds: 1 }, changed: { folds: 0 } });
    expect((await child.stats()).commands).toBe(0);
  });
});
