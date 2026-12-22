import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, registerRoot, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, Project, turnKey } from "../optimize/project.js";
import { batch, targets, workingSet } from "../optimize/workingSet.js";

const css = [
  ".heading { margin: 10px; }",
  ".heading-extra { margin: 44px; }",
  "@media screen {",
  "  @container box (min-width: 360px) {",
  "    .pager button { width: 32px; }",
  "    .pager-item { display: none; }",
  "  }",
  "}",
].join("\n") + "\n";
const js = [
  "export function computePages(items) {",
  "  return Math.ceil(items / 8);",
  "}",
  "const unrelated = 41;",
  "const visible = 42;",
  "const padding = 10;",
  "const top = 12;",
  "const gap = 16;",
  "const height = 32;",
  "const width = 40;",
  "const bottom = 15;",
  "const active = computePages(17);",
].join("\n") + "\n";
const styleTask = "app/src/card.module.css의 .heading 과 .pager 버튼 크기를 수정해줘";
const jsTask = "Update computePages in app/src/page.js";
const session = "nested-read-test";
let base: string, cwd: string, app: string, root: string, project: Project;

async function request(prompt: string, turn_id = "first", session_id = session) {
  const event = { cwd, session_id, turn_id, hook_event_name: "UserPromptSubmit", prompt };
  await submitted(root, event);
  return (await workingSet(root, event))?.hookSpecificOutput.additionalContext;
}

async function settle() {
  const key = turnKey({ session_id: session, turn_id: "first" })!;
  await project.rememberModel(key, {
    at: Date.now(), total: 3000, input: 2800, cached: 2000, uncached: 800, output: 200, responses: 2,
  });
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-v34-")));
  cwd = join(base, "workspace");
  app = join(cwd, "app");
  root = join(base, "state");
  await mkdir(join(app, "src"), { recursive: true, mode: 0o700 });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", [
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args,
  ], { cwd: app, stdio: "ignore", env: {
    HOME: base, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  } });
  git("init", "--quiet", "--template=");
  await writeFile(join(app, "src/card.module.css"), css);
  await writeFile(join(app, "src/page.js"), js);
  git("add", "--", "src/card.module.css", "src/page.js");
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  project = new Project(root, (await active(root, cwd))!);
});

afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("V3.4 working sets from a workspace above a checkout", () => {
  it("selects exact CSS rules and enclosing conditions while skipping command operands", async () => {
    const prompt = styleTask + ". 검증은 node app/check.js";
    expect(targets(prompt)?.files).toEqual([{ path: "app/src/card.module.css", symbols: [".heading", ".pager"] }]);
    const context = await request(prompt);
    expect(context).toContain(".heading { margin: 10px; }");
    expect(context).toContain("@media screen");
    expect(context).toContain("@container box");
    expect(context).toContain(".pager button { width: 32px; }");
    expect(context).not.toMatch(/heading-extra|pager-item|check\.js/u);
    expect(await project.stats()).toMatchObject({ assistance: { requests: 1, files: 1 } });
  });

  it("prefers the JS declaration to unrelated callers and verifies edits in the child checkout", async () => {
    const context = await request(jsTask);
    expect(context).toContain("export function computePages(items)");
    expect(context).toContain("return Math.ceil(items / 8);");
    expect(context).not.toMatch(/unrelated|computePages\(17\)/u);
    await writeFile(join(app, "src/page.js"), js.replace("/ 8", "/ 12"));
    const result = await batch(root, cwd, { mode: "verify", files: [{ path: "app/src/page.js" }] });
    expect(result.files[0]).toMatchObject({ path: "app/src/page.js", syntax: "ok",
      diff: expect.stringContaining("+  return Math.ceil(items / 12);") });
  });

  it("uses explicit line numbers and skips test runner paths even when the test file does not exist", async () => {
    const context = await request("Fix app/src/page.js:8:2 and run vitest run app/spec.test.js");
    expect(context).toContain("@@ 5-11/12 @@");
    expect(context).toContain("const gap = 16;");
    expect(context).not.toMatch(/computePages|spec\.test/u);
    expect(await request("app/src/page.js#L8 확인해줘", "anchor")).toBe(context);
  });

  it.each(["untracked", "excluded", "separate root"])("rejects a child that is %s", async kind => {
    let prompt = styleTask;
    if (kind === "untracked") {
      await writeFile(join(app, "src/local.css"), css);
      prompt = "Review .pager in app/src/card.module.css and app/src/local.css";
    } else if (kind === "excluded") await disable(root, app);
    else await registerRoot(root, app);
    await expect(request(prompt)).rejects.toThrow();
    expect(await project.stats()).not.toHaveProperty("assistance");
  });

  it("honors explicit opt-outs and does not assume a shell command asks for source", async () => {
    for (const [i, prompt] of [
      styleTask + ". 파일 읽지 마세요", "Do not read app/src/page.js. Fix computePages and test",
      jsTask + " with the full source", "Review computePages using node app/src/page.js",
    ].entries()) expect(await request(prompt, String(i))).toBeUndefined();
    expect(await project.stats()).not.toHaveProperty("assistance");
  });

  it("references only a settled same-session excerpt and keeps estimates separate from measured savings", async () => {
    const initial = await request(styleTask);
    expect(initial).toContain(".pager button");
    expect(await request(styleTask, "before-completion")).toBe(initial);
    await settle();
    const reused = await request(styleTask, "after-completion");
    expect(reused).toContain("unchanged");
    expect(reused).not.toContain(".pager button");
    expect(await request(styleTask, "other", "different-session")).toBe(initial);
    const stats = await project.stats();
    expect(stats).toMatchObject({ saved: 0, assistance: { requests: 4, files: 3, reused: 1 } });
    expect(stats.assistance?.omittedTokens).toBeGreaterThan(0);
    const state = join(root, ".v2");
    for (const file of await readdir(state)) {
      if (file.endsWith(".json"))
        expect(await readFile(join(state, file), "utf8")).not.toMatch(/nested-read-test|card\.module|\.pager|\.heading/u);
    }
  });

  it("refreshes when either the selection or any part of the file changes", async () => {
    const initial = await request(styleTask);
    expect(initial).toContain("width: 32px");
    await settle();
    const different = await request("Review .heading in app/src/card.module.css", "partial");
    expect(different).toContain(".heading { margin: 10px; }");
    expect(different).not.toContain(".pager button");
    await writeFile(join(app, "src/card.module.css"), css.replace("44px", "40px"));
    expect(await request(styleTask, "other-rule")).toBe(initial);
    await writeFile(join(app, "src/card.module.css"), css.replace("32px", "28px"));
    expect(await request(styleTask, "selected-rule")).toContain("width: 28px");
  });

  it("expires the original context after ten minutes even with a recent reference", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const initial = await request(jsTask);
      await settle();
      clock.mockReturnValue(start + 599_999);
      expect(await request(jsTask, "recent")).toContain("unchanged");
      await project.rememberModel(turnKey({ session_id: session, turn_id: "recent" })!, {
        at: Date.now(), total: 150, input: 120, cached: 50, uncached: 70, output: 30, responses: 1,
      });
      clock.mockReturnValue(start + 600_000);
      expect(await request(jsTask, "expired")).toBe(initial);
    } finally {
      clock.mockRestore();
    }
  });

  it("drops references on context compaction even when source files have not changed", async () => {
    const initial = await request(jsTask);
    expect(initial).toContain("computePages");
    await settle();
    expect(await request(jsTask, "reuse")).toContain("unchanged");
    await lifecycle(root, "session", { cwd, session_id: session, hook_event_name: "SessionStart", source: "compact" });
    expect(await request(jsTask, "fresh")).toBe(initial);
  });
});
