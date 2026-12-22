import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { install } from "./install-local.mjs";
import { createBackup, openBackup } from "./install-backup.mjs";

async function fixture(t, existing = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "setup-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".codex/config.toml");
  const folder = join(home, ".nix-ir/.bindings");
  const flag = join(folder, "all.json");
  const plugin = join(home, "plugins/nix-ir-local");
  const binary = join(home, "Applications/NIX-IR Composer.app");
  await mkdir(join(home, ".codex"));
  await writeFile(config, "# custom user config");
  if (existing) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "project-a.json"), "false");
    await writeFile(join(folder, "no-v3.json"), "true");
  }
  const backup = await createBackup({ home });
  const state = { phase: "new", fresh: !backup.existed("bindings") };
  const calls = [];
  let pluginReady = existing, running = existing, appReady = existing;
  const ops = {
    prepare() { calls.push("prepare"); },
    pluginReady: () => pluginReady, appReady: () => appReady, running: () => running,
    async installPlugin() {
      calls.push("plugin");
      await mkdir(plugin, { recursive: true });
      await writeFile(config, "# custom user config\n# managed");
      pluginReady = true;
    },
    async installApp() { calls.push("app"); await mkdir(binary, { recursive: true }); appReady = true; },
    async enableFresh() {
      calls.push("flags");
      await mkdir(folder, { recursive: true });
      await writeFile(flag, "true");
    },
    start() { calls.push("start"); running = true; },
    stop() { calls.push("stop"); running = false; },
    trusted: () => true, status: () => "active",
    verifyPlugin() { calls.push("verifyPlugin"); }, verifyApp() { calls.push("verifyApp"); },
    stats() { calls.push("stats"); return { modelCalls: 0 }; },
  };
  return { home, ops, backup, state, calls, config, folder, plugin, binary, flag };
}

test("review and OS access checkpoints resume without rebuilding, reinstalling or granting trust", async t => {
  const { home, ops, backup, state, calls } = await fixture(t);
  const resume = async () => install(await openBackup(backup.id, { home }),
    JSON.parse(await readFile(join(backup.dir, "state.json"), "utf8")), ops);
  ops.trusted = () => false;
  assert.equal((await install(backup, state, ops)).phase, "hooks");
  assert.deepEqual(calls, ["prepare", "plugin"]);
  ops.trusted = () => true;
  ops.status = () => "access";
  assert.equal((await resume()).phase, "access");
  assert.equal((await resume()).status, "waiting");
  assert.deepEqual(calls, ["prepare", "plugin", "app", "flags", "start"]);
  ops.status = () => "active";
  const final = await resume();
  assert.equal(final.status, "verified");
  assert.equal(final.stats.modelCalls, 0);
  assert.deepEqual(calls.slice(5), ["verifyPlugin", "verifyApp", "stats"]);
});

test("repeat install preserves disabled settings and skips matching components", async t => {
  const { ops, backup, state, calls, folder, flag } = await fixture(t, true);
  for (let i = 0; i < 2; i++) {
    assert.equal((await install(backup, { ...state }, ops)).settings, "preserved");
    assert.equal(await readFile(join(folder, "project-a.json"), "utf8"), "false");
    assert.equal(await readFile(join(folder, "no-v3.json"), "utf8"), "true");
    await assert.rejects(readFile(flag), { code: "ENOENT" });
  }
  assert.deepEqual(calls, Array(2).fill(["prepare", "verifyPlugin", "verifyApp", "stats"]).flat());
});

for (const failure of ["prepare", "installPlugin", "installApp", "enableFresh", "verifyPlugin", "verifyApp", "stats"]) {
  test("rolls back managed changes on failure at " + failure, async t => {
    const { ops, backup, state, config, plugin, binary, flag } = await fixture(t);
    const action = ops[failure];
    ops[failure] = async () => { await action(); throw Error("fixture-error"); };
    const result = await install(backup, state, ops);
    assert.equal(result.status, "failed");
    assert.equal(result.cause, "fixture-error");
    assert.deepEqual(result.rollback.conflicts, []);
    assert.equal(await readFile(config, "utf8"), "# custom user config");
    assert.equal(ops.running(), false);
    for (const path of [plugin, binary, flag]) await assert.rejects(readFile(path), { code: "ENOENT" });
  });
}
