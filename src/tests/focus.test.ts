import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { focus } from "../optimize/focus.js";

const code = ["// help", "const renderer = 0;", "function render() {", "  return 2;", "}", "render();", "let $id = 2;", ""].join("\n");
const path = "src/app.ts";
let root: string;
let repo: string;

function git(...args: string[]) {
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: repo, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-focus-")));
  repo = join(root, "work tree");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, path), code);
  await writeFile(join(repo, "two words.py"), "print('yo')\r\n");
  git("init", "--quiet");
  git("add", "--", path, "two words.py");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("bounded, read-only project excerpts", () => {
  it("uses repository-relative paths from nested cwd, merges windows and preserves line numbers", async () => {
    const { files } = await focus(join(repo, "src"), { context: 1, files: [
      { path, symbol: "render" }, { path, start: 3, end: 4 }, { path: "two words.py" },
    ] });
    expect(files[0]).toEqual({
      path, matches: 2, lines: 7, omitted: 1, clipped: false,
      text: "2:const renderer = 0;\n3:function render() {\n4:  return 2;\n5:}\n6:render();\n7:let $id = 2;",
    });
    expect(files[1]).toEqual({
      path, text: "3:function render() {\n4:  return 2;", clipped: false, lines: 7, omitted: 5,
    });
    expect(files[2]).toEqual({ path: "two words.py", text: "1:print('yo')", clipped: false, lines: 1, omitted: 0 });
  });

  it("handles literal dollar signs, missing names and empty ranges", async () => {
    const { files } = await focus(repo, { context: 0, files: [
      { path, symbol: "$id" }, { path, symbol: "id" }, { path, start: 8 },
    ] });
    expect(files[0]).toMatchObject({ text: "7:let $id = 2;", matches: 1 });
    expect(files[1]).toMatchObject({ text: "", matches: 0, omitted: 7, clipped: false });
    expect(files[2]).toMatchObject({ text: "", omitted: 7, clipped: false });
  });

  it("respects explicitly bound subprojects in a larger checkout", async () => {
    const sub = join(repo, "src");
    expect((await focus(sub, { files: [{ path, end: 1 }] }, sub)).files[0].text).toBe("1:// help");
    await expect(focus(sub, { files: [{ path: "two words.py" }] }, sub)).rejects.toMatchObject({ code: "FOCUS_UNAVAILABLE" });
  });

  it("supports linked Git worktrees but rejects redirection to an unrelated Git directory", async () => {
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    const linked = join(root, "linked");
    git("worktree", "add", "--quiet", "--detach", linked, "HEAD");
    expect((await focus(linked, { files: [{ path, end: 1 }] })).files[0].text).toBe("1:// help");
    await writeFile(join(linked, ".git"), "gitdir: " + join(repo, ".git") + "\n");
    await expect(focus(linked, { files: [{ path }] })).rejects.toMatchObject({ code: "FOCUS_UNAVAILABLE" });
  });

  it("returns only raw index-to-working-copy diff, without running Git extensions", async () => {
    const changed = code.replace("return 2", "return 42");
    const marker = join(repo, "EXECUTED");
    const trap = join(repo, "trap");
    await writeFile(trap, "#!/bin/sh\ntouch EXECUTED\nexit 1\n", { mode: 0o700 });
    await writeFile(join(repo, path), changed);
    await writeFile(join(repo, ".gitattributes"), "*.ts filter=fixture diff=fixture\n");
    git("config", "filter.fixture.clean", "./trap");
    git("config", "diff.fixture.textconv", "./trap");
    git("config", "diff.external", "./trap");
    git("config", "core.fsmonitor", "./trap");
    const { files } = await focus(repo, { context: 0, files: [{ path, diff: true }, { path: "two words.py", diff: true }] });
    expect(files[0]).toMatchObject({ diff: "index", clipped: false });
    expect(files[0].text).toContain("-  return 2;\n+  return 42;");
    expect(files[0].text).not.toContain("renderer");
    expect(files[1]).toMatchObject({ text: "", clipped: false, lines: 0, omitted: 0 });
    expect(existsSync(marker)).toBe(false);
    expect(await readFile(join(repo, path), "utf8")).toBe(changed);
  });

  it("limits escaped UTF-8 bytes across every returned file and caps lines", async () => {
    await writeFile(join(repo, path), ('한글 " \\\\ \t'.repeat(20) + "\n").repeat(100));
    const reply = await focus(repo, { files: Array(5).fill({ path }) });
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(16 * 1024);
    expect(reply.files.every(row => row.clipped && row.omitted > 0 && row.text.length > 0)).toBe(true);
    await writeFile(join(repo, path), "x\n".repeat(100));
    expect((await focus(repo, { files: [{ path }] })).files[0]).toMatchObject({ lines: 100, clipped: true, omitted: 20 });
  });

  it("reports clipping instead of returning partially sliced code", async () => {
    await writeFile(join(repo, path), "한".repeat(10000));
    const { files } = await focus(repo, { files: [{ path }] });
    expect(files[0]).toMatchObject({ clipped: true, omitted: 1, text: "" });
  });

  it("rejects malformed selectors and paths before opening files", async () => {
    for (const files of [[], Array(6).fill({ path }), [{ path, bad: "flag" }], [{ path, symbol: ".*" }],
      [{ path, symbol: "render", diff: true }], [{ path, start: 2, end: 1 }], [{ path, start: -1 }],
      [{ path, symbol: "foo", end: 1 }], [{ path, end: 4, diff: true }]]) {
      await expect(focus(repo, { files })).rejects.toMatchObject({ code: "INVALID_FOCUS" });
    }
    for (const unsafe of ["../evil.ts", "/evil.ts", ".git/foo.ts", "src//app.ts", "src/../a.ts",
      "a\\b.ts", "config/.env.ts", "secrets.json", "private/key.ts", "a.pem", "a\u0000.ts", ":(glob)*.ts"]) {
      await expect(focus(repo, { files: [{ path: unsafe }] })).rejects.toMatchObject({ code: "INVALID_FOCUS" });
    }
    for (const bad of [{ context: 13 }, { unknown: true }]) {
      await expect(focus(repo, { files: [{ path }], ...bad })).rejects.toMatchObject({ code: "INVALID_FOCUS" });
    }
  });

  it("fails closed on untracked paths, symlink segments, symlink entries and hardlinks", async () => {
    const file = join(repo, path);
    const other = join(repo, "src", "other.ts");
    const blocked = { code: "FOCUS_UNAVAILABLE" };
    await writeFile(other, "not tracked");
    await expect(focus(repo, { files: [{ path }, { path: "src/other.ts" }] })).rejects.toMatchObject(blocked);
    await link(file, join(root, "link"));
    await expect(focus(repo, { files: [{ path }] })).rejects.toMatchObject(blocked);
    await rm(file);
    await symlink(other, file);
    await expect(focus(repo, { files: [{ path }] })).rejects.toMatchObject(blocked);
    git("add", "--", path);
    await rm(file);
    await writeFile(file, "changed");
    await expect(focus(repo, { files: [{ path }] })).rejects.toMatchObject(blocked);
    git("add", "--", path);
    await rename(join(repo, "src"), join(root, "elsewhere"));
    await symlink(join(root, "elsewhere"), join(repo, "src"));
    await expect(focus(repo, { files: [{ path }] })).rejects.toMatchObject(blocked);
    await expect(focus(root, { files: [{ path }] })).rejects.toMatchObject(blocked);
  });

  it("checks the full file and raw index even if private data is outside the excerpt", async () => {
    const file = join(repo, path);
    for (const content of [Buffer.from([0xff, 0xff]), "a".repeat(192 * 1024 + 1), "binary\0data", "visible\nPASSWORD=secretFixture"]) {
      await writeFile(file, content);
      await expect(focus(repo, { files: [{ path, end: 1 }] })).rejects.toMatchObject({ code: "FOCUS_UNAVAILABLE" });
    }
    git("add", "--", path);
    await writeFile(file, "visible\nanother line");
    await expect(focus(repo, { files: [{ path, diff: true }] })).rejects.toMatchObject({ code: "FOCUS_UNAVAILABLE" });
  });
});
