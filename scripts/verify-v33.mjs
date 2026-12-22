// No model is called by default. --live runs two counterbalanced pairs with
// fresh ephemeral Codex threads. This never records a pair in the user's menu.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cacheDir, desktopCLI, version } from "./installed-hooks.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";
import { restoreRead } from "../dist/optimize/fileReads.js";
import { expandLog } from "../dist/optimize/logCodec.js";

const { values: { live, reverse, pairs } } = parseArgs({ options: {
  live: { type: "boolean" }, reverse: { type: "boolean" }, pairs: { type: "string" },
} });
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
  assert.ok(model && model !== "codex-default", "Set NIX_IR_MODEL explicitly.");
}
assert.ok(pairs === undefined || (live && ["1", "2"].includes(pairs)), "Use --live --pairs 1 or 2.");
const entry = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const worker = await readFile(entry);
assert.equal(JSON.parse(await readFile(join(dirname(entry), "plugin.json"), "utf8")).version, version,
  "Run pnpm -s build and pnpm -s plugin:build first.");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// The two patch steps separate the reads. Keep the inputs identical between
// arms and require evidence from *both* files that wasn't in the prompt.
const marker = prefix => prefix + "-" + randomBytes(5).toString("hex");
const batch = marker("batch"), issue = marker("issue"), first = marker("first"), last = marker("last");
const oldValue = randomInt(5000, 6000), newValue = randomInt(7000, 8000);
const warnings = "WARNING " + batch + "\n" +
  "WARNING Catalog refresh is waiting for the next validation pass before publishing the updated listing.\n".repeat(175) +
  "WARNING " + issue + "\n";
const special = value => '  { code: "special", value: ' + value + ', active: true },';
const rows = Array.from({ length: 180 }, (_, i) =>
  '  { code: "item-' + (1000 + i) + '", value: ' + (900 + (i * 17) % 400) + ', active: true },');
const catalog = [
  'export const first = "' + first + '";', "export const catalog = [",
  ...rows.slice(0, 90), special(oldValue), ...rows.slice(90), "];",
  'export const last = "' + last + '";', "",
].join("\n");
const edited = catalog.replace(special(oldValue), special(newValue));
const search = "grep WARNING events.txt", read = "cat ./catalog.ts";
const before = { "events.txt": "INFO start\n" + warnings + "INFO end\n", "catalog.ts": catalog,
  "revision.ts": "export const revision = 1;\n" };
const after = { ...before, "revision.ts": "export const revision = " + oldValue + ";\n", "catalog.ts": edited };
const prompt = [
  "Work sequentially in the current directory. Wait for each step to finish before the next. No parallel calls.",
  "Use each shell command exactly as shown, without wrappers or flags. Set max_output_tokens to 12000 if available.",
  "1. Find the batch- and issue- identifiers using this shell command:", search,
  "2. Read the catalog using this shell command:", read,
  '3. Use apply_patch once to change only the 1 in revision.ts to the value for code "special" in catalog.ts.',
  "The only line of revision.ts is: " + before["revision.ts"].trim(),
  "4. To check that the catalog is unchanged, run this command again:", read,
  '5. Use apply_patch once to change only the value for code "special" in catalog.ts to ' + newValue + ".",
  "6. Verify the catalog edit by running this command again:", read,
  "Use no other tools or commands. Reply only with these six values separated by spaces, no quotes or labels:",
  "batch- ID, issue- ID, first string in catalog.ts, revision number in revision.ts, current special value, last string in catalog.ts.",
].join("\n");
const wanted = [batch, issue, first, oldValue, newValue, last].join(" ");
for (const hidden of [batch, issue, first, oldValue, last]) assert.ok(!prompt.includes(String(hidden)));
const actions = [
  { command: search, output: warnings }, { command: read, output: catalog }, { patch: "revision.ts" },
  { command: read, output: catalog }, { patch: "catalog.ts" }, { command: read, output: edited },
];
const root = await realpath(await mkdtemp(join(tmpdir(), "nix-v33-")));
const cwd = join(root, "workspace"), settings = join(root, "settings");
const env = { ...process.env, NIX_IR_HOME: settings, NIX_IR_CHILD: "", NIX_IR_LOCAL_ONLY: "1" };

function auto(args, event) {
  try {
    const out = execFileSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8",
      input: event && JSON.stringify(event), timeout: 15000, stdio: "pipe" });
    return out ? JSON.parse(out) : undefined;
  } catch { throw Error("Local worker failed for " + args[0]); }
}

async function prepare(enabled) {
  for (const dir of [cwd, settings]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { mode: 0o700 });
  }
  // An inherited Git checkout in a custom TMPDIR would invalidate this test.
  for (let dir = cwd; ; dir = dirname(dir)) {
    const found = await lstat(join(dir, ".git")).catch(e => { if (e.code !== "ENOENT") throw e; });
    assert.ok(!found, "Choose a TMPDIR outside Git.");
    if (dir === dirname(dir)) break;
  }
  for (const [name, content] of Object.entries(before)) await writeFile(join(cwd, name), content, { mode: 0o600 });
  for (const key of ["all", "compression", "composer", "optimize"]) {
    const on = key !== "optimize" || enabled;
    assert.equal(auto([key, on ? "on" : "off"])[key], on);
  }
  assert.equal(auto(["stats"]).commands, 0);
}

async function verify(enabled, feedback) {
  assert.deepEqual((await readdir(cwd)).sort(), Object.keys(after).sort());
  for (const [name, text] of Object.entries(after)) {
    const path = join(cwd, name), info = await lstat(path);
    assert.ok(info.isFile() && info.nlink === 1 && (await readFile(path, "utf8")) === text, "Wrong final file.");
  }
  const { auto: automatic, manual, logs, duplicate, changed } = auto(["stats"]);
  assert.equal(manual.commands, 0);
  assert.equal(automatic.commands, enabled ? 4 : 0);
  assert.equal(automatic.folds, enabled ? 3 : 0, "Expected one log fold, one duplicate read and one changed range.");
  assert.equal(feedback.length, automatic.folds);
  if (enabled) {
    assert.equal(automatic.reasons.read_baseline, 1);
    const [log, same, delta] = feedback;
    assert.ok(log.startsWith("NIX-IR ") && expandLog(log.slice(log.indexOf("\n") + 1)) === warnings,
      "Warning reconstruction failed.");
    assert.ok(restoreRead(catalog, same) === catalog && restoreRead(catalog, delta) === edited,
      "Catalog reconstruction failed.");
    for (const [record, original, replacement] of [[logs, warnings, log], [duplicate, catalog, same], [changed, edited, delta]]) {
      assert.equal(record.folds, 1);
      assert.equal(record.before, countTokens(original));
      assert.equal(record.after, countTokens(replacement));
      assert.ok(record.saved >= 128);
    }
  }
  return { filesVerified: true, roundTrip: enabled ? true : null, automatic, logs, duplicate, changed };
}

// Fail before spending model tokens if this worker can't optimize the fixture.
async function offline(enabled) {
  await prepare(enabled);
  const ids = { cwd, session_id: "local", turn_id: "one" };
  assert.equal(auto(["hook"], { ...ids, hook_event_name: "UserPromptSubmit", prompt }), undefined);
  const feedback = [];
  for (const { patch, command, output } of actions) {
    if (patch) {
      await writeFile(join(cwd, patch), after[patch]);
      continue;
    }
    const [program, ...args] = command.split(" ");
    const text = execFileSync(program === "grep" ? "/usr/bin/grep" : "/bin/cat", args, { cwd, encoding: "utf8" });
    assert.ok(text === output);
    const response = auto(["result"], { ...ids, hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command }, tool_response: text });
    if (response) {
      assert.equal(response.decision, "block");
      feedback.push(response.reason);
    }
  }
  return verify(enabled, feedback);
}

function usage(total) {
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cached, totalTokens } = total;
  assert.ok([input, output, cached, totalTokens].every(Number.isSafeInteger) &&
    input > 0 && output > 0 && cached >= 0 && cached <= input);
  assert.equal(totalTokens, input + output);
  return { input, output, cached, uncached: input - cached, total: totalTokens };
}

const source = join(cacheDir, "hooks/hooks.json");
async function checkHooks(result) {
  const row = result?.data?.[0];
  assert.ok(row && !row.errors?.length);
  const hooks = row.hooks.filter(h => h.pluginId?.startsWith("nix-ir-local@"));
  assert.deepEqual(hooks.map(h => h.eventName).sort(), ["postToolUse", "sessionStart", "userPromptSubmit"]);
  assert.ok(hooks.every(h => h.pluginId === "nix-ir-local@personal" && h.enabled && h.trustStatus === "trusted" &&
    h.sourcePath === source), "Review the three NIX-IR hooks first.");
  assert.ok((await readFile(join(cacheDir, "auto.cjs"))).equals(worker), "Installed worker differs from build.");
}

let provider;
async function runHost(enabled) {
  await prepare(enabled);
  const child = spawn(desktopCLI, ["app-server", "--disable", "apps", "--disable", "multi_agent",
    "--disable", "multi_agent_v2", "--disable", "memories", "-c", 'web_search="disabled"',
    "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let threadId, turnId, answer, cursor = 0, postHooks = 0, submissions = 0;
  const snapshots = [], feedback = [];
  try {
    send("initialize", { clientInfo: { name: "nix_ir_v33", version }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      const { method, params, result, error, id } = JSON.parse(line);
      if (error) throw Error("Codex RPC failure " + error.code + " for request " + id);
      if (method === "error" && !params.willRetry) throw Error("Codex reported a provider error.");
      assert.ok(!method || id == null, "Benchmark cannot approve external requests.");
      if (id === 1) {
        send("initialized", {});
        send("hooks/list", { cwds: [cwd] }, 2);
      } else if (id === 2) {
        await checkHooks(result);
        send("thread/start", { cwd, model, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never" }, 3);
      } else if (id === 3) {
        const policy = result.sandbox;
        assert.ok(result.cwd === cwd && result.model === model && result.thread.ephemeral,
          "Unexpected host, model or workspace.");
        provider ??= result.modelProvider;
        assert.ok(typeof provider === "string" && provider && result.modelProvider === provider,
          "Model provider changed between arms.");
        assert.ok(policy.type === "workspaceWrite" && !policy.networkAccess && policy.excludeTmpdirEnvVar &&
          policy.excludeSlashTmp && policy.writableRoots.every(path => path === cwd), "Unexpected sandbox scope.");
        threadId = result.thread.id;
        send("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }] }, 4);
      } else if (id === 4) {
        turnId = result.turn.id;
      } else if (!threadId || params?.threadId !== threadId || (params.turnId !== turnId && method !== "turn/completed")) {
        continue;
      } else if (method === "thread/tokenUsage/updated") {
        const now = usage(params.tokenUsage.total), prior = snapshots.at(-1);
        if (prior) assert.ok(now.input >= prior.input && now.output >= prior.output && now.cached >= prior.cached,
          "Host counters decreased.");
        if (prior?.total !== now.total) snapshots.push(now);
        assert.ok(snapshots.length <= 12, "Too many model responses.");
      } else if (method === "hook/completed" && params.run.sourcePath === source) {
        const hook = params.run;
        assert.notEqual(hook.status, "failed", "NIX-IR hook failed.");
        if (hook.eventName === "userPromptSubmit") {
          submissions++;
          assert.ok(hook.status === "completed" && !hook.entries.some(e => e.kind === "context" && e.text),
            "Unexpected prompt interception or prefetch.");
        } else if (hook.eventName === "postToolUse") {
          const expected = enabled && postHooks !== 1; // grep, initial cat, duplicate, changed
          postHooks++;
          assert.equal(["blocked", "stopped"].includes(hook.status), expected,
            "Unexpected replacement at shell step " + postHooks);
          if (expected) {
            const entry = hook.entries.find(e => e.text?.startsWith("NIX-IR "));
            assert.ok(entry, "Missing hook feedback.");
            feedback.push(entry.text);
          }
        }
      } else if (method === "item/completed") {
        const item = params.item;
        if (item.type === "agentMessage") answer = item.text?.trim();
        else if (item.type === "commandExecution") {
          const cmd = item.command.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c /, "");
          const step = actions[cursor++];
          assert.ok(step?.command && item.status === "completed" && item.exitCode === 0 && item.cwd === cwd &&
            (cmd === step.command || ["'", '"'].some(q => cmd === q + step.command + q)) &&
            item.aggregatedOutput === step.output, "Unexpected command or output at action " + cursor);
        } else if (item.type === "fileChange") {
          const step = actions[cursor++];
          assert.ok(step?.patch && item.status === "completed" && item.changes.length === 1 &&
            resolve(cwd, item.changes[0].path) === join(cwd, step.patch), "Unexpected edit at action " + cursor);
        } else assert.ok(["reasoning", "userMessage", "hookPrompt", "functionCallOutput"].includes(item.type),
          "Unexpected tool.");
      } else if (method === "turn/completed") {
        assert.ok(params.turn.id === turnId && params.turn.status === "completed" && snapshots.length,
          "Turn or usage missing.");
        assert.equal(submissions, 1);
        assert.equal(cursor, actions.length);
        assert.equal(postHooks, 4);
        assert.ok(answer === wanted, "Answer did not match diagnostic IDs, boundary markers and both numbers.");
        return { ...await verify(enabled, feedback), evidenceVerified: true, postHooks, edits: 2,
          responses: snapshots.length, usage: snapshots.at(-1), snapshots };
      }
    }
    throw Error("Codex closed or timed out before turn completion.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

function difference(baseline, optimized) {
  const saved = baseline.total - optimized.total;
  return { saved, savedPct: Number((100 * saved / baseline.total).toFixed(2)) };
}

try {
  const report = { version, scenario: "nonGitAndDiagnostics", mode: live ? "live" : "offline",
    workerSha256: sha(worker), fixtureSha256: sha(JSON.stringify({ prompt, before })),
    sourceTokens: countTokens(catalog), diagnosticTokens: countTokens(warnings) };
  if (!live) report.modelCalls = 0;
  report.preflight = { baseline: await offline(false), optimized: await offline(true) };
  if (live) {
    report.model = model;
    report.host = execFileSync(desktopCLI, ["--version"], { encoding: "utf8" }).trim();
    report.pairs = [];
    for (let i = 0; i < Number(pairs ?? 2); i++) {
      const order = ["baseline", "optimized"];
      if (Boolean(reverse) !== Boolean(i)) order.reverse();
      const pair = { order };
      for (const arm of order) {
        console.error("Running pair " + (i + 1) + " " + arm + ".");
        pair[arm] = await runHost(arm === "optimized");
        console.error("Verified " + arm + " usage " + pair[arm].usage.total + ".");
      }
      report.pairs.push({ ...pair, ...difference(pair.baseline.usage, pair.optimized.usage) });
    }
    // Use only the last cumulative snapshot in each independent thread.
    // Cache hits are already part of input. Preserve negative savings.
    const sum = arm => Object.fromEntries(["input", "output", "cached", "uncached", "total"].map(k =>
      [k, report.pairs.reduce((n, pair) => n + pair[arm].usage[k], 0)]));
    const baseline = sum("baseline"), optimized = sum("optimized");
    report.aggregate = { baseline, optimized, ...difference(baseline, optimized) };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
