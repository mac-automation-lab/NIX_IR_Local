import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { automatic, composerState, install } from "./install-local.mjs";
import { withSetupLock } from "./install-approvals.mjs";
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
    refreshHooks() { calls.push("refreshHooks"); return { status: "reloaded" }; },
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
  assert.ok(!("hookRefresh" in final));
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

function approvalRun(f) {
  let clock = 0;
  const shown = [];
  f.state.auto = true;
  const ctx = {
    pointer: join(f.home, ".approval-id"), ops: f.ops, timeout: 20000,
    now: () => clock, sleep: async ms => { clock += ms; },
    report: ({ phase }) => shown.push(phase),
  };
  return { ctx, shown, run: () => automatic(f.backup, f.state, ctx) };
}

test("one brew setup waits for both external approvals and verifies once without repeating writes", async t => {
  const f = await fixture(t);
  const { shown, run } = approvalRun(f);
  let trustChecks = 0, statusChecks = 0;
  f.ops.trusted = () => ++trustChecks >= 3;
  f.ops.status = () => ++statusChecks >= 4 ? "active" : "access";
  const result = await run();
  assert.equal(result.status, "verified");
  assert.equal(result.stats.modelCalls, 0);
  assert.equal(result.hookRefresh, "reloaded");
  assert.match(result.next, /UserPromptSubmit/);
  assert.deepEqual(shown, ["hooks", "access"]);
  assert.deepEqual(f.calls, ["prepare", "plugin", "app", "flags", "start", "verifyPlugin", "verifyApp", "stats", "refreshHooks"]);
  assert.equal((await readFile(f.config, "utf8")), "# custom user config\n# managed");
});

test("unchanged plugin skips automatic refresh", async t => {
  const f = await fixture(t, true);
  const result = await approvalRun(f).run();
  assert.equal(result.status, "verified");
  assert.ok(!("hookRefresh" in result));
  assert.ok(!f.calls.includes("refreshHooks"));
});

test("automatic update refreshes only after a saved trust checkpoint passes and preserves settings", async t => {
  const f = await fixture(t, true);
  const { ctx, run } = approvalRun(f);
  f.ops.pluginReady = () => f.calls.includes("plugin");
  f.ops.trusted = () => false;
  const wait = await run();
  assert.equal(wait.phase, "hooks");
  assert.equal(wait.timedOut, true);
  assert.deepEqual(f.calls, ["prepare", "plugin"]);
  const reopened = await openBackup(f.backup.id, { home: f.home });
  const saved = JSON.parse(await readFile(join(reopened.dir, "state.json"), "utf8"));
  f.ops.trusted = () => true;
  const result = await automatic(reopened, saved, ctx);
  assert.equal(result.status, "verified");
  assert.equal(result.settings, "preserved");
  assert.equal(result.hookRefresh, "reloaded");
  assert.deepEqual(f.calls, ["prepare", "plugin", "verifyPlugin", "verifyApp", "stats", "refreshHooks"]);
  assert.equal(await readFile(join(f.folder, "project-a.json"), "utf8"), "false");
  assert.equal(await readFile(join(f.folder, "no-v3.json"), "utf8"), "true");
  await assert.rejects(readFile(f.flag), { code: "ENOENT" });
});

for (const [status, expected] of [["no-loaded-threads", "no-loaded-threads"], ["already-current", "already-current"],
  ["private-error", "unavailable"], [null, "unavailable"]]) {
  test("automatic refresh is best effort and only reports safe values for " + status, async t => {
    const f = await fixture(t);
    f.ops.refreshHooks = async () => {
      if (!status) throw Error("private-error");
      return { status, detail: "private-error" };
    };
    const result = await approvalRun(f).run();
    assert.equal(result.status, "verified");
    assert.equal(result.hookRefresh, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-error/);
  });
}

test("timed out approval keeps a matching checkpoint and resumes the same backup", async t => {
  const f = await fixture(t);
  const { ctx, run } = approvalRun(f);
  f.ops.status = () => "access";
  const wait = await run();
  assert.equal(wait.status, "waiting");
  assert.equal(wait.timedOut, true);
  assert.equal(wait.phase, "access");
  const id = await readFile(ctx.pointer, "utf8");
  assert.equal(id, f.backup.id);
  assert.ok(!f.calls.includes("stats"));
  f.ops.status = () => "active";
  const reopened = await openBackup(id, { home: f.home });
  const saved = JSON.parse(await readFile(join(reopened.dir, "state.json"), "utf8"));
  assert.equal((await automatic(reopened, saved, ctx)).status, "verified");
  assert.equal(f.calls.filter(c => c === "prepare" || c === "app").length, 2);
  await assert.rejects(readFile(ctx.pointer), {code:"ENOENT"});
});

test("missing trust after plugin verification prevents refresh and does not report success", async t => {
  const f = await fixture(t);
  const { run } = approvalRun(f);
  f.ops.trusted = () => !f.calls.includes("verifyApp");
  const result = await run();
  assert.equal(result.phase, "hooks");
  assert.equal(result.timedOut, true);
  assert.ok(!f.calls.includes("stats"));
  assert.ok(!f.calls.includes("refreshHooks"));
});

test("automatic setup stops when the checkpoint changes, including rollback", async t => {
  const f = await fixture(t);
  const { run, ctx } = approvalRun(f);
  f.ops.trusted = () => false;
  ctx.sleep = () => writeFile(join(f.backup.dir,"state.json"), JSON.stringify({phase:"restored"}));
  assert.equal((await run()).status, "interrupted");
  assert.deepEqual(f.calls, ["prepare", "plugin"]);
});

test("changed app during approval aborts and rolls back the installer", async t => {
  const f = await fixture(t);
  const { ctx, run } = approvalRun(f);
  f.ops.status = () => "access";
  ctx.sleep = async () => { f.ops.appReady = () => false; };
  const result = await run();
  assert.equal(result.status, "failed");
  assert.equal(result.step, "verify-composer-source");
  assert.equal(await readFile(f.config,"utf8"), "# custom user config");
  assert.ok(!f.calls.includes("stats"));
});

test("one setup lock excludes concurrent installs and releases on errors", async t => {
  const f = await fixture(t);
  const path = join(f.home, ".lock");
  await withSetupLock(path, async () => {
    await assert.rejects(withSetupLock(path, () => assert.fail()), /진행 중/);
  });
  await assert.rejects(withSetupLock(path, async () => {throw Error("fixture");}), /fixture/);
  assert.equal(await withSetupLock(path, async () => "ok"), "ok");
});

test("access status is never inferred from the paused shortcut or a timeout", () => {
  assert.equal(composerState("NIX-IR Composer · 작동 중지 · 일시 정지"), undefined);
  assert.equal(composerState("NIX-IR Composer · 시간 초과 · 일시 정지 후 재개하세요"), undefined);
  assert.equal(composerState("실행 중 · 메뉴 막대의 해골 아이콘에서 상태 확인"), "access");
  assert.equal(composerState("NIX-IR Composer · 손쉬운 사용 권한 필요"), "access");
  assert.equal(composerState("NIX-IR Composer · 일시 정지 · ⌃⌥⌘P"), "paused");
  assert.equal(composerState("NIX-IR Composer · Codex 작성란에서 작동 중"), "active");
});
