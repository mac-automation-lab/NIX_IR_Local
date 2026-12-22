// Verify published aggregates offline. No private workspace or model request.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && args[0] === "--record-menu"), "Expected [--record-menu]");
const report = JSON.parse(await readFile(new URL("../benchmarks/v3.5-live.json", import.meta.url), "utf8"));
const { tasks, aggregate, version, host, ...meta } = report;
assert.match(version, /^3\.5\.\d+$/);
assert.match(host, /^codex-cli \d+\.\d+\.\d+$/);
assert.deepEqual(meta, {
  model: "gpt-6.2-astra", effort: "medium", weightsPerMillion: { uncached: 200, cached: 10, output: 1000 },
  estimatedOnly: true, totalIncludesCached: true, firstIsFirstDistinctUsageUpdate: true,
});
assert.deepEqual(Object.keys(tasks).sort(), ["css", "javascript"]);

const rates = ["input", "cached", "uncached", "output", "total", "toolCalls", "responses", "firstUncached", "laterUncached"];
const counts = [...rates, "shellCalls", "patches", "addedTokens", "folds", "savedBody",
  "failedActions", "noInitialCache", "withSource", "firstInput", "firstCached"];
const cost = x => x.uncached * 200 + x.cached * 10 + x.output * 1000;
const pct = (a, b) => a ? Number((100 * (a - b) / a).toFixed(2)) || 0 : null;
// Compare unrounded counts. A missed target is still a valid measurement.
const gate = (a, b) => a ? (a - b) * 5 >= a : null;

function verifyArm(x, n) {
  assert.deepEqual(Object.keys(x).sort(), [...counts, "estimatedCredits"].sort());
  for (const k of counts) assert.ok(Number.isSafeInteger(x[k]) && x[k] >= 0 && x[k] <= 1e10, k);
  assert.equal(x.input, x.cached + x.uncached);
  assert.equal(x.total, x.input + x.output);
  assert.equal(x.firstInput, x.firstCached + x.firstUncached);
  assert.ok(x.firstInput >= n && x.firstCached <= x.cached);
  assert.equal(x.uncached, x.firstUncached + x.laterUncached);
  assert.equal(x.toolCalls, x.shellCalls + x.patches);
  assert.ok(x.patches >= n && x.shellCalls >= n && x.toolCalls - x.failedActions >= 2 * n);
  assert.ok(x.responses >= n && x.noInitialCache <= n && x.withSource <= n);
  assert.equal(x.estimatedCredits, cost(x) / 1e6);
}

function verify({ off, on, sameBytes, ...summary }, n) {
  assert.equal(typeof sameBytes, "boolean");
  verifyArm(off, n);
  verifyArm(on, n);
  assert.ok(!off.addedTokens && !off.withSource && !off.folds && !off.savedBody);
  const a = cost(off), b = cost(on);
  const reductionsPct = Object.fromEntries(rates.map(k => [k, pct(off[k], on[k])]));
  reductionsPct.estimatedCredits = pct(a, b);
  const meets20Pct = { total: gate(off.total, on.total), uncached: gate(off.uncached, on.uncached), estimatedCredits: gate(a, b) };
  assert.deepEqual(summary, {
    valid: true, wire: true, runs: n * 2, saved: off.total - on.total, savedPct: reductionsPct.total,
    savedUncached: off.uncached - on.uncached, savedEstimatedCredits: (a - b) / 1e6,
    reductionsPct, meets20Pct, allThree20Pct: Object.values(meets20Pct).every(Boolean),
    noUncachedIncrease: on.uncached <= off.uncached, noEstimatedCreditIncrease: b <= a,
  });
}

for (const task of Object.values(tasks)) verify(task, 2);
verify(aggregate, 4);
assert.equal(tasks.css.on.withSource, 2);
assert.equal(aggregate.sameBytes, tasks.css.sameBytes && tasks.javascript.sameBytes);
for (const arm of ["off", "on"]) {
  for (const k of counts) assert.equal(aggregate[arm][k], tasks.css[arm][k] + tasks.javascript[arm][k], k);
}
if (args.length) {
  const { recordDevelopment } = await import("../dist/optimize/comparison.js");
  await recordDevelopment(process.env.NIX_IR_HOME || join(homedir(), ".nix-ir"), report);
}
console.log(JSON.stringify({ verified: true, recorded: !!args.length, ...aggregate }));
