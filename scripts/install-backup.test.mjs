import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createBackup, openBackup } from "./install-backup.mjs";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nix-backup-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const codexHome = join(root, "codex");
  const options = { home, codexHome };
  const bindings = join(home, ".nix-ir/.bindings");
  const cache = join(codexHome, "plugins/cache/personal/nix-ir-local");
  return {
    options, cache, bindings,
    personal: join(home, "plugins/nix-ir-local"),
    catalog: join(home, ".agents/plugins/marketplace.json"),
    config: join(codexHome, "config.toml"),
    app: join(home, "Applications/NIX-IR Composer.app"),
  };
}

async function put(path, data, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, data, { mode });
}
const text = file => readFile(file, "utf8");
const absent = path => assert.rejects(lstat(path), { code: "ENOENT" });

test("backs up before a failed upgrade and restores only the managed payloads and flags", async t => {
  const { options, cache, bindings, personal, catalog, config, app } = await fixture(t);
  const old = join(cache, "1.0.0/old.cjs");
  const recent = join(cache, "3.0.0/new.cjs");
  const entry = join(personal, "plugin.json");
  const executable = join(app, "Contents/MacOS/NixComposer");
  const signature = join(app, "Contents/_CodeSignature/CodeResources");
  const switchFile = join(bindings, "all.json");
  const original = [entry, old, catalog, config, signature, switchFile];
  for (const file of original) await put(file, "prior");
  await put(executable, "signed", 0o755);
  // Test a known original mode even when the caller uses umask 077.
  await chmod(executable, 0o755);
  const others = [join(bindings, "project-a.json"), join(bindings, "project-a.label"),
    join(options.home, ".nix-ir/.phrases/project-a.json"), join(options.home, ".nix-ir/.v2/project-a.json"),
    join(options.codexHome, "plugins/cache/personal/other/manifest.json"), join(options.home, "plugins/other/a")];
  for (const file of others) await put(file, "before");

  const b = await createBackup(options);
  assert.ok(b.existed("plugin") && b.existed("bindings") && b.existed("all") && !b.existed("optimize"));
  for (const path of [dirname(b.dir), b.dir, join(b.dir, "manifest.json")]) {
    assert.equal((await lstat(path)).mode & 0o077, 0);
  }
  assert.equal(await b.track("composer", async () => {
    await rm(app, { recursive: true });
    await put(executable, "new", 0o700);
    return "installed";
  }), "installed");
  await b.track("flags", async () => {
    await rm(switchFile);
    await put(join(bindings, "optimize.json"), "true");
  });
  await assert.rejects(b.track("plugin", async () => {
    await rm(cache, { recursive: true });
    for (const file of [recent, config, catalog, entry]) await put(file, "partial");
    throw Error("plugin installation failed");
  }), /plugin installation failed/);
  for (const file of others) await put(file, "user edit");
  const resumed = await openBackup(b.id, options);
  const result = await resumed.rollback();
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.restored.sort(), ["all", "cache", "composer", "config", "marketplace", "optimize", "plugin"]);
  for (const file of original) assert.equal(await text(file), "prior");
  for (const file of others) assert.equal(await text(file), "user edit");
  assert.equal(await text(executable), "signed");
  assert.equal((await lstat(executable)).mode & 0o777, 0o755);
  await absent(recent);
  await absent(join(bindings, "optimize.json"));
  assert.deepEqual(await resumed.rollback(), { restored: [], conflicts: [] });
});

test("first install rollback removes new targets and does not leave a new empty registry", async t => {
  const { options, config, catalog, bindings, personal, cache, app } = await fixture(t);
  const b = await createBackup(options);
  assert.equal(b.existed("bindings"), false);
  assert.equal(b.existed("composer"), false);
  await b.track("plugin", async () => {
    for (const path of [config, catalog, join(personal, "plugin.json"), join(cache, "file")]) await put(path, "new");
  });
  await b.track("flags", () => put(join(bindings, "composer.json"), "true"));
  await b.track("composer", () => put(join(app, "Contents/Info.plist"), "new"));
  assert.deepEqual((await b.rollback()).conflicts, []);
  for (const path of [config, catalog, bindings, personal, cache, app]) await absent(path);
});

test("independent changes before install or after a checkpoint are never overwritten", async t => {
  const { options, config, catalog, bindings } = await fixture(t);
  await put(config, "before");
  const b = await createBackup(options);
  await put(config, "changed while building");
  await assert.rejects(b.track("plugin", () => assert.fail("unexpected callback")), /Changed before install/);
  const second = await createBackup(options);
  await second.track("plugin", async () => { await put(config, "installed"); await put(catalog, "added"); });
  await second.track("flags", () => put(join(bindings, "compress.json"), "true"));
  await put(config, "user edit after installation");
  await put(join(bindings, "project-a.json"), "false");
  assert.deepEqual((await second.rollback()).conflicts, ["config"]);
  assert.equal(await text(config), "user edit after installation");
  assert.equal(await text(join(bindings, "project-a.json")), "false");
  await absent(catalog);
});

test("rejects unrelated roots, unsafe IDs, private backup corruption and non-private stores", async t => {
  const { options, config } = await fixture(t);
  await put(config, "settings");
  const b = await createBackup(options);
  await assert.rejects(openBackup("../other", options), /Invalid backup id/);
  await assert.rejects(openBackup(b.id, { home: options.home }), /different installation/);
  await b.track("plugin", () => put(config, "installed"));
  await put(join(b.dir, "config"), "corrupt");
  assert.deepEqual((await b.rollback()).conflicts, ["config"]);
  assert.equal(await text(config), "installed");
  await chmod(dirname(b.dir), 0o755);
  await assert.rejects(openBackup(b.id, options), /private/);
});

test("refuses symbolic or hard links and never follows a link added during installation", async t => {
  const { options, config, personal, catalog } = await fixture(t);
  const outside = join(options.home, "unrelated");
  await put(outside, "unrelated");
  await mkdir(dirname(config), { recursive: true });
  await symlink(outside, config);
  await assert.rejects(createBackup(options), /Unsafe installation file/);
  await rm(config);
  await link(outside, config);
  await assert.rejects(createBackup(options), /Unsafe installation file/);
  await rm(config);
  await symlink(options.codexHome, dirname(personal));
  await assert.rejects(createBackup(options), /symlink/);
  await rm(dirname(personal));
  await put(config, "prior");
  const b = await createBackup(options);
  await assert.rejects(b.track("plugin", async () => {
    await put(config, "installed");
    await mkdir(dirname(catalog), { recursive: true });
    await symlink(outside, catalog);
  }), /Unsafe post-install paths/);
  assert.deepEqual(await b.rollback(), { restored: ["config"], conflicts: ["marketplace"] });
  assert.equal(await text(config), "prior");
  assert.equal(await text(outside), "unrelated");
});
