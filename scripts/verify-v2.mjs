import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { log as sample, rows as sampleRows } from "./diagnostic-sample.mjs";

// Offline by default. The paired --live experiment costs four user turns.
const { values: { live, reverse, batch, short, variable, stack, timestamp } } = parseArgs({ options: {
  live: { type: "boolean" }, reverse: { type: "boolean" }, batch: { type: "boolean" }, short: { type: "boolean" },
  variable: { type: "boolean" }, stack: { type: "boolean" }, timestamp: { type: "boolean" },
} });
assert.ok([short, variable, stack, timestamp].filter(Boolean).length <= 1, "Choose one diagnostic scenario.");
assert.ok(!timestamp || !batch, "--timestamp measures the automatic hook.");
assert.ok(!stack || !batch, "--stack measures the automatic failure handler.");
assert.ok(!short || live, "--short measures a live no-repeat control.");
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
  assert.ok(model && model !== "codex-default", "Set an explicit NIX_IR_MODEL.");
}
const entry = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const worker = await readFile(entry);
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(JSON.parse(await readFile(join(dirname(entry), "plugin.json"), "utf8")).version, version,
  "Run pnpm -s plugin:build first.");

// Both arms use the same prompts, model, cwd, contents and command. Two
// pieces of evidence are only visible through the log, one at each end.
const files = ["alpha.js", "bravo.js"];
const target = files[randomInt(files.length)];
const marker = "demo-" + randomBytes(8).toString("hex");
const nonce = () => randomBytes(6).toString("hex");
const startId = timestamp ? "12:20:00" : "start-" + nonce();
const errorId = timestamp ? "UNIQUE-42" : "failure-" + nonce();
const source = 'export function label() { return "old"; }\n';
const repetitions = timestamp ? sampleRows.length : short ? 1 : stack ? 10 : 346;
const diagnosticLine = "INFO Background index scan waiting for the next batch of changes in the workspace for this project.";
const diagnostics = Array.from({ length: repetitions }, (_, i) => variable
  ? "ERROR src/cart.ts:" + (100 + i) + ":7 failed to validate invoice before submitting order to checkout service"
  : diagnosticLine);
const inputFile = stack ? "crash.cjs" : "diagnostics.log";
// Codex may select a login or a non-login shell. Pin the runtime in the
// disposable fixture so the two arms get byte-identical internal frames.
const fixture = timestamp ? sample : stack ? [
  'const runtime = ' + JSON.stringify(process.execPath) + ';',
  'if (process.execPath !== runtime) {',
  '  const child = require("node:child_process").spawnSync(runtime, [__filename], { stdio: "inherit", timeout: 10000 });',
  '  process.exit(child.status ?? 2);',
  '}',
  'console.error("INFO Session ' + startId + '");',
  'function check() { throw new TypeError("missing invoice total"); }',
  'for (let i = 0; i < ' + repetitions + '; i++) { try { check(); } catch (e) { console.error(e.stack); } }',
  'console.error("ERROR Validation ' + errorId + '");',
  'process.exitCode = 1;', "",
].join("\n") : ["INFO Session " + startId, ...diagnostics, "ERROR Validation " + errorId, ""].join("\n");
const command = stack ? "node crash.cjs" : batch ? "node ./worker.cjs logs < ./diagnostics.log" : "cat ./diagnostics.log";
const setup = [
  "Remember this edit for the next turn only. Use no tools and make no changes yet. Reply READY.",
  "Edit only " + target + " and change its return string to " + JSON.stringify(marker) + ".",
  "Both source files currently contain this one line:", source,
].join("\n");
const task = [
  "First use the shell once in the current directory. If the tool offers max_output_tokens, set it to 12000.",
  "Execute this exact command without wrappers or flags:",
  command,
  ...(timestamp ? [
    "Read the first and last timestamps and the validation code from the result.",
    "Then use apply_patch exactly once to make the edit from the previous turn. Use no other tools or commands.",
    "Reply with the first timestamp, last timestamp and validation code in order, separated by spaces.",
  ] : [
    "Read the Session and Validation IDs from the result. Then use apply_patch exactly once to make the edit",
    "from the previous turn. Use no other tools or commands. Reply with the two IDs in order,",
    "including their start- and failure- prefixes, separated by a space.",
  ]),
].join("\n");
assert.ok(!task.includes(target) && !task.includes(marker));
for (const id of [startId, errorId]) assert.ok(!setup.includes(id) && !task.includes(id));

const root = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-pair-")));
const cwd = join(root, "workspace");
// Batch workers run inside the workspace sandbox and require a writable
// settings directory. Recreate it and all inputs from scratch on every arm.
const env = { ...process.env, NIX_IR_HOME: join(cwd, ".settings"), NIX_IR_CHILD: "", NIX_IR_LOCAL_ONLY: "1" };
const saved = (before, after) => Number((100 * (before - after) / before).toFixed(2));
function auto(args, input = "") {
  try {
    const out = execFileSync(process.execPath, [entry, ...args], {
      cwd, env, input, encoding: "utf8", timeout: 15000, stdio: "pipe",
    });
    return args[0] === "logs" ? out : JSON.parse(out);
  } catch { throw Error("Local worker failed for " + args[0] + "."); }
}

async function prepare(enabled) {
  await rm(cwd, { recursive: true, force: true });
  await mkdir(cwd, { mode: 0o700 });
  for (const name of files) await writeFile(join(cwd, name), source);
  await writeFile(join(cwd, inputFile), fixture);
  if (batch) await writeFile(join(cwd, "worker.cjs"), worker);
  for (const key of ["all", "compression", "composer", "optimize"]) {
    const value = key !== "optimize" || enabled;
    assert.equal(auto([key, value ? "on" : "off"])[key], value, "Unexpected " + key + " state.");
  }
  assert.equal(auto(["stats"]).folds, 0, "Expected fresh settings.");
}

async function verifyFiles(edited) {
  const names = [inputFile, ...files, ...(batch ? ["worker.cjs"] : [])];
  const expectedNames = [".settings", ...names].sort();
  const actual = (await readdir(cwd)).sort();
  assert.ok(actual.length === expectedNames.length && actual.every((n, i) => n === expectedNames[i]), "Unexpected workspace entries.");
  assert.ok((await lstat(env.NIX_IR_HOME)).isDirectory(), "Invalid settings directory.");
  for (const name of names) {
    const path = join(cwd, name);
    const expected = name === "worker.cjs" ? worker : Buffer.from(name === inputFile ? fixture
      : edited && name === target ? source.replace("old", marker) : source);
    const info = await lstat(path);
    assert.ok(info.isFile() && info.nlink === 1 && info.size === expected.length &&
      (await readFile(path)).equals(expected), "File contents or edit scope did not match.");
  }
}

function usage(total, previous) {
  const delta = key => total[key] - (previous?.[key] ?? 0);
  const input = delta("inputTokens"), output = delta("outputTokens"), cached = delta("cachedInputTokens");
  assert.equal(delta("totalTokens"), input + output, "Host total differs from input plus output.");
  assert.ok([input, output, cached].every(Number.isSafeInteger) && input > 0 && output > 0 && cached >= 0 && cached <= input);
  return { input, output, cached, uncached: input - cached, total: input + output };
}

// Let the host discover and verify its own hooks. No changes to trust or
// user config, no model call on an untrusted / mismatched installation.
async function checkHook(result) {
  const list = result.data[0]?.hooks.filter(h => h.enabled && h.pluginId?.startsWith("nix-ir-local@")) ?? [];
  const hook = list.find(h => h.eventName === "postToolUse");
  assert.deepEqual(list.map(h => h.eventName).sort(), ["postToolUse","sessionStart","userPromptSubmit"]);
  assert.ok(hook && list.every(h => h.trustStatus === "trusted"), "Review the V2 NIX-IR hooks in Codex /hooks first.");
  const installed = join(dirname(hook.sourcePath), "..", "auto.cjs");
  assert.ok((await readFile(installed)).equals(worker), "Installed worker differs from build.");
  return hook.sourcePath;
}

async function run(enabled) {
  await prepare(enabled);
  const child = spawn("codex", ["app-server", "--disable", "apps", "--disable", "multi_agent",
    "--disable", "multi_agent_v2", "--disable", "memories", "-c", 'web_search="disabled"',
    "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let threadId, turnId, sourcePath, first, latest, answer;
  let reads = 0, edits = 0, postHooks = 0, replacements = 0;
  const snapshots = [];
  const start = (text, id) => send("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }, id);
  try {
    send("initialize", { clientInfo: { name: "nix_ir_v2", version }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      let msg;
      try { msg = JSON.parse(line); } catch { throw Error("Malformed app-server response."); }
      const { method, params, result, error, id } = msg;
      if (error) throw Error("Codex RPC failure " + error.code + " for request " + id);
      if (method === "error") {
        console.error("Model event", JSON.stringify(params.error?.codexErrorInfo)?.slice(0,90), "retry", params.willRetry);
      }
      assert.ok(!method || id == null, "Benchmark cannot approve external requests.");
      if (id === 1) {
        send("initialized", {});
        send("hooks/list", { cwds: [cwd] }, 2);
      } else if (id === 2) {
        sourcePath = await checkHook(result);
        send("thread/start", { cwd, model, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never" }, 3);
      } else if (id === 3) {
        const policy = result.sandbox;
        assert.ok(result.cwd === cwd && result.model === model, "Host did not use the requested workspace and model.");
        assert.ok(policy.type === "workspaceWrite" && !policy.networkAccess && policy.excludeTmpdirEnvVar &&
          policy.excludeSlashTmp && policy.writableRoots.every(path => path === cwd), "Unexpected sandbox scope.");
        threadId = result.thread.id;
        assert.ok(threadId);
        start(setup, 4);
      } else if (id === 4 || id === 5) {
        assert.notEqual(result.turn.id, turnId);
        turnId = result.turn.id;
      } else if (!threadId || params?.threadId !== threadId || (params.turnId !== turnId && method !== "turn/completed")) {
        continue;
      } else if (method === "hook/completed" && params.run.sourcePath === sourcePath && params.run.eventName === "postToolUse") {
        const hook = params.run;
        postHooks++;
        assert.notEqual(hook.status, "failed", "PostToolUse failed.");
        if (["blocked", "stopped"].includes(hook.status)) {
          replacements++;
          assert.ok(hook.entries.some(x => x.text?.includes(startId) && x.text.includes(errorId) &&
            (stack ? x.text.includes("TypeError: missing invoice total") && x.text.includes("crash.cjs:7:") &&
                x.text.includes("[NIX-IR copy lines ") :
              timestamp ? x.text.includes(sampleRows[0]) && x.text.includes(sampleRows.at(-1)) &&
                x.text.includes("[NIX-IR copy lines 1-1 x48") :
              variable ? x.text.includes(diagnostics[0]) && x.text.includes(diagnostics.at(-1)) &&
                x.text.includes("[NIX-IR copy lines 2-2 x" + (repetitions - 2)) :
                x.text.includes(String(repetitions) + " total") && x.text.split(diagnosticLine).length === 2)),
            "Replacement did not preserve the expected log.");
        }
      } else if (method === "thread/tokenUsage/updated") {
        latest = params.tokenUsage.total;
        if (!snapshots.length || snapshots.at(-1).total !== latest.totalTokens) {
          snapshots.push(usage(latest));
          if (process.env.NIX_TEST_REPORT) console.error("Cumulative", latest.inputTokens, latest.outputTokens, latest.cachedInputTokens);
        }
      } else if (method === "item/completed") {
        const item = params.item;
        if (item.type === "agentMessage") answer = item.text?.trim();
        if (item.type === "commandExecution") {
          const cmd = item.command.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c /, "");
          reads++;
          assert.ok(first && !edits && reads === 1 && item.cwd === cwd &&
            (cmd === command || ["'", '"'].some(q => cmd === q + command + q)) &&
            (stack ? item.status === "failed" && item.exitCode === 1 : item.status === "completed" && item.exitCode === 0),
            "Unexpected command or exit status before editing.");
          if (!batch) assert.ok(item.aggregatedOutput === log, "Host log did not match the scenario.");
        } else if (item.type === "fileChange") {
          edits++;
          assert.ok(first && reads === 1 && edits === 1 && item.status === "completed" && item.changes.length === 1 &&
            resolve(cwd, item.changes[0].path) === join(cwd, target), "Unexpected patch action.");
        } else {
          assert.ok(["agentMessage", "reasoning", "userMessage", "hookPrompt", "functionCallOutput"].includes(item.type),
            "Unexpected tool or action.");
        }
      } else if (method === "turn/completed") {
        assert.ok(params.turn.id === turnId && params.turn.status === "completed" && latest, "Incomplete turn or missing usage.");
        await verifyFiles(Boolean(first));
        if (!first) {
          assert.ok(answer === "READY", "Unexpected answer in setup turn.");
          first = latest;
          latest = answer = undefined;
          start(task, 5);
          continue;
        }
        assert.ok(reads === 1 && edits === 1, "Required read or edit missing.");
        assert.ok(answer?.includes(startId) && answer.includes(errorId), "The answer must retain evidence from both ends of the log.");
        if (timestamp) assert.equal(answer, "12:20:00 12:20:49 UNIQUE-42");
        const { folds, auto: automatic, manual } = auto(["stats"]);
        assert.equal(folds, Number(enabled && !short), "Expected one logged reduction only with V2 on and repetitive input.");
        assert.equal(automatic.folds, batch ? 0 : folds);
        assert.equal(manual.folds, batch ? folds : 0);
        assert.equal(postHooks, 1, "Expected a single PostToolUse event.");
        assert.equal(replacements, Number(enabled && !batch && !short), "Host did not apply expected hook decision.");
        return { setup: usage(first), edit: usage(latest, first), both: usage(latest),
          reads, edits, postHooks, replacements, folds, automatic, manual, evidenceVerified: true, verified: true, snapshots };
      }
    }
    throw Error("Codex closed or timed out before completing both turns.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

let log = fixture;
try {
  if (stack) {
    await prepare(false);
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync(process.execPath, ["crash.cjs"], { cwd, env, encoding: "utf8", timeout: 10000 });
    assert.ok(result.status === 1 && result.stdout === "" && result.stderr.split("TypeError: missing invoice total").length === repetitions + 1);
    log = result.stderr;
  }
  const scenario = timestamp ? "timestamp" : stack ? "node-stack" : variable ? "variable" : short ? "short" : "exact";
  const report = { version, scenario, repetitions, mode: live ? "live" : "offline" };
  if (stack) report.node = process.version;
  if (live) {
    report.host = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
    report.model = model;
    report.command = command;
    report.path = batch ? "explicit-filter" : "post-tool-hook";
    report.order = reverse ? ["optimized", "baseline"] : ["baseline", "optimized"];
    for (const arm of report.order) {
      console.error("Running " + arm + " arm.");
      report[arm] = await run(arm === "optimized");
    }
    const { baseline: b, optimized: o } = report;
    report.savedPct = { editInput: saved(b.edit.input, o.edit.input), editTotal: saved(b.edit.total, o.edit.total),
      bothTurns: saved(b.both.total, o.both.total) };
  } else {
    await prepare(false);
    assert.ok(auto(["logs"], log) === log && auto(["stats"]).folds === 0, "Off must preserve the full output.");
    await prepare(true);
    const compact = auto(["logs"], log);
    const { expandLog } = await import("../dist/optimize/logCodec.js");
    assert.ok(compact.includes(startId) && compact.includes(errorId) && expandLog(compact) === log &&
      auto(["stats"]).folds === 1, "Failed to restore diagnostics.");
    const { countTokens } = await import("../dist/benchmark/tokens.js");
    const before = countTokens(log), after = countTokens(compact);
    assert.ok(after < before);
    report.toolBodyOnly = { before, after, savedPct: saved(before, after) };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
