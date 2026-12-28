// Exercise the shipped refresh command against an actual, isolated Codex host.
// Moving the already reviewed payload unchanged between version directories
// separates stale path handling from permission to execute different code.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once, on } from "node:events";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import { cacheDir, codexHome, desktopCLI as codex, version } from "./installed-hooks.mjs";
import { rows, log as original } from "./diagnostic-sample.mjs";

const root = await realpath(await mkdtemp("/tmp/nix-upgrade-"));
const home = join(root, "codex");
const config = join(home, "config.toml");
const socket = join(home, "app-server-control/app-server-control.sock");
const projects = ["alpha", "beta"].map(name => join(root, name));
const plugin = join(home, "plugins/cache/personal/nix-ir-local");
const previous = join(plugin, "2.0.1");
const current = join(plugin, version);
const refresh = fileURLToPath(new URL("./refresh-hooks.mjs", import.meta.url));
const activate = fileURLToPath(new URL("./activate-v2.mjs", import.meta.url));
const env = {
  HOME: root, CODEX_HOME: home, TMPDIR: root, PATH: process.env.PATH, NO_PROXY: "127.0.0.1",
  NIX_IR_HOME: join(root, "settings"), NIX_IR_LOCAL_ONLY: "1",
  // Prevent background marketplace clones and external HTTP requests.
  GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
  HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
};
const logs = process.argv.includes("--logs");
let connections = 0, loopbackRequests = 0, serve;
const sink = logs ? httpServer((req, res) => {
  loopbackRequests++;
  if (serve) serve(req, res);
  else res.writeHead(400).end();
}) : createServer(socket => { connections++; socket.destroy(); });

async function prepare() {
  for (const dir of [home, join(home, "app-server-control"), ...projects]) await mkdir(dir, { mode: 0o700 });
  const source = await readFile(join(codexHome, "config.toml"), "utf8");
  const sections = source.split(/(?=^\[)/m).filter(section =>
    section.startsWith('[plugins."nix-ir-local@personal"]') ||
    section.startsWith('[hooks.state."nix-ir-local@personal:hooks/hooks.json:'));
  assert.equal(sections.length, 4, "Install and review NIX-IR Local first.");
  const original = sections.join("\n");
  await writeFile(config, original, { flag: "wx", mode: 0o600 });
  await cp(cacheDir, previous, {
    recursive: true,
    filter: async src => {
      const entry = await lstat(src);
      assert.ok(entry.isDirectory() || entry.isFile(), "Expected a regular plugin directory.");
      return true;
    },
  });
  await cp(previous, join(root, "plugins/nix-ir-local"), { recursive: true });
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  return original;
}

let installed = previous;
function auto(cwd, ...args) {
  return JSON.parse(execFileSync(process.execPath, [join(installed, "auto.cjs"), ...args], {
    cwd, env, stdio: "pipe", encoding: "utf8", timeout: 10000,
  }));
}

async function inspect(threadId, apply = false, refused = false) {
  const result = await promisify(execFile)(process.execPath, [refresh, ...(apply ? ["--apply"] : [])], {
    cwd: projects[0], env: { ...env, CODEX_THREAD_ID: threadId }, timeout: 18000,
  }).catch(error => error);
  const report = JSON.parse(result.stdout);
  assert.equal(result.code ?? 0, refused ? 1 : 0, report.status);
  return report;
}

// Exercise the automatic path used by plugin:install. It must neither grant
// trust nor turn on Composer when that preference was previously disabled.
async function afterInstall(threadId) {
  const { stdout } = await promisify(execFile)(process.execPath, [activate, "--after-install"], {
    cwd: projects[0], env: { ...env, CODEX_THREAD_ID: threadId, CODEX_APP_RUNTIME_CLI_PATH: codex }, timeout: 25000,
  });
  const status = JSON.parse(stdout);
  assert.equal(status.trustedHooks, 3);
  assert.equal(status.settings.composer, false);
  assert.equal(status.currentThread.loaded, true);
  assert.equal(status.daemon.mode, "apply");
  return status.daemon;
}

function check(row, path, trust = "trusted") {
  assert.deepEqual(row.errors, []);
  assert.deepEqual(row.warnings, []);
  assert.deepEqual(row.hooks.map(h => h.eventName).sort(), ["postToolUse", "sessionStart", "userPromptSubmit"]);
  assert.ok(row.hooks.every(h => h.enabled && h.sourcePath === join(path, "hooks/hooks.json") &&
    h.pluginId === "nix-ir-local@personal" && h.trustStatus === trust), "Unexpected installed hook or trust status.");
}

async function verifyLog({ call, until, events }, threadId, cwd, reload) {
  const { fixture } = await import("./verify-log-host.mjs");
  const { countTokens } = await import("../dist/benchmark/tokens.js");
  const { expandLog } = await import("../dist/optimize/logCodec.js");
  await writeFile(join(cwd, "diagnostics.log"), original);
  assert.equal(auto(cwd, "stats").auto.commands, 0);
  const mock = fixture("cat ./diagnostics.log");
  let pending, failure;
  serve = async (request, response) => {
    try {
      // At the first local request the prompt has already been submitted,
      // but the host hasn't received any command to execute yet.
      if (reload) await (pending ??= reload());
      mock.listener.emit("request", request, response);
    } catch (error) {
      failure = error;
      response.writeHead(400).end();
    }
  };
  try {
    const { turn } = await call("turn/start", { threadId, input: [
      { type: "text", text: "Analyze these diagnostics for failures.", text_elements: [] },
    ] });
    const done = await until(msg => msg.method === "turn/completed" && msg.params.threadId === threadId &&
      msg.params.turn.id === turn.id);
    assert.equal(done.params.turn.status, "completed");
    const here = events.filter(e => e.params.threadId === threadId && e.params.turnId === turn.id);
    const executions = here.filter(e => e.method === "item/completed" && e.params.item.type === "commandExecution");
    assert.equal(executions.length, 1);
    const item = executions[0].params.item;
    assert.equal(item.exitCode, 0);
    assert.equal(item.aggregatedOutput, original);
    const hooks = here.filter(e => e.method === "hook/completed").map(e => e.params.run);
    const wire = mock.result();
    const { auto: stats, manual } = auto(cwd, "stats");
    assert.equal(manual.commands, 0);
    const posts = hooks.filter(run => run.eventName === "postToolUse");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].sourcePath, join(current, "hooks/hooks.json"));
    if (reload) {
      assert.ok(!hooks.some(h => h.eventName === "userPromptSubmit"));
      assert.equal(posts[0].status, "completed");
      assert.equal(stats.commands, 0);
      assert.ok(wire.includes(original) && !wire.includes("[NIX-IR "));
      return { promptHook: false, resultHook: true, rawPreserved: true, autoCommands: stats.commands };
    }
    const prompts = hooks.filter(run => run.eventName === "userPromptSubmit");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].sourcePath, join(current, "hooks/hooks.json"));
    assert.equal(prompts[0].status, "completed");
    assert.equal(posts[0].status, "blocked");
    assert.ok(["[NIX-IR copy lines ", "UNIQUE-42", rows[0], rows.at(-1)].every(s => wire.includes(s)));
    assert.ok(Buffer.from(expandLog(wire.slice(wire.indexOf("\n") + 1))).equals(Buffer.from(original)));
    assert.equal(stats.commands, 1);
    assert.equal(stats.folds, 1);
    assert.equal(stats.before, countTokens(original));
    assert.equal(stats.after, countTokens(wire));
    assert.ok(stats.saved > 0);
    return { roundTrip: true, auto: stats, manualCommands: manual.commands };
  } finally {
    serve = undefined;
    if (failure) throw failure;
  }
}

async function exercise(client, original) {
  let id = 0;
  const events = [];
  const input = on(client, "message", { signal: AbortSignal.timeout(45000) });
  async function until(accept) {
    for (;;) {
      const { value } = await input.next();
      const msg = JSON.parse(value[0]);
      assert.ok(!msg.error && msg.method !== "error" && !(msg.method && msg.id != null), "Unexpected app-server RPC.");
      if (msg.method) events.push(msg);
      if (accept(msg)) return msg;
    }
  }
  async function call(method, params) {
    client.send(JSON.stringify({ method, params, id: ++id }));
    return (await until(msg => msg.id === id)).result;
  }
  const list = async params => (await call("hooks/list", params)).data;
  async function query(threadId) {
    const { turn } = await call("turn/start", { threadId, input: [{ type: "text", text: "NIX-IR 통계", text_elements: [] }] });
    const { params } = await until(msg => msg.method === "turn/completed" && msg.params.threadId === threadId &&
      msg.params.turn.id === turn.id);
    assert.equal(params.turn.status, "completed");
    const submit = events.filter(e => e.method === "hook/completed" && e.params.turnId === turn.id &&
      e.params.run.eventName === "userPromptSubmit");
    assert.equal(submit.length, 1);
    const { run } = submit[0].params;
    assert.equal(run.sourcePath, join(installed, "hooks/hooks.json"));
    assert.equal(run.status, "blocked");
    assert.ok(run.entries.some(e => e.kind === "feedback" && /자동 .*수동 .*모델 호출 0회/s.test(e.text)));
  }
  const init = await call("initialize", {
    clientInfo: { name: "nix_ir_upgrade", version }, capabilities: { experimentalApi: true },
  });
  assert.equal(init.codexHome, home);
  client.send('{"method":"initialized","params":{}}');
  const threads = [];
  async function open(cwd) {
    const start = await call("thread/start", { cwd, modelProvider: "offline", model: "nix-ir-offline",
      ephemeral: true, approvalPolicy: "never", sandbox: "read-only", allowProviderModelFallback: false });
    assert.equal(start.modelProvider, "offline");
    assert.equal(start.sandbox.type, "readOnly");
    return start.thread.id;
  }
  for (const cwd of projects) {
    check((await list({ cwds: [cwd] }))[0], previous);
    if (!threads.length) {
      for (const key of ["all", "compression", "optimize"]) assert.equal(auto(cwd, key, "on")[key], true);
      // Both paths contain the same modern worker. Start in the live usage
      // store so --after-install doesn't rotate legacy counters mid-test.
      assert.equal(auto(cwd, "split-usage").initialized, true);
    }
    const threadId = await open(cwd);
    threads.push(threadId);
    await query(threadId);
    assert.equal(auto(cwd, "stats").queries, 1);
  }
  await rename(previous, current);
  installed = current;
  for (const [i, threadId] of threads.entries()) {
    check((await list({ cwds: [projects[i]] }))[0], current);
    check((await list({ threadId }))[0], previous);
  }
  const before = await inspect(threads[0]);
  assert.equal(before.loaded, 2);
  assert.equal(before.stale, 2);
  assert.equal(before.previousVersion, 2);
  assert.equal(before.requested, false);
  const host = { call, until, events };
  const checks = [];
  let after, midTurn;
  if (logs) {
    // Only the disposable profile changes. A third thread starts without
    // hooks. Restore the reviewed config after submission, before the tool.
    const disabled = original.replace(/(\[plugins\."nix-ir-local@personal"\]\s+enabled\s*=\s*)true/u, "$1false");
    assert.ok(disabled !== original);
    await writeFile(config, disabled);
    const probe = await open(projects[0]);
    assert.deepEqual((await list({ threadId: probe }))[0].hooks, []);
    midTurn = await verifyLog(host, probe, projects[0], async () => {
      await writeFile(config, original);
      after = await afterInstall(threads[0]);
    });
  } else after = await afterInstall(threads[0]);
  assert.equal(after.status, "reloaded");
  assert.equal(after.loaded, logs ? 3 : 2);
  assert.equal(after.previousVersion, 2);
  assert.equal(after.missingHooks, logs ? 1 : 0);
  assert.equal(after.stale, 0);
  assert.equal(after.currentThreadCovered, true);
  for (const [i, threadId] of threads.entries()) {
    const row = (await list({ threadId }))[0];
    check(row, current);
    assert.equal(row.cwd, projects[i]);
    assert.equal(auto(row.cwd, "stats").queries, 1);
    await query(threadId);
    assert.equal(auto(row.cwd, "stats").queries, 2);
    if (logs) checks.push(await verifyLog(host, threadId, row.cwd));
  }
  assert.equal((await inspect(threads[1], true)).status, "already-current");
  // Verify the directory's content-aware trust decision. Do not submit a
  // turn or run the worker after the disposable copy has been changed.
  const changed = join(root, "changed.cjs");
  await writeFile(changed, "// changed in the isolated fixture\n", { mode: 0o600, flag: "wx" });
  await rename(changed, join(current, "auto.cjs"));
  for (const cwd of projects) check((await list({ cwds: [cwd] }))[0], current, "modified");
  const rejected = await inspect(threads[1], true, true);
  assert.equal(rejected.status, "unverified-hook");
  assert.equal(rejected.requested, false);
  assert.ok(await readFile(config, "utf8") === original, "Config changed.");
  assert.equal(connections, 0);
  assert.equal(loopbackRequests, logs ? 6 : 0);
  return { version, projects: threads.length, staleBefore: before.stale, staleAfter: after.stale,
    statsQueriesBefore: threads.length, statsQueriesAfter: threads.length, modifiedWorker: rejected.status, configUnchanged: true,
    ...(logs ? { mode: "loopback", modelCalls: 0, loopbackRequests, midTurn, checks } : { providerConnections: connections }) };
}

let child, client;
try {
  const original = await prepare();
  const url = "http://127.0.0.1:" + sink.address().port + "/v1";
  child = spawn(codex, ["app-server", "--listen", "unix://" + socket, "--disable", "apps",
    "--disable", "api_key_model_discovery", "--disable", "memories", "--disable", "remote_plugin",
    "-c", 'web_search="disabled"', "-c", 'model_provider="offline"', "-c",
    'model_providers.offline={ name="Offline", base_url="' + url + '", wire_api="responses", request_max_retries=0, stream_max_retries=0 }'],
  { env, cwd: projects[0], stdio: "ignore", timeout: 50000 });
  for (let i = 0; i < 100 && !await lstat(socket).catch(() => null); i++) await delay(50);
  client = new WebSocket("ws+unix://" + socket + ":/", { handshakeTimeout: 3000 });
  await once(client, "open");
  console.log(JSON.stringify(await exercise(client, original)));
} finally {
  client?.terminate();
  if (child && child.exitCode == null && !child.signalCode) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  sink.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
