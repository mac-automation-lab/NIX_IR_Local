import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { desktopCLI as codex } from "./installed-hooks.mjs";
const installed = process.env.CODEX_HOME || join(homedir(), ".codex");
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const root = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-resume-")));
const home = join(root, "codex");
const cwd = join(root, "project");
const plugin = join("plugins/cache/personal/nix-ir-local", version);
const entry = join(home, plugin, "auto.cjs");
const env = {
  HOME: root, CODEX_HOME: home, TMPDIR: root, PATH: process.env.PATH, NO_PROXY: "127.0.0.1",
  NIX_IR_HOME: join(root, "settings"), NIX_IR_LOCAL_ONLY: "1",
};

// Use a private Codex profile without auth, sessions, databases, or MCP settings.
// Reuse only this plugin and its existing trust records, never grant trust.
async function isolate() {
  for (const path of [home, cwd]) await mkdir(path, { mode: 0o700 });
  const config = await readFile(join(installed, "config.toml"), "utf8");
  const sections = config.split(/(?=^\[)/m).filter(section =>
    section.startsWith('[plugins."nix-ir-local@personal"]') ||
    section.startsWith('[hooks.state."nix-ir-local@personal:hooks/hooks.json:'));
  assert.equal(sections.length, 4, "Install and review the three NIX-IR hooks first.");
  await writeFile(join(home, "config.toml"), sections.join("\n"), { mode: 0o600, flag: "wx" });
  await cp(join(installed, plugin), join(home, plugin), { recursive: true });
  assert.equal(await realpath(entry), entry);
  const manifest = JSON.parse(await readFile(join(home, plugin, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "nix-ir-local");
  assert.equal(manifest.version, version);
}

function auto(...args) {
  return JSON.parse(execFileSync(process.execPath, [entry, ...args], {
    cwd, env, stdio: "pipe", encoding: "utf8", timeout: 10000,
  }));
}

// A missing or unhandled hook can only reach this loopback listener. Reject
// every connection, including preconnects, without reading any request body.
let connections = 0;
const sink = createServer(socket => { connections++; socket.destroy(); });
const provider = "nix_ir_offline";
const options = { modelProvider: provider, model: "nix-ir-offline", cwd, approvalPolicy: "never", sandbox: "read-only" };
const hookPath = join(home, plugin, "hooks/hooks.json");

function checkHooks(hooks) {
  assert.deepEqual(hooks.map(h => h.eventName).sort(), ["postToolUse", "sessionStart", "userPromptSubmit"]);
  assert.ok(hooks.every(h => h.sourcePath === hookPath && h.pluginId === "nix-ir-local@personal" &&
    h.enabled && h.trustStatus === "trusted"), "Codex did not recognize the installed hooks.");
}

async function runHost(fn, disabled = false, listener = sink) {
  const url = "http://127.0.0.1:" + listener.address().port + "/v1";
  const child = spawn(codex, ["app-server", "--disable", "apps", "--disable", "api_key_model_discovery",
    "--disable", "memories", "--disable", "remote_plugin", "-c", 'web_search="disabled"',
    "-c", 'model_provider="' + provider + '"', "-c", "model_providers." + provider + "={ name=\"Offline\", " +
    'base_url="' + url + '", wire_api="responses", request_max_retries=0, stream_max_retries=0 }'],
  { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const events = [];
  let id = 0;
  async function until(check) {
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, "Codex exited early or timeout reached.");
      const msg = JSON.parse(value);
      assert.ok(!msg.error && msg.method !== "error", "App-server error at RPC " + id);
      assert.ok(!msg.method || msg.id == null, "No server requests allowed.");
      if (msg.method) events.push(msg);
      if (check(msg)) return msg;
    }
  }
  async function call(method, params) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + "\n");
    return (await until(msg => msg.id === id)).result;
  }
  try {
    const init = await call("initialize", {
      clientInfo: { name: "nix_ir_resume", version }, capabilities: { experimentalApi: true },
    });
    assert.equal(init.codexHome, home);
    child.stdin.write('{"method":"initialized","params":{}}\n');
    const { data } = await call("hooks/list", { cwds: [cwd] });
    const hooks = data[0].hooks;
    if (disabled) assert.deepEqual(hooks, []);
    else checkHooks(hooks);
    return await fn({ call, until, events });
  } finally {
    child.stdin.end();
    const [code] = await exit.finally(() => clearTimeout(timer));
    assert.equal(code, 0, "App server did not exit cleanly.");
  }
}

function verifyThread(result) {
  assert.equal(result.modelProvider, provider);
  assert.equal(result.thread.modelProvider, provider);
  assert.equal(result.cwd, cwd);
  assert.equal(result.sandbox.type, "readOnly");
  assert.equal(result.thread.ephemeral, false);
  assert.ok(result.thread.id && !result.thread.forkedFromId);
}

async function localTurn({ call, until, events }, threadId, text, expected) {
  const { turn } = await call("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
  const { params } = await until(msg => msg.method === "turn/completed" && msg.params.threadId === threadId &&
    msg.params.turn.id === turn.id);
  assert.equal(params.turn.status, "completed");
  const here = method => events.filter(event => event.method === method && event.params.threadId === threadId)
    .map(event => event.params);
  const runs = here("hook/completed").filter(p => p.run.sourcePath === hookPath);
  const submit = runs.filter(p => p.turnId === turn.id && p.run.eventName === "userPromptSubmit");
  assert.equal(submit.length, 1);
  assert.equal(submit[0].run.status, "blocked");
  assert.ok(submit[0].run.entries.some(e => e.kind === "feedback" && expected.test(e.text)));
  // Codex can omit tokenUsage entirely for blocked turns. Record absence
  // explicitly and check the independently monitored provider as well.
  const usage = here("thread/tokenUsage/updated");
  assert.ok(usage.every(p => p.tokenUsage.total.totalTokens === 0 &&
    p.tokenUsage.total.inputTokens === 0 && p.tokenUsage.total.outputTokens === 0), "Unexpected token usage.");
  assert.ok(here("item/completed").every(p => !["agentMessage", "commandExecution", "fileChange", "mcpToolCall"].includes(p.item.type)));
  const session = runs.filter(p => p.run.eventName === "sessionStart");
  assert.equal(session.length, 1);
  assert.equal(session[0].run.status, "completed");
  return { turnId: turn.id, result: {
    sessionStart: session.length, contextAdded: session[0].run.entries.some(e => e.kind === "context" && e.text),
    userPromptSubmit: submit[0].run.status, reportedTokens: usage.at(-1)?.tokenUsage.total.totalTokens ?? null,
  } };
}

async function verifyResume() {
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const report = { version, host: execFileSync(codex, ["--version"], { encoding: "utf8", env, stdio: "pipe" }).trim() };
  const { threadId, turnId } = await runHost(async host => {
    for (const key of ["all", "composer", "compression", "optimize"]) {
      const enabled = key !== "optimize";
      assert.equal(auto(key, enabled ? "on" : "off")[key], enabled);
    }
    const start = await host.call("thread/start", { ...options, ephemeral: false, allowProviderModelFallback: false });
    verifyThread(start);
    const first = await localTurn(host, start.thread.id,
      'NIX-IR 가져오기 {"be":[{"id":"listTodos","op":"get","tbl":"todos","lim":20}]}', /모델 호출 0회/);
    report.start = first.result;
    assert.equal(report.start.contextAdded, false);
    return { threadId: start.thread.id, turnId: first.turnId };
  });
  const before = auto("stats");
  assert.equal(before.queries, 0);
  await runHost(async host => {
    const resume = await host.call("thread/resume", { threadId, ...options });
    verifyThread(resume);
    assert.equal(resume.thread.id, threadId);
    report.sameThread = true;
    try {
      assert.ok(resume.thread.turns.some(t => t.id === turnId && t.status === "completed"));
      report.previousTurnFound = true;
      const saved = execFileSync(process.execPath, [entry, "memo", "set"], {
        cwd, env, input: '{"task":"Verify resume"}', encoding: "utf8", timeout: 10000,
      });
      assert.deepEqual(JSON.parse(saved).fields, ["task"]);
      assert.equal(auto("optimize", "on").optimize, true);
      const second = await localTurn(host, threadId, "NIX-IR 통계", /자동 .*수동 .*미발동 상위 사유.*통계 조회 모델 호출 0회/s);
      assert.notEqual(second.turnId, turnId);
      report.resume = second.result;
      assert.equal(report.resume.contextAdded, true);
      const after = auto("stats");
      assert.deepEqual(after, { ...before, queries: before.queries + 1 });
      report.queriesAdded = after.queries - before.queries;
      // Unlike the stats shortcut, this request exercises the normal turn
      // receipt path, then ends in the existing local summary handler.
      const summary = await localTurn(host, threadId, "NIX-IR 현재 상태 보여줘", /summary · 모델 호출 0회/);
      assert.notEqual(summary.turnId, second.turnId);
      const { lastTurn } = JSON.parse(execFileSync(process.execPath, [entry, "doctor"], {
        cwd, env: { ...env, CODEX_THREAD_ID: threadId }, stdio: "pipe", encoding: "utf8", timeout: 10000,
      }));
      assert.equal(lastTurn.state, "observed");
      assert.equal(lastTurn.automaticFolds, 0);
      report.resume.receipt = lastTurn.state;
    } finally {
      await host.call("thread/archive", { threadId });
      report.archived = true;
    }
  });
  // Simulate a host which already has this thread loaded at install time.
  // Only edit the temporary profile. Check both the live list and a real turn.
  const file = join(home, "config.toml");
  const original = await readFile(file, "utf8");
  const disabled = original.replace(/(\[plugins\."nix-ir-local@personal"\]\s+enabled\s*=\s*)true/u, "$1false");
  assert.notEqual(disabled, original);
  await writeFile(file, disabled);
  await runHost(async host => {
    const start = await host.call("thread/start", { ...options, ephemeral: true, allowProviderModelFallback: false });
    const id = start.thread.id;
    const list = async params => (await host.call("hooks/list", params)).data[0].hooks;
    assert.deepEqual(await list({ threadId: id }), []);
    await writeFile(file, original);
    const fresh = await list({ cwds: [cwd] });
    checkHooks(fresh);
    const before = await list({ threadId: id });
    assert.ok(before.length === 0 || before.length === fresh.length);
    if (before.length) checkHooks(before);
    const result = await host.call("config/batchWrite", { edits: [], reloadUserConfig: true });
    assert.equal(result.status, "ok");
    assert.equal(await readFile(file, "utf8"), original);
    const after = await list({ threadId: id });
    checkHooks(after);
    const stats = await localTurn(host, id, "NIX-IR 통계", /이번 입력 훅 확인/);
    report.reload = { directory: fresh.length, before: before.length, after: after.length,
      configUnchanged: true, ...stats.result };
  }, true);
  assert.equal(connections, 0, "Unexpected provider connection.");
  console.log(JSON.stringify({ ...report, providerConnections: connections, inferredModelTokens: 0 }, null, 2));
}

try {
  await isolate();
  if (process.argv.includes("--logs")) {
    const { verifyLogs } = await import("./verify-log-host.mjs");
    await verifyLogs({ auto, runHost, options, version });
  } else await verifyResume();
} finally {
  if (sink.listening) sink.close();
  await rm(root, { recursive: true, force: true });
}
