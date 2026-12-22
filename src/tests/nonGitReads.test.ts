import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, lookup, registerRoot, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { observeRead, restoreRead } from "../optimize/fileReads.js";
import { focus, trackedText } from "../optimize/focus.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, Project } from "../optimize/project.js";

const ids = { session_id: "isolated-session", turn_id: "initial-turn" };
const folder = "문서 묶음";
const path = folder + "/작업 목록.txt";
const rows = Array.from({ length: 90 }, (_, i) => "작업 목록 항목 " + i + " / example " + i + "\r\n");
const original = rows.join("");
const cat = "cat '" + path + "'";
let base: string, root: string, cwd: string, file: string, project: Project;

const submit = (extra = {}) => submitted(root, { cwd, ...ids, ...extra,
  hook_event_name: "UserPromptSubmit", prompt: "Check the edits." });
const result = (command = cat, tool_response: unknown = original, extra = {}) => ({
  cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response, ...extra,
});
const read = (command = cat, output = original, extra = {}) => lifecycle(root, "result", result(command, output, extra));
const inspect = (command = cat, output: unknown = original) => observeRead(result(command, output), cwd);

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-flat-")));
  root = join(base, "state");
  cwd = join(base, "프로젝트 예제");
  file = join(cwd, path);
  await mkdir(join(cwd, folder), { recursive: true, mode: 0o755 });
  await writeFile(file, original, { mode: 0o644 });
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  project = new Project(root, (await active(root, cwd))!);
});

afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("verified non-Git rereads", () => {
  it("reuses an exact nested read, restores edits and stores fingerprints only", async () => {
    const child = join(cwd, folder);
    const identity = await lookup(root, child);
    expect(identity?.directory).toBe(child);
    expect(await read()).toBeUndefined();
    await submit();
    expect(await read()).toBeUndefined();
    const copy = await read('/bin/cat "' + file + '"');
    expect(copy?.decision).toBe("block");
    expect(copy?.reason).toContain("file duplicate '" + path + "'");
    expect(copy?.reason).not.toContain(cwd);
    expect(restoreRead(original, copy!.reason!)).toBe(original);
    const changed = original.replace(rows[50], "변경된 항목\r\n");
    await writeFile(file, changed);
    const patch = await read(cat, changed);
    expect(patch?.reason).toContain("file changed");
    expect(restoreRead(original, patch!.reason!)).toBe(changed);
    const next = { turn_id: "next-turn" };
    await submit(next);
    expect(await read(cat, changed, next)).toBeUndefined();
    expect(await project.stats()).toMatchObject({ duplicate: { folds: 1 }, changed: { folds: 1 },
      auto: { commands: 4, reasons: { read_baseline: 2 } } });
    expect(await lookup(root, child)).toEqual(identity);
    expect(await readdir(cwd)).toEqual([folder]);
    const state = join(root, ".v2");
    const names = (await readdir(state)).filter(f => f.endsWith(".json"));
    expect(names).toHaveLength(1);
    const stored = await readFile(join(state, names[0]), "utf8");
    for (const s of [cwd, folder, path, "작업 목록", "변경된 항목", ids.turn_id, ids.session_id]) {
      expect(stored).not.toContain(s);
    }
  });

  it("matches only exact suffix coordinates and keeps the original-output escape", async () => {
    await submit();
    const suffix = rows.slice(15).join("");
    expect(await read("tail -n 75 '" + path + "'", suffix)).toBeUndefined();
    for (const command of ["tail -n +16", "sed -n '16,$p'"]) {
      const answer = await read(command + " '" + path + "'", suffix);
      expect(answer?.reason).toContain("sed -n -e '16,$p'");
      expect(restoreRead(suffix, answer!.reason!)).toBe(suffix);
    }
    expect(await inspect("tail -n 74 '" + path + "'", suffix)).toEqual({ reason: "read_unverified" });
    expect(await inspect("sed -n -e '16,$p' '" + path + "'", suffix)).toBeUndefined();
    expect(await inspect("cat -- '" + path + "'")).toBeUndefined();
  });

  it("keeps prefetch and focus Git-only and cannot seed from wrong bytes or missing bindings", async () => {
    const name = "example.py";
    await writeFile(join(cwd, name), original);
    expect(await inspect("cat " + name)).toHaveProperty("key");
    await expect(trackedText(cwd, name, cwd)).rejects.toThrow();
    await expect(focus(cwd, { files: [{ path: name }] }, cwd)).rejects.toThrow();
    expect(await observeRead(result())).toEqual({ reason: "read_unverified" });
    await submit();
    expect(await read(cat, original.trimEnd())).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect((await read())?.decision).toBe("block");
    expect((await project.stats()).auto.reasons).toEqual({ read_unverified: 1, read_baseline: 1 });
  });

  it.each(["exclude", "root", "repository"])("honors a nested %s boundary even after seeding", async kind => {
    await submit();
    expect(await read()).toBeUndefined();
    const nested = join(cwd, folder);
    if (kind === "exclude") await disable(root, nested);
    else if (kind === "root") await registerRoot(root, nested);
    else await mkdir(join(nested, ".git"));
    expect(await read()).toBeUndefined();
    expect((await project.stats()).auto).toMatchObject({ folds: 0, reasons: { read_unverified: 1 } });
  });

  it("never treats broken Git metadata or bare repositories as plain folders", async () => {
    const skip = { reason: "read_unverified" };
    const marker = join(base, ".git");
    await writeFile(marker, "gitdir: absent\n");
    expect(await inspect()).toEqual(skip);
    await rm(marker);
    await symlink(join(base, "missing"), marker);
    expect(await inspect()).toEqual(skip);
    await rm(marker);
    await mkdir(join(base, "objects"));
    await writeFile(join(base, "HEAD"), "ref: refs/heads/main\n");
    expect(await inspect()).toEqual(skip);
  });

  it("rejects aliases outside the workspace, links, shared writable paths and hidden secrets", async () => {
    const other = join(base, "elsewhere.md");
    await writeFile(other, original);
    for (const name of [other, cwd + "/../elsewhere.md", cwd + "-other/doc.txt", ".env.txt",
      "secrets.json", "id_ed25519.txt", "credentials.md", "비밀번호.txt", "a.txt;true"]) {
      expect(await inspect("cat '" + name + "'")).toBeUndefined();
    }
    const skip = { reason: "read_unverified" };
    await symlink(other, join(cwd, "link.md"));
    expect(await inspect("cat link.md")).toEqual(skip);
    await symlink(join(cwd, folder), join(cwd, "alias"));
    expect(await inspect("cat 'alias/작업 목록.txt'")).toEqual(skip);
    await link(other, join(cwd, "hard.md"));
    expect(await inspect("cat hard.md")).toEqual(skip);
    await chmod(file, 0o666);
    expect(await inspect()).toEqual(skip);
    await chmod(file, 0o644);
    await chmod(join(cwd, folder), 0o777);
    expect(await inspect()).toEqual(skip);
    await chmod(join(cwd, folder), 0o755);
    for (const extra of ["PASSWORD=<redacted>", "\0binary", "x".repeat(192 * 1024)]) {
      await writeFile(file, original + extra);
      expect(await inspect("head -n 90 '" + path + "'")).toEqual(skip);
    }
  });
});
