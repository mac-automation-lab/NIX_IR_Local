// By default replay local hook events only. --live runs two real model turns
// on the same temporary checkout, changing only the optimization setting.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cacheDir, desktopCLI, version } from "./installed-hooks.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";

const { values: { live, loopback, reverse, duplicate, changed, control, record } } = parseArgs({ options: {
  live: { type: "boolean" }, reverse: { type: "boolean" }, duplicate: { type: "boolean" },
  changed: { type: "boolean" }, control: { type: "boolean" }, loopback: { type: "boolean" },
  record: { type: "boolean" },
} });
assert.ok(!(live && loopback), "Choose one provider.");
assert.ok([duplicate, changed, control].filter(Boolean).length <= 1, "Choose one read scenario.");
const scenario = control ? "control" : changed ? "changed" : "duplicate";
assert.ok(!record || (live && scenario === "duplicate"), "--record requires --live with the duplicate-read scenario.");
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
  assert.ok(model && model !== "codex-default", "Set an explicit NIX_IR_MODEL.");
}
const entry = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const worker = await readFile(entry);
assert.equal(JSON.parse(await readFile(join(dirname(entry), "plugin.json"), "utf8")).version, version,
  "Run pnpm -s plugin:build first.");
// Only this explicit option can update the menu. Check the destination before
// spending tokens. Both host runs below use their own disposable settings.
const comparison = record ? await import("../dist/optimize/comparison.js") : undefined;
const destination = process.env.NIX_IR_HOME || join(homedir(), ".nix-ir");
if (comparison) await comparison.checkDestination(destination);

// Neither random boundary marker nor the old numeric value appears in the prompt.
// Interleaving an actual edit prevents simultaneous reads. Only the changed
// scenario modifies the source being read. The control omits the second cat.
const marker = () => randomBytes(6).toString("hex");
const first = "start-" + marker(), last = "end-" + marker();
const oldValue = randomInt(5000, 6000), newValue = randomInt(7000, 8000);
const rows = Array.from({ length: 180 }, (_, i) =>
  '  { code: "item-' + (1000 + i) + '", value: ' + (900 + (i * 17) % 400) + ', active: true },');
const special = value => '  { code: "special", value: ' + value + ', active: true },';
const catalog = [
  'export const first = "' + first + '";', "export const catalog = [",
  ...rows.slice(0, 90), special(oldValue), ...rows.slice(90), "];",
  'export const last = "' + last + '";', "",
].join("\n");
const command = "cat ./catalog.ts";
const side = "export const revision = 1;\n";
const before = { "catalog.ts": catalog, "revision.ts": side };
const after = changed ? { ...before, "catalog.ts": catalog.replace(special(oldValue), special(newValue)) }
  : { ...before, "revision.ts": side.replace("1", String(newValue)) };
const target = changed ? "catalog.ts" : "revision.ts";
const prompt = [
  "Work sequentially in the current directory. Wait for each step to finish before the next.",
  "1. Use the shell once to run this command without wrappers or flags (max_output_tokens 12000 if available):",
  command,
  "2. Use apply_patch exactly once. " + (changed
    ? 'In catalog.ts, change only the numeric value for code "special" to ' + newValue + '.'
    : 'In revision.ts, change only the number 1 to ' + newValue + '. Its only line is: ' + side.trim()),
  ...(!control ? ["3. Verify by running the same shell command again, even if the file was unchanged:", command] : []),
  "Use no other commands or tools. Report the first string, the CURRENT numeric value for code special in catalog.ts,",
  "and the last string from catalog.ts in that order, separated by spaces. No quotes or labels.",
].join("\n");
assert.ok(!prompt.includes(first) && !prompt.includes(last) && !prompt.includes(String(oldValue)));
const wanted = [first, changed ? newValue : oldValue, last].join(" ");
const fileTokens = countTokens(catalog);
assert.ok(fileTokens >= 3500 && fileTokens <= 4000);
const root = await realpath(await mkdtemp(join(tmpdir(), "nix-reads-")));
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
  for (const dir of [cwd, settings]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { mode: 0o700 });
  }
  git("init", "--quiet", "--template=");
  for (const [name, content] of Object.entries(before)) await writeFile(join(cwd, name), content);
  git("add", "--", ...Object.keys(before));
  for (const key of ["all", "compression", "composer", "optimize"]) {
    const on = key !== "optimize" || enabled;
    assert.equal(auto([key, on ? "on" : "off"])[key], on);
  }
  assert.equal(auto(["stats"]).commands, 0);
}

async function verifyFiles() {
  assert.deepEqual((await readdir(cwd)).sort(), [".git", "catalog.ts", "revision.ts"]);
  assert.ok((await lstat(join(cwd, ".git"))).isDirectory());
  for (const [name, content] of Object.entries(after)) {
    const file = join(cwd, name);
    const info = await lstat(file);
    assert.ok(info.isFile() && info.nlink === 1 && (await readFile(file, "utf8")) === content,
      "Unexpected file or patch contents.");
    assert.ok(git("show", ":" + name) === before[name], "Git index changed.");
  }
}

async function verify(enabled, feedback) {
  await verifyFiles();
  const stats = auto(["stats"]);
  const expected = Number(enabled && !control);
  assert.equal(stats.manual.commands, 0);
  assert.equal(stats.auto.commands, enabled ? (control ? 1 : 2) : 0);
  assert.equal(stats.auto.reasons.read_baseline ?? 0, Number(enabled));
  assert.equal(stats.auto.folds, expected);
  assert.equal(stats.folds, expected);
  assert.equal(stats.duplicate.folds, scenario === "duplicate" ? expected : 0);
  assert.equal(stats.changed.folds, scenario === "changed" ? expected : 0);
  assert.equal(feedback.length, expected);
  if (expected) {
    const { restoreRead } = await import("../dist/optimize/fileReads.js");
    const body = feedback[0];
    assert.ok(body.startsWith("NIX-IR file " + scenario + " "), "Unexpected hook feedback.");
    assert.ok(restoreRead(catalog, body) === after["catalog.ts"], "Reconstruction failed.");
    assert.equal(stats.auto.before, countTokens(after["catalog.ts"]));
    assert.equal(stats.auto.after, countTokens(body));
    assert.equal(stats.auto.saved, stats.auto.before - stats.auto.after);
    assert.ok(stats.auto.saved >= 128);
  }
  return { reads: control ? 1 : 2, edits: 1, replacements: feedback.length, automatic: stats.auto,
    manual: stats.manual, duplicate: stats.duplicate, changed: stats.changed,
    roundTrip: expected ? true : null, filesVerified: true };
}

async function offline(enabled) {
  const ids = { cwd, session_id: "local", turn_id: "one" };
  assert.equal(auto(["hook"], { ...ids, hook_event_name: "UserPromptSubmit", prompt }), undefined);
  const read = () => auto(["result"], { ...ids, hook_event_name: "PostToolUse", tool_name: "Bash",
    tool_input: { command }, tool_response: execFileSync("/bin/cat", ["./catalog.ts"], { cwd, encoding: "utf8" }) });
  assert.equal(read(), undefined, "First read must pass through.");
  await writeFile(join(cwd, target), after[target]);
  const second = control ? undefined : read();
  if (second) assert.equal(second.decision, "block");
  return verify(enabled, second ? [second.reason] : []);
}

function usage(total) {
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cached, totalTokens } = total;
  assert.ok([input, output, cached, totalTokens].every(Number.isSafeInteger) && input > 0 && output > 0 && cached >= 0 && cached <= input);
  assert.equal(totalTokens, input + output);
  return { input, output, cached, uncached: input - cached, total: totalTokens };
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

let provider;
async function runHost(enabled, mock) {
  const child = spawn(desktopCLI, ["app-server", "--disable", "apps", "--disable", "multi_agent",
    "--disable", "multi_agent_v2", "--disable", "memories", "-c", 'web_search="disabled"',
    "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", ...(mock?.args ?? [])],
  { cwd, env: mock?.env ?? env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let threadId, turnId, source, answer;
  const snapshots = [], feedback = [], actions = [];
  let postHooks = 0;
  try {
    send("initialize", { clientInfo: { name: "nix_ir_reads", version }, capabilities: { experimentalApi: true } }, 1);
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
        if (record) {
          assert.ok(typeof result.modelProvider === "string" && result.modelProvider.length > 0);
          provider ??= result.modelProvider;
          assert.equal(result.modelProvider, provider, "Model provider changed between runs.");
        }
        assert.ok(policy.type === "workspaceWrite" && !policy.networkAccess && policy.excludeTmpdirEnvVar &&
          policy.excludeSlashTmp && policy.writableRoots.every(path => path === cwd), "Unexpected sandbox scope.");
        threadId = result.thread.id;
        send("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }] }, 4);
      } else if (id === 4) {
        turnId = result.turn.id;
      } else if (!threadId || params?.threadId !== threadId || (params.turnId !== turnId && method !== "turn/completed")) {
        continue;
      } else if (live && method === "thread/tokenUsage/updated") {
        const total = usage(params.tokenUsage.total);
        const previous = snapshots.at(-1);
        if (previous) assert.ok(total.input >= previous.input && total.output >= previous.output &&
          total.cached >= previous.cached, "Host counters decreased.");
        if (snapshots.at(-1)?.total !== total.total) snapshots.push(total);
      } else if (method === "hook/completed" && params.run.sourcePath === source && params.run.eventName === "postToolUse") {
        postHooks++;
        const hook = params.run;
        assert.notEqual(hook.status, "failed", "PostToolUse failed.");
        if (["blocked", "stopped"].includes(hook.status)) {
          assert.equal(postHooks, 2, "Only the second read can be replaced.");
          const entry = hook.entries.find(e => e.text?.startsWith("NIX-IR file "));
          assert.ok(entry, "Expected a file reduction.");
          feedback.push(entry.text);
        }
      } else if (method === "item/completed") {
        const item = params.item;
        if (item.type === "agentMessage") answer = item.text?.trim();
        else if (item.type === "commandExecution") {
          const cmd = item.command.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c /, "");
          assert.ok(item.status === "completed" && item.exitCode === 0 && item.cwd === cwd &&
            (cmd === command || ["'", '"'].some(q => cmd === q + command + q)), "Unexpected shell operation.");
          assert.ok(item.aggregatedOutput === (actions.length ? after["catalog.ts"] : catalog), "Read did not match expected bytes.");
          actions.push("read");
        } else if (item.type === "fileChange") {
          assert.ok(item.status === "completed" && item.changes.length === 1 &&
            resolve(cwd, item.changes[0].path) === join(cwd, target), "Unexpected edit.");
          actions.push("patch");
        } else assert.ok(["reasoning", "userMessage", "hookPrompt", "functionCallOutput"].includes(item.type), "Unexpected tool.");
      } else if (method === "turn/completed") {
        assert.ok(params.turn.id === turnId && params.turn.status === "completed" && (mock || snapshots.length),
          "Turn or usage missing.");
        assert.deepEqual(actions, ["read", ...(mock ? [] : ["patch"]), ...(control ? [] : ["read"])]);
        assert.equal(postHooks, control ? 1 : 2);
        if (mock) return { ...await verify(enabled, feedback), postHooks, ...mock.verify(feedback) };
        assert.ok(answer === wanted, "Answer must retain both boundary markers and current value.");
        return { ...await verify(enabled, feedback), postHooks, evidenceVerified: true, usage: snapshots.at(-1), snapshots };
      }
    }
    throw Error("Codex closed or timed out before turn completion.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

try {
  const report = { version, scenario, mode: live ? "live" : loopback ? "loopback" : "offline", fileTokens,
    workerSha256: createHash("sha256").update(worker).digest("hex"),
    order: reverse ? ["optimized", "baseline"] : ["baseline", "optimized"] };
  if (live || loopback) report.host = execFileSync(desktopCLI, ["--version"], { encoding: "utf8" }).trim();
  if (live) report.model = model;
  else report.modelCalls = 0;
  for (const arm of report.order) {
    const enabled = arm === "optimized";
    console.error("Running " + scenario + " " + arm + " arm.");
    await prepare(enabled);
    if (loopback) {
      const { withProvider } = await import("./verify-v22-loopback.mjs");
      report[arm] = await withProvider({ root, arm, settings, command, before, after, target, control },
        mock => runHost(enabled, mock));
    } else report[arm] = await (live ? runHost(enabled) : offline(enabled));
  }
  if (live) {
    report.saved = report.baseline.usage.total - report.optimized.usage.total;
    report.savedPct = Number((100 * report.saved / report.baseline.usage.total).toFixed(2));
    if (comparison) report.comparison = await comparison.recordComparison(destination, report);
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
