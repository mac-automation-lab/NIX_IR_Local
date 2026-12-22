import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allEnabled, disable, enable, lookup, registerRoot, reset, setAll } from "../auto/bindings.js";
import { createTextStore } from "../host/textStore.js";
import { invoke } from "../host/tools.js";

describe("private per-directory activation", () => {
  let temp: string;
  let root: string;
  let repo: string;
  let nested: string;
  let registry: string;

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-bind-")));
    root = join(temp, "data");
    registry = join(root, ".bindings");
    repo = join(temp, "작업 폴더");
    nested = join(repo, "src");
    await mkdir(nested, { recursive: true });
    await mkdir(join(repo, ".git"));
    const store = createTextStore(root);
    for (const project of ["one", "two"]) {
      await store.save(project, 0, { rev: 1, spec: { ui: { type: "txt", value: project } } });
    }
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it("stores only the slug privately, resolves directory aliases and picks the closest binding", async () => {
    const alias = join(temp, "alias");
    await symlink(repo, alias);
    const binding = await enable(root, alias, "one");
    expect(binding).toEqual({ directory: repo, project: "one" });
    expect(await lookup(root, join(alias, "src"))).toEqual(binding);
    expect(await lookup(root, temp)).toBeUndefined();
    const files = await readdir(registry);
    expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
    const path = join(registry, files[0]);
    expect(await readFile(path, "utf8")).toBe('{"p":"one"}');
    expect((await stat(registry)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await disable(root, nested)).toBe(false);
    const closer = await enable(root, nested, "two");
    expect(await lookup(root, nested)).toEqual(closer);
    expect(await disable(root, nested)).toBe(true);
    expect(await lookup(root, nested)).toEqual(binding);
    expect(await disable(root, alias)).toBe(true);
    expect(await lookup(root, nested)).toBeUndefined();
  });

  it.each(["repository", "worktree"])("stops at a nested %s while allowing an explicit child binding", async kind => {
    await enable(root, repo, "one");
    const marker = join(nested, ".git");
    if (kind === "repository") await mkdir(marker);
    else await writeFile(marker, "gitdir: ../../.git/worktrees/test");
    const leaf = join(nested, "app");
    await mkdir(leaf);
    expect(await lookup(root, nested)).toBeUndefined();
    expect(await lookup(root, leaf)).toBeUndefined();
    const child = await enable(root, nested, "two");
    expect(await lookup(root, leaf)).toEqual(child);
    expect(await disable(root, nested)).toBe(true);
    expect(await lookup(root, leaf)).toBeUndefined();
  });

  it("ignores checkout-controlled settings and does not write files on lookup", async () => {
    const attacker = join(repo, ".nix-ir", ".bindings");
    await mkdir(attacker, { recursive: true });
    await writeFile(join(repo, ".nix-ir.json"), '{"project":"one"}');
    await enable(root, repo, "one");
    const [name] = await readdir(registry);
    await writeFile(join(attacker, name), '{"p":"two"}');
    await disable(root, repo);
    expect(await lookup(root, nested)).toBeUndefined();
    const absent = join(temp, "absent");
    expect(await lookup(absent, repo)).toBeUndefined();
    expect(await disable(absent, repo)).toBe(false);
    expect(await readdir(temp)).not.toContain("absent");
  });

  it("refuses invalid projects, pending-only projects, file paths, home and filesystem root", async () => {
    await invoke("nix_request", { project: "draft", rev: 0, text: "버튼을 만들어줘" }, createTextStore(root));
    await writeFile(join(root, "broken.json"), "{");
    for (const project of ["missing", "draft", "broken", "../one", "one.json", "a;b"]) {
      await expect(enable(root, repo, project)).rejects.toThrow();
    }
    for (const directory of [homedir(), parse(repo).root, join(root, "one.json")]) {
      await expect(enable(root, directory, "one")).rejects.toThrow("INVALID_DIRECTORY");
    }
    expect(await readdir(root)).not.toContain(".bindings");
  });

  it("never falls back to a parent if the matching private binding is unsafe", async () => {
    await enable(root, nested, "two");
    const [name] = await readdir(registry);
    await enable(root, repo, "one");
    const path = join(registry, name);
    await writeFile(path, '{"p":"../one"}');
    await expect(lookup(root, nested)).rejects.toThrow("INVALID_BINDING");
    await writeFile(path, '{"p":"two"}');
    await chmod(path, 0o644);
    await expect(lookup(root, nested)).rejects.toThrow("INVALID_BINDING");
    await rm(path);
    await symlink(join(root, "two.json"), path);
    await expect(lookup(root, nested)).rejects.toThrow("INVALID_BINDING");
  });

  it("refuses redirected registries and leaves no temporary files after concurrent replacement", async () => {
    await symlink(repo, registry);
    await expect(enable(root, nested, "one")).rejects.toThrow("INVALID_BINDING");
    await expect(lookup(root, nested)).rejects.toThrow("INVALID_BINDING");
    await rm(registry);
    const updates = await Promise.all(["one", "two"].map(name => enable(root, nested, name)));
    expect(updates).toContainEqual(await lookup(root, nested));
    expect(await readdir(registry)).toHaveLength(1);
  });

  it("enables every eligible folder in an empty private store without writing on lookup", async () => {
    const fresh = join(temp, "fresh");
    expect(await allEnabled(fresh)).toBe(false);
    await setAll(fresh, false);
    expect(await readdir(temp)).not.toContain("fresh");
    await setAll(fresh, true);
    expect(await allEnabled(fresh)).toBe(true);
    const original = await lookup(fresh, nested);
    expect(original).toEqual({ directory: repo, project: expect.stringMatching(/^auto-[a-f0-9]{32}$/), automatic: true });
    const alias = join(temp, "mirror");
    await symlink(repo, alias);
    expect(await lookup(fresh, alias)).toEqual(original);
    const other = join(temp, "independent");
    await mkdir(other);
    expect(await lookup(fresh, other)).toMatchObject({ directory: other, automatic: true });
    expect((await lookup(fresh, other))?.project).not.toBe(original?.project);
    expect(await lookup(fresh, homedir())).toBeUndefined();
    expect(await lookup(fresh, parse(temp).root)).toBeUndefined();
    expect(await readdir(fresh)).toEqual([".bindings"]);
    expect(await readdir(join(fresh, ".bindings"))).toEqual(["all.json"]);
    await setAll(fresh, false);
    expect(await allEnabled(fresh)).toBe(false);
    expect(await lookup(fresh, nested)).toBeUndefined();
  });

  it.each(["repository", "worktree", "registered"])("never inherits past a nested %s in all-project mode", async kind => {
    await setAll(root, true);
    const outer = await enable(root, repo, "one");
    expect(await lookup(root, nested)).toEqual(outer);
    const child = join(nested, "child");
    await mkdir(child);
    if (kind === "repository") await mkdir(join(nested, ".git"));
    if (kind === "worktree") await writeFile(join(nested, ".git"), "gitdir: ../../.git/worktrees/test");
    if (kind === "registered") await registerRoot(root, nested);
    const inferred = await lookup(root, child);
    expect(inferred).toMatchObject({ directory: nested, automatic: true });
    const manual = await enable(root, nested, "two");
    await registerRoot(root, nested);
    expect(await lookup(root, child)).toEqual(manual);
    expect(await reset(root, nested)).toBe(true);
    expect(await lookup(root, child)).toEqual(inferred);
    await setAll(root, false);
    expect(await lookup(root, child)).toBeUndefined();
    expect(await lookup(root, repo)).toEqual(outer);
  });

  it("uses the exact non-Git folder until a private project boundary is registered", async () => {
    const workspace = join(temp, "standalone");
    const child = join(workspace, "child");
    await mkdir(child, { recursive: true });
    await setAll(root, true);
    const automatic = await lookup(root, workspace);
    expect((await lookup(root, child))?.directory).toBe(child);
    await registerRoot(root, workspace);
    expect(await lookup(root, child)).toEqual(automatic);
    const names = await readdir(registry);
    expect(names).toHaveLength(2);
    for (const name of names) {
      expect(name).not.toContain("standalone");
      expect(await readFile(join(registry, name), "utf8")).toBe("true");
      expect((await stat(join(registry, name))).mode & 0o777).toBe(0o600);
    }
  });

  it("keeps opt-outs across global toggles until manual activation or reset", async () => {
    await setAll(root, true);
    const automatic = await lookup(root, repo);
    expect(await disable(root, repo)).toBe(true);
    expect(await disable(root, repo)).toBe(false);
    expect(await lookup(root, nested)).toBeUndefined();
    await setAll(root, false);
    await setAll(root, true);
    expect(await lookup(root, nested)).toBeUndefined();
    const restored = await enable(root, repo, "one");
    expect(await lookup(root, nested)).toEqual(restored);
    expect(await disable(root, nested)).toBe(true);
    expect(await lookup(root, nested)).toBeUndefined();
    expect(await lookup(root, repo)).toEqual(restored);
    expect(await reset(root, nested)).toBe(true);
    expect(await lookup(root, nested)).toEqual(restored);
    expect(await disable(root, repo)).toBe(true);
    expect(await reset(root, repo)).toBe(true);
    expect(await reset(root, repo)).toBe(false);
    expect(await lookup(root, nested)).toEqual(automatic);
  });

  it("rejects forged global settings and unsafe root markers", async () => {
    const redirected = join(temp, "redirected");
    await symlink(repo, redirected);
    await expect(setAll(redirected + "/", true)).rejects.toThrow("INVALID_BINDING");
    expect(await readdir(repo)).not.toContain(".bindings");
    await setAll(root, true);
    for (const directory of [homedir(), parse(repo).root]) {
      await expect(registerRoot(root, directory)).rejects.toThrow("INVALID_DIRECTORY");
    }
    const global = join(registry, "all.json");
    await rm(global);
    await symlink(join(root, "one.json"), global);
    await expect(allEnabled(root)).rejects.toThrow("INVALID_BINDING");
    await expect(lookup(root, repo)).rejects.toThrow("INVALID_BINDING");
    await setAll(root, true);
    await registerRoot(root, nested);
    const marker = (await readdir(registry)).find(name => name.endsWith(".root"))!;
    await chmod(join(registry, marker), 0o644);
    await expect(lookup(root, nested)).rejects.toThrow("INVALID_BINDING");
  });
});
