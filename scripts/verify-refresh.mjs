// Offline test. Only a disposable local UNIX socket and synthetic metadata
// are used. No Codex binary, existing installation, account or model required.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { plan, coverage } from "./hook-status.mjs";

const script = fileURLToPath(new URL("./refresh-hooks.mjs", import.meta.url));
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
const root = await realpath(await mkdtemp("/tmp/nix-refresh-"));
const home = join(root, ".codex");
const control = join(home, "app-server-control");
const cache = join(home, "plugins/cache/personal/nix-ir-local");
const plugin = join(cache, version);
const socket = join(root, "private.sock");
const other = join(root, "other");
const config = join(home, "config.toml");
const server = createServer();
const wss = new WebSocketServer({ server });
const current = "sensitive-current-thread", peer = "sensitive-peer-thread";
const marker = "private-fixture";
const write = (path, content) => writeFile(path, content, { mode: 0o600 });
const settings = "# " + marker + "\n";
let count = 0;

async function check(scenario, status, { args = ["--apply"], writes = 0, exit = 1, thread = current } = {}) {
  let applied = 0, listings = 0, connections = 0;
  const inspected = [];
  function reply(method, params) {
    switch (method) {
      case "initialize": return { codexHome: scenario === "wrong-home" ? other : home };
      case "thread/loaded/list":
        if (scenario === "empty") return { data: [], nextCursor: null };
        if (scenario === "page-loop") return { data: [], nextCursor: "next" };
        if (scenario === "many" && !params.cursor) {
          return { data: [current, ...Array.from({ length: 63 }, (_, i) => "extra-" + i)], nextCursor: "next" };
        }
        if (params.cursor === "next") return { data: [peer], nextCursor: null };
        return { data: [current], nextCursor: "next" };
      case "hooks/list": {
        const live = Object.hasOwn(params, "threadId");
        if (live) {
          assert.deepEqual(Object.keys(params), ["threadId"]);
          assert.ok([current, peer].includes(params.threadId) || scenario === "many" && /^extra-\d+$/.test(params.threadId));
          inspected.push(params.threadId);
        } else {
          assert.ok([root, other].includes(params.cwds[0]));
          listings++;
        }
        const cwd = live ? params.threadId === peer ? other : root : params.cwds[0];
        const hooks = ["sessionStart", "postToolUse", "userPromptSubmit"].map(eventName => ({
          pluginId: "nix-ir-local@personal", source: "plugin", eventName, enabled: true,
          trustStatus: "trusted", handlerType: "command", currentHash: marker, environmentId: null,
          sourcePath: join(plugin, "hooks/hooks.json"),
        }));
        if (scenario.startsWith("hash-")) {
          const id = "sha256:" + "a".repeat(64);
          for (const h of hooks) h.currentHash = !live ? id + "/" + id : scenario === "hash-pair" ? id :
            scenario === "hash-diff" ? id + "/sha256:" + "b".repeat(64) : id.slice(0, -1) + "b";
        } else if (live && params.threadId === peer && scenario !== "current" && (!applied || scenario === "ignored")) {
          if (scenario === "older-version") {
            for (const hook of hooks) hook.sourcePath = join(cache, "1.6.0/hooks/hooks.json");
          } else hooks.splice(0);
        }
        if (!live && scenario === "untrusted") hooks[0].trustStatus = "untrusted";
        if (!live && scenario === "duplicate") hooks.push(hooks[0]);
        if (!live && scenario === "disabled") hooks[0].enabled = false;
        if (!live && scenario === "old-source") hooks[0].sourcePath = join(cache, "1.6.0/hooks/hooks.json");
        if (live && scenario === "disabled-live" && params.threadId === current) hooks[0].enabled = false;
        if (scenario === "drift" && listings > 2) hooks.push({ pluginId: marker, command: "pending" });
        hooks.push({ pluginId: marker, command: live && scenario === "foreign" ? "other" : "stable" });
        return { data: [{ cwd, hooks, warnings: scenario === "warning" ? [marker] : [], errors: [] }] };
      }
      case "config/batchWrite":
        assert.deepEqual(params, { edits: [], reloadUserConfig: true });
        assert.equal(applied++, 0);
        return { status: "ok", filePath: config, overriddenMetadata: null };
      default: assert.fail("Unexpected RPC");
    }
  }
  function handle(client) {
    connections++;
    client.on("error", () => {});
    client.on("message", async bytes => {
      const { id, method, params } = JSON.parse(bytes);
      if (method === "initialized" || scenario === "timeout") return;
      if (scenario === "approval") {
        client.send(JSON.stringify({ method: "approval", id, params: { marker } }));
        return;
      }
      if (method === "config/batchWrite" && scenario === "config-changed") await write(config, settings + "# changed\n");
      client.send(JSON.stringify({ id, result: reply(method, params) }));
    });
  }
  wss.on("connection", handle);
  try {
    const result = await promisify(execFile)(process.execPath, [script, ...args], {
      cwd: root, timeout: 9000, env: { HOME: root, CODEX_HOME: home, CODEX_THREAD_ID: thread },
    }).catch(error => error);
    assert.equal(result.stderr, "");
    for (const secret of [root, marker, current, peer, thread]) assert.ok(!result.stdout.includes(secret));
    const report = JSON.parse(result.stdout);
    assert.equal(report.scope, "daemon-only");
    assert.equal(report.desktopStdioCovered, false);
    assert.equal(report.policyParityVerified, false);
    assert.equal(report.status, status, scenario + " received " + report.status);
    assert.equal(result.code ?? 0, exit, scenario);
    assert.equal(applied, writes, scenario);
    assert.equal(report.requested, writes === 1);
    assert.equal(report.reloaded, status === "reloaded");
    if (status === "reloaded") {
      assert.equal(report.stale, 0);
      for (const id of [current, peer]) assert.ok(inspected.filter(item => item === id).length >= 2);
    }
    if (status === "unsafe-location") assert.equal(connections, 0);
    if (scenario !== "config-changed") assert.equal(await readFile(config, "utf8"), settings);
    count++;
    return report;
  } finally {
    wss.off("connection", handle);
  }
}

try {
  await mkdir(control, { recursive: true, mode: 0o700 });
  await mkdir(join(plugin, "hooks"), { recursive: true, mode: 0o700 });
  await mkdir(other);
  await write(config, settings);
  const manifest = v => write(join(plugin, "plugin.json"), JSON.stringify({ name: "nix-ir-local", version: v }));
  await manifest(version);
  await write(join(plugin, "hooks/hooks.json"), "{}");
  await write(join(plugin, "auto.cjs"), "// offline");
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);
  await symlink(socket, join(control, "app-server-control.sock"));
  const dry = await check("stale", "stale", { args: [], exit: 0, thread: peer });
  assert.equal(dry.loaded, 2);
  assert.equal(dry.stale, 1);
  assert.equal(dry.currentThreadLoaded, true);
  assert.equal(dry.currentThreadCovered, false);
  assert.equal(dry.missingHooks, 1);
  assert.equal(dry.staleBefore, 1);
  assert.equal(dry.projects, 2);
  const empty = await check("empty", "no-loaded-threads", { exit: 0 });
  assert.equal(empty.currentThreadLoaded, false);
  assert.equal(empty.currentThreadCovered, false);
  await check("current", "already-current", { exit: 0 });
  await check("hash-pair", "already-current", { exit: 0 });
  await check("hash-diff", "stale", { args: [], exit: 0 });
  await check("hash-mismatch", "stale", { args: [], exit: 0 });
  const success = await check("older-version", "reloaded", { writes: 1, exit: 0, thread: peer });
  assert.equal(success.currentThreadCovered, true);
  assert.equal(success.previousVersion, 1);
  assert.equal(success.staleBefore, 1);
  assert.equal(success.missingHooks, 0);
  const large = await check("many", "reloaded", { writes: 1, exit: 0 });
  assert.equal(large.loaded, 65);
  assert.equal(large.projects, 2);
  await check("page-loop", "invalid-thread-list");
  const absent = await check("missing-thread", "reloaded", { writes: 1, exit: 0, thread: "private-absent" });
  assert.equal(absent.currentThreadLoaded, false);
  assert.equal(absent.currentThreadCovered, false);
  for (const bad of ["duplicate", "disabled", "untrusted", "disabled-live"]) await check(bad, "unverified-hook");
  await check("old-source", "installation-not-ready");
  await check("foreign", "unrelated-hooks-changed");
  await check("warning", "ambiguous-hooks");
  await check("wrong-home", "wrong-daemon");
  await check("drift", "preflight-changed");
  await check("ignored", "still-stale", { writes: 1 });
  await check("approval", "unexpected-response");
  await check("invalid", "invalid-arguments", { args: ["--apply", "--force"] });
  await chmod(socket, 0o666);
  await check("unsafe", "unsafe-location");
  await chmod(socket, 0o600);
  await manifest("0.0.1");
  await check("version", "version-mismatch");
  await manifest(version);
  await check("timeout", "rpc-timeout");
  await check("config-changed", "config-not-verified", { writes: 1 });
  assert.deepEqual(plan([]), { apply: true, enable: true, install: false });
  assert.deepEqual(plan(["--after-install"]), { apply: true, enable: false, install: true });
  assert.deepEqual(plan(["--check"]), { apply: false, enable: false, install: false });
  assert.deepEqual(plan(["--reload-daemon"]), plan([]));
  assert.throws(() => plan(["--force"]));
  const sample = { enabled: true, daemon: empty, thread: current };
  const observed = { state: "observed", firstBashAt: 10, automaticFolds: 0 };
  const uncovered = coverage(sample);
  assert.equal(uncovered.owner, "not-on-shared-daemon");
  assert.equal(uncovered.loaded, null);
  assert.equal(uncovered.state, "submission-unconfirmed");
  assert.equal(coverage({ ...sample, daemon: success }).state, "submission-unconfirmed");
  assert.equal(coverage({ ...sample, thread: undefined }).state, "no-thread");
  assert.equal(coverage({ ...sample, enabled: false }).state, "disabled");
  assert.equal(coverage({ ...sample, lastTurn: { ...observed, firstBashAt: null } }).state, "submission-observed");
  assert.equal(coverage({ ...sample, lastTurn: observed }).state, "post-observed");
  const denied = { ...observed, eligible: false };
  const blocked = coverage({ ...sample, lastTurn: denied });
  assert.equal(blocked.state, "post-observed");
  assert.match(blocked.advice, /다음 요청/);
  assert.doesNotMatch(blocked.advice, /Hooks/);
  const adviceFor = denialReason => coverage({ ...sample, lastTurn: { ...denied, denialReason } }).advice;
  assert.match(adviceFor("raw_requested"), /원문 출력 요청/);
  assert.doesNotMatch(adviceFor("raw_requested"), /민감정보/);
  assert.match(adviceFor("sensitive_detected"), /민감정보/);
  assert.doesNotMatch(adviceFor("sensitive_detected"), /원문/);
  assert.equal(coverage({ ...sample, lastTurn: { ...observed, eligible: true } }).advice, null);
  assert.equal(coverage({ ...sample, lastTurn: { ...denied, automaticFolds: 1 } }).state, "fold-observed");
  assert.equal(coverage({ ...sample, lastTurn: { ...observed, automaticFolds: 1 } }).state, "fold-observed");
  const changed = { ...sample, lastTurn: { ...observed, submittedAt: 9 }, workerChangedAt: 20 };
  assert.equal(coverage(changed).submissionBeforeWorkerChange, true);
  assert.match(coverage(changed).advice, /설치 파일 변경 전/);
  assert.equal(coverage({ ...changed, workerChangedAt: 8 }).submissionBeforeWorkerChange, false);
  assert.equal(coverage({ ...changed, thread: undefined }).submissionBeforeWorkerChange, null);
  assert.equal(coverage({ ...changed, lastTurn: observed }).submissionBeforeWorkerChange, null);
  console.log(JSON.stringify({ offline: true, passed: count, activationAndReceipts: true }));
} finally {
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.close();
  await rm(root, { recursive: true, force: true });
}
