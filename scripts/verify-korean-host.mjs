import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// This comparison deliberately accepts no corpus, prompt or stdin from the user.
const original = "혹시 가능하다면 평면 삼각형의 세 내각의 합이 몇 도인지 알려줄 수 있어? 답은 숫자 하나로만 부탁해. 단위나 설명은 붙이지 마.";
const live = process.argv.length === 3 && process.argv[2] === "--live";
assert.ok(live || process.argv.length === 2, "Usage: node scripts/verify-korean-host.mjs [--live]");
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
  assert.ok(model && model !== "codex-default", "Set NIX_IR_MODEL explicitly for an A/B comparison.");
}

const plugin = fileURLToPath(new URL("../dist/plugins/nix-ir-local/", import.meta.url));
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(JSON.parse(await readFile(join(plugin, "plugin.json"), "utf8")).version, version, "Rebuild the plugin first.");
const temp = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-ko-host-")));
const cwd = join(temp, "workspace");
const env = { ...process.env, NIX_IR_HOME: join(temp, "settings"), NIX_IR_CHILD: "1" };
const saved = (before, after) => Number((100 * (before - after) / before).toFixed(2));

function run(command, args, input = "") {
  try {
    return execFileSync(command, args, {
      cwd, input, env: command === "codex" ? env : { ...env, NIX_IR_LOCAL_ONLY: "1" },
      encoding: "utf8", timeout: 120000, killSignal: "SIGKILL", stdio: "pipe",
    }).trim();
  } catch {
    throw Error(command === "codex" ? "Codex comparison failed. Check login and NIX_IR_MODEL." : "Plugin preview failed.");
  }
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw Error("Malformed comparison response.");
  }
}

// Independent ephemeral sessions, same empty working directory and model.
// Observe host usage as reported, including cache hits, without estimating cost.
function measure(text) {
  const disabled = ["plugins", "apps", "hooks", "shell_tool", "multi_agent", "multi_agent_v2", "image_generation", "memories"];
  const output = run("codex", ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
    "--sandbox", "read-only", ...disabled.flatMap(feature => ["--disable", feature]),
    "-c", 'web_search="disabled"', "--model", model, "--json", "-"], text);
  const events = output.split("\n").map(parse);
  const turns = events.filter(e => e.type === "turn.completed");
  assert.equal(turns.length, 1, "Expected a single completed turn.");
  const items = events.filter(e => e.type === "item.completed").map(e => e.item);
  assert.ok(items.every(item => ["reasoning", "agent_message", "user_message"].includes(item.type)), "Unexpected tool use.");
  const answers = items.filter(item => item.type === "agent_message");
  const answerVerified = answers.length === 1 && answers[0].text?.trim() === "180";
  const { input_tokens: input, output_tokens: outputTokens, cached_input_tokens: cached } = turns[0].usage;
  assert.ok([input, outputTokens, cached].every(Number.isSafeInteger)
    && input > 0 && outputTokens > 0 && cached >= 0 && cached <= input, "Invalid token usage.");
  return { input, output: outputTokens, cached, total: input + outputTokens, answerVerified };
}

try {
  await mkdir(cwd, { mode: 0o700 });
  const auto = (args, input) => parse(run(process.execPath, [join(plugin, "auto.cjs"), ...args], input));
  for (const key of ["all", "compression", "composer"]) assert.equal(auto([key, "on"])[key], true);
  const { kind, text, before, after } = auto(["inline", "--preview"], original);
  assert.ok(kind === "inline" && text !== original && after > 0 && before > after, "Expected a shorter question.");
  assert.ok(/평면.*삼각형.*내각.*합.*도.*숫자.*만.*단위나 설명은 붙이지 마/u.test(text), "Lost the subject, unit or output constraint.");
  const report = { mode: live ? "live" : "offline", version, prompt: { before, after, savedPct: saved(before, after) } };
  if (live) {
    const host = run("codex", ["--version"]);
    const baseline = measure(original);
    const compressed = measure(text);
    if (!baseline.answerVerified || !compressed.answerVerified) process.exitCode = 1;
    Object.assign(report, { host, model, baseline, compressed,
      savedPct: { input: saved(baseline.input, compressed.input), total: saved(baseline.total, compressed.total) } });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(temp, { recursive: true, force: true });
}
