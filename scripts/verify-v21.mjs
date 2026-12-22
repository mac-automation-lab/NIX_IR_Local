// Offline replay of real failed commands and deterministic diagnostic series.
// Measure the complete PostToolUse replacement including its safety notice.
// No Codex process, project history, model calls or installed settings involved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { countTokens, encoding } from "../dist/benchmark/tokens.js";
import { expandLog } from "../dist/optimize/logCodec.js";
import { evaluateTool } from "../dist/optimize/logs.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const tsc = join(root, "node_modules/typescript");
const report = {
  version: (await manifest(root)).version, mode: "offline", modelCalls: 0,
  node: process.version, typescript: (await manifest(tsc)).version,
  encoding, scope: "tool body including replacement notice", cases: [],
};
const tmp = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-v21-")));
const cwd = join(tmp, "project");
const env = {
  PATH: dirname(process.execPath) + ":" + process.env.PATH, HOME: tmp, TMPDIR: tmp,
  NIX_IR_HOME: join(tmp, "home"), NIX_IR_LOCAL_ONLY: "1", NO_COLOR: "1",
  npm_config_offline: "true", npm_config_audit: "false", npm_config_update_notifier: "false",
};
const file = (name, data) => writeFile(join(cwd, name), data);
const logCommand = "cat ./events.log";
const event = (command, response) => ({
  hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: response,
});

async function measure(name, command, evidence) {
  const [program, ...args] = command.split(" ");
  const run = spawnSync(program, args, { cwd, env, timeout: 15_000, maxBuffer: 1_000_000 });
  const failed = command !== logCommand;
  assert.ok(!run.error && !run.signal && run.status !== null && (failed ? run.status > 0 : run.status === 0),
    name + " did not produce the expected command status.");
  // Do not strip an unexpected second stream, normalize line endings or drop
  // lines to make a fixture eligible. Compare against the raw bytes captured.
  assert.ok(Boolean(run.stdout.length) !== Boolean(run.stderr.length), name + " expected one output stream.");
  const bytes = run.stdout.length ? run.stdout : run.stderr;
  const text = bytes.toString("utf8");
  const response = { exit_code: run.status, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
  const result = await evaluateTool(event(command, response));
  assert.ok(!("reason" in result), name + " skipped: " + result.reason);
  assert.ok(result.feedback.endsWith(result.body) && Buffer.from(expandLog(result.body)).equals(bytes),
    name + " failed exact reconstruction.");
  if (failed) assert.ok(result.feedback.includes("Exit " + run.status), name + " lost the exit code.");
  assert.ok(evidence.every(value => text.includes(value) && result.body.includes(value)),
    name + " lost a diagnostic or source location.");
  const before = countTokens(text), after = countTokens(result.feedback);
  assert.ok(before === result.before && after === result.after && before > after,
    name + " expected net token savings including the notice.");
  report.cases.push({
    name, source: failed ? "command" : "fixture", exitCode: run.status, bytes: bytes.length,
    before, after, saved: before - after, savedPct: Number((100 * (before - after) / before).toFixed(2)),
    roundTrip: true, evidenceVerified: true,
  });
}

try {
  await mkdir(join(cwd, "node_modules/.bin"), { recursive: true });
  await symlink(join(tsc, "bin/tsc"), join(cwd, "node_modules/.bin/tsc"));
  await file("package.json", JSON.stringify({ private: true, scripts: {
    build: "tsc --noEmit --pretty false --skipLibCheck main.ts",
    test: "node --test --test-reporter=tap fail.test.cjs",
  } }));

  const declarations = Array.from({ length: 45 }, (_, i) => 'const entry' + i + ': number = "text";');
  declarations.splice(22, 0, "const total = missingInvoiceTotal;");
  await file("main.ts", declarations.join("\n"));
  await measure("typescript", "npm run build", ["TS2322", "TS2304", "missingInvoiceTotal"]);

  const line = "ERROR payment failed for invoice 12345 while waiting for validation\n";
  await file("fail.test.cjs", [
    'const { test } = require("node:test");',
    'test("invoice total mismatch", () => {',
    "  process.stdout.write(" + JSON.stringify(line) + ".repeat(48));",
    '  require("node:assert/strict").equal(11, 12);',
    "});",
  ].join("\n"));
  await measure("test-failure", "npm test", ["invoice total mismatch", "ERR_ASSERTION", "# fail 1"]);

  await mkdir(join(cwd, "node_modules/demo"));
  await file("node_modules/demo/index.js", 'module.exports = function run(){throw new TypeError("missing item")}');
  await file("crash.cjs", [
    'const run = require("demo");',
    "for(let i=0;i<10;i++){try{run()}catch(e){console.error(e.stack)}}",
    "run();",
  ].join("\n"));
  await measure("node-stack", "node crash.cjs", ["TypeError: missing item", "node_modules/demo/index.js", "crash.cjs:2:", "crash.cjs:3:"]);

  const two = i => String(i).padStart(2, "0");
  const digest = seed => createHash("sha256").update(seed).digest("hex").slice(0, 32);
  const variants = {
    clock: i => "12:20:" + two(i),
    iso: i => "2026-01-15T08:20:" + two(i) + ".010Z",
    line: i => "src/cart.ts:" + i,
    location: i => "src/checkout.ts:" + (100 + i) + ":" + (i + 1),
    tmp: i => "/tmp/run" + i + "/app.ts",
    macTemp: i => "/var/folders/ab/cache/T/run-" + i + "/app.ts",
    requestId: i => "requestId=order-" + two(i),
    uuid: i => digest("uuid-" + i).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/u, "$1-$2-4$3-8$4-$5"),
    hash: i => "hash=" + digest("order-" + i),
  };
  for (const [name, variable] of Object.entries(variants)) {
    // Keep the V2.0.1 clock, source-line and temporary-path fixtures comparable.
    const message = ["clock", "line", "tmp"].includes(name)
      ? "task failed at checkout" : "failed to validate invoice before submitting order to checkout service";
    const rows = Array.from({ length: 50 }, (_, i) => "ERROR " + variable(i) + " " + message + "\n");
    await file("events.log", rows.join(""));
    await measure(name, logCommand, [message, rows[0], rows.at(-1)]);
  }

  const common = line.repeat(48);
  const conflict = { exit_code: 0, stdout: common + "ERROR unique first\n", output: common + "ERROR unique second\n" };
  const snapshot = structuredClone(conflict);
  const pass = await evaluateTool(event(logCommand, conflict));
  assert.ok(pass.reason === "conflicting_output_fields" && !("feedback" in pass) &&
    conflict.stdout === snapshot.stdout && conflict.output === snapshot.output, "Conflicting fields must pass unchanged.");
  report.conflict = { reason: pass.reason, originalIntact: true };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(tmp, { recursive: true, force: true });
}
