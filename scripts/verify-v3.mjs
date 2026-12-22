// Compare the V2.2 path and V3 in the same build, never two different agent
// instructions. Default: direct hook replay. Only --live consumes model usage.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cacheDir, desktopCLI, version } from "./installed-hooks.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";
import { fixture } from "./verify-v3-fixtures.mjs";

const { values: { live, loopback, reverse, single, multi, control } } = parseArgs({ options: {
  live: { type: "boolean" }, reverse: { type: "boolean" }, single: { type: "boolean" },
  multi: { type: "boolean" }, control: { type: "boolean" }, loopback: { type: "boolean" },
} });
assert.ok(!(live && loopback), "Choose one provider.");
assert.ok([single, multi, control].filter(Boolean).length <= 1, "Choose one scenario.");
const scenario = control ? "control" : multi ? "multi" : "single";
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
  assert.ok(model && model !== "codex-default", "Set an explicit NIX_IR_MODEL.");
}
const entry = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const worker = await readFile(entry);
assert.equal(JSON.parse(await readFile(join(dirname(entry), "plugin.json"), "utf8")).version, version,
  "Run pnpm -s plugin:build first.");
const sha = data => createHash("sha256").update(data).digest("hex");
const sample = fixture(scenario);
const { prompts, before, after, hidden, wanted } = sample;
const names = Object.keys(before).sort();
function containsEvidence(text) {
  if (multi) return hidden.every(n => text.includes("return " + n + ";"));
  return !control && text.includes("Math.min(" + hidden[0] + ", backoff)");
}

const root = await realpath(await mkdtemp(join(tmpdir(), "nix-v3-")));
const cwd = join(root, "workspace"), settings = join(root, "settings");
const env = { ...process.env, NIX_IR_HOME: settings, NIX_IR_CHILD: "", NIX_IR_LOCAL_ONLY: "1" };
const git = (...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false", ...args], { cwd, timeout: 5000, encoding: "utf8", stdio: "pipe",
  env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } });

function auto(args, event) {
  try {
    const out = execFileSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8",
      input: event && JSON.stringify(event), timeout: 15000, stdio: "pipe" });
    return out ? JSON.parse(out) : undefined;
  } catch { throw Error("Local worker failed for " + args[0]); }
}

async function prepare(enabled) {
  env.NIX_IR_V3 = enabled ? "1" : "0";
  for (const dir of [cwd, settings]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { mode: 0o700 });
  }
  git("init", "--quiet", "--template=");
  for (const [name, content] of Object.entries(before)) await writeFile(join(cwd, name), content);
  git("add", "--", ...names);
  for (const key of ["all", "compression", "composer", "optimize"])
    assert.equal(auto([key, "on"])[key], true);
  assert.equal(auto(["v3", enabled ? "on" : "off"]).v3, enabled);
  assert.equal(auto(["v3", "status"]).v3, enabled);
  assert.equal(auto(["stats"]).commands, 0);
}

async function verifyFiles(expected) {
  assert.deepEqual((await readdir(cwd)).sort(), [".git", ...names]);
  assert.ok((await lstat(join(cwd, ".git"))).isDirectory());
  assert.deepEqual(git("ls-files").trim().split("\n"), names);
  for (const name of names) {
    const file = join(cwd, name);
    const info = await lstat(file);
    assert.ok(info.isFile() && info.nlink === 1 && (await readFile(file, "utf8")) === expected[name],
      "Unexpected file or patch contents.");
    assert.ok(git("show", ":" + name) === before[name], "Git index changed.");
  }
}

async function offline(enabled) {
  const turns = prompts.map((prompt, i) => {
    const event = { cwd, session_id: "local", turn_id: "turn-" + i, hook_event_name: "UserPromptSubmit", prompt };
    const output = auto(["hook"], event);
    assert.ok(!output || (output.decision !== "block" && output.hookSpecificOutput?.hookEventName === "UserPromptSubmit"));
    const context = output?.hookSpecificOutput?.additionalContext ?? "";
    const evidence = containsEvidence(context);
    assert.equal(evidence, enabled && !control && i === prompts.length - 1, "Wrong prefetch evidence.");
    if (!enabled) assert.equal(context, "");
    return { evidence, contextTokens: countTokens(context) };
  });
  await verifyFiles(before);
  return { turns, filesUnchanged: true };
}

function usage(total) {
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cached, totalTokens } = total;
  assert.ok([input, output, cached].every(Number.isSafeInteger) && input > 0 && output > 0 && cached >= 0 && cached <= input);
  assert.equal(totalTokens, input + output);
  return { input, output, cached, uncached: input - cached, total: totalTokens };
}

function delta(current, previous) {
  const diff = k => current[k] - (previous?.[k] ?? 0);
  return usage({ inputTokens: diff("input"), outputTokens: diff("output"),
    cachedInputTokens: diff("cached"), totalTokens: diff("total") });
}

async function checkHooks(result, dir) {
  const row = result?.data?.[0];
  assert.ok(row && !row.errors?.length);
  const hooks = row.hooks.filter(h => h.pluginId?.startsWith("nix-ir-local@"));
  const source = join(dir, "hooks/hooks.json");
  assert.deepEqual(hooks.map(h => h.eventName).sort(), ["postToolUse", "sessionStart", "userPromptSubmit"]);
  assert.ok(hooks.every(h => h.pluginId === "nix-ir-local@personal" && h.enabled && h.trustStatus === "trusted" &&
    h.sourcePath === source), "Review the three NIX-IR hooks first.");
  assert.ok((await readFile(join(dir, "auto.cjs"))).equals(worker), "Installed worker differs from build.");
  return source;
}

async function runHost(enabled, mock) {
  const child = spawn(desktopCLI, ["app-server", "--disable", "apps", "--disable", "multi_agent",
    "--disable", "multi_agent_v2", "--disable", "memories", "-c", 'web_search="disabled"',
    "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", ...(mock?.args ?? [])],
  { cwd, env: mock?.env ?? env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let threadId, turnId, source, answer, previous, context;
  const start = index => send("turn/start", { threadId, input: [{ type: "text", text: prompts[index], text_elements: [] }] }, 4 + index);
  const snapshots = [], turns = [], edited = new Set();
  let postHooks = 0, shellCalls = 0, failedInspections = 0, patches = 0, cursor = 0;
  try {
    send("initialize", { clientInfo: { name: "nix_ir_v3", version }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      const { method, params, result, error, id } = JSON.parse(line);
      if (error) throw Error("Codex RPC failure " + error.code + " for request " + id);
      if (method === "error" && !params.willRetry) throw Error("Codex reported a provider error.");
      assert.ok(!method || id == null, "Benchmark cannot approve external requests.");
      if (id === 1) {
        send("initialized", {});
        send("hooks/list", { cwds: [cwd] }, 2);
      } else if (id === 2) {
        source = await checkHooks(result, mock?.dir ?? cacheDir);
        send("thread/start", { cwd, model, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never",
          ...mock?.options }, 3);
      } else if (id === 3) {
        const policy = result.sandbox;
        assert.ok(result.cwd === cwd && result.model === (mock?.options.model ?? model) && result.thread.ephemeral,
          "Unexpected host, model or checkout.");
        if (mock) assert.equal(result.modelProvider, mock.options.modelProvider);
        assert.ok(policy.type === "workspaceWrite" && !policy.networkAccess && policy.excludeTmpdirEnvVar &&
          policy.excludeSlashTmp && policy.writableRoots.every(path => path === cwd), "Unexpected sandbox scope.");
        threadId = result.thread.id;
        assert.ok(threadId);
        start(0);
      } else if (id === 4 || id === 5) {
        assert.notEqual(result.turn.id, turnId);
        turnId = result.turn.id;
      } else if (!threadId || params?.threadId !== threadId || (params.turnId !== turnId && method !== "turn/completed")) {
        continue;
      } else if (live && method === "thread/tokenUsage/updated") {
        const total = usage(params.tokenUsage.total);
        if (snapshots.at(-1)?.total !== total.total) {
          delta(total, snapshots.at(-1)); // validate contiguous cumulative counters
          snapshots.push(total);
        }
      } else if (method === "hook/completed" && params.run.sourcePath === source) {
        const hook = params.run;
        assert.notEqual(hook.status, "failed", "NIX-IR hook failed.");
        if (hook.eventName === "userPromptSubmit") {
          assert.equal(context, undefined, "Repeated submission.");
          assert.equal(hook.status, "completed");
          context = hook.entries.filter(e => e.kind === "context").map(e => e.text).join("\n");
          if (!enabled) assert.equal(context.length, 0, "V3 was not disabled in the baseline.");
        } else if (hook.eventName === "postToolUse") postHooks++;
      } else if (method === "item/completed") {
        const item = params.item;
        if (item.type === "agentMessage") answer = item.text?.trim();
        else if (item.type === "commandExecution") {
          // A search may legitimately have no matches. Keep its full cost.
          assert.ok(!mock && item.cwd === cwd && ["completed", "failed"].includes(item.status),
            "Unexpected command result.");
          if (item.status !== "completed" || item.exitCode !== 0) failedInspections++;
          shellCalls++;
        } else if (item.type === "fileChange") {
          assert.ok(!mock && item.status === "completed" && item.changes.length, "Edit failed.");
          for (const change of item.changes) {
            const file = names.find(name => resolve(cwd, change.path) === join(cwd, name));
            assert.ok(file, "Unexpected patch path.");
            edited.add(file);
          }
          patches++;
        } else assert.ok(["reasoning", "userMessage", "hookPrompt", "functionCallOutput"].includes(item.type), "Unexpected tool.");
      } else if (method === "turn/completed") {
        assert.ok(params.turn.id === turnId && params.turn.status === "completed" && (mock || snapshots.length > cursor),
          "Turn or usage missing.");
        assert.equal(typeof context, "string", "Missing submission hook.");
        const edit = turns.length === prompts.length - 1;
        await verifyFiles(edit && live ? after : before);
        const record = { contextTokens: countTokens(context), sourceEvidence: containsEvidence(context) };
        if (live) {
          record.responses = snapshots.length - cursor;
          record.usage = delta(snapshots.at(-1), previous);
          previous = snapshots.at(-1);
          cursor = snapshots.length;
        }
        turns.push(record);
        if (!edit) {
          assert.ok(answer === "READY" && !shellCalls && !patches, "Setup turn did not preserve the constraint.");
          answer = context = undefined;
          start(turns.length);
          continue;
        }
        assert.ok(answer === (mock ? "OK" : wanted), "Incorrect answer or missing evidence.");
        if (mock) return { turns, filesUnchanged: true };
        assert.deepEqual([...edited].sort(), names);
        const stats = auto(["stats"]);
        assert.equal(stats.manual.commands, 0);
        return { turns, responses: snapshots.length, usage: snapshots.at(-1), snapshots,
          shellCalls, failedInspections, postHooks, patches, filesVerified: true, evidenceVerified: true,
          sameThread: true, previousConstraintVerified: multi ? true : null };
      }
    }
    throw Error("Codex closed or timed out before turn completion.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

try {
  const report = { version, scenario, mode: live ? "live" : loopback ? "loopback" : "offline",
    workerSha256: sha(worker), fixtureSha256: sha(JSON.stringify({ prompts, before })),
    fileTokens: names.map(name => countTokens(before[name])), promptTokens: prompts.map(t => countTokens(t)),
    order: reverse ? ["optimized", "baseline"] : ["baseline", "optimized"] };
  if (live || loopback) report.host = execFileSync(desktopCLI, ["--version"], { encoding: "utf8" }).trim();
  if (live) report.model = model;
  else report.modelCalls = 0;
  for (const arm of report.order) {
    const enabled = arm === "optimized";
    console.error("Running " + scenario + " " + arm + " arm.");
    await prepare(enabled);
    if (loopback) {
      const { loopbackPair } = await import("./verify-v3-loopback.mjs");
      report[arm] = await loopbackPair({ root, arm, settings, sample, containsEvidence }, mock => runHost(enabled, mock));
    } else report[arm] = await (live ? runHost(enabled) : offline(enabled));
  }
  if (live) {
    report.saved = report.baseline.usage.total - report.optimized.usage.total;
    report.savedPct = Number((100 * report.saved / report.baseline.usage.total).toFixed(2));
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
