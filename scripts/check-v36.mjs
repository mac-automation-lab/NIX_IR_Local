// Offline recomputation from counterbalanced pairs. No workspace or model access.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && ["--record-menu", "--pilot"].includes(args[0])),
  "Expected [--record-menu | --pilot]");
const pilot = args[0] === "--pilot";
const record = args[0] === "--record-menu";
const sample = pilot ? "../benchmarks/v3.6-pilot.json" : "../benchmarks/v3.6-live.json";
const report = JSON.parse(await readFile(new URL(sample, import.meta.url), "utf8"));
const { tasks, aggregate, host, ...meta } = report;
assert.match(host, /^codex-cli \d+\.\d+\.\d+$/);
assert.deepEqual(meta, {
  version: "3.6.0", model: "gpt-6.2-astra", effort: "medium",
  weightsPerMillion: { uncached: 200, cached: 10, output: 1000 },
  estimatedOnly: true, totalIncludesCached: true, firstIsFirstDistinctUsageUpdate: true,
});
assert.deepEqual(Object.keys(tasks).sort(), ["css", "javascript"]);

const rates = ["input", "cached", "uncached", "output", "total", "toolCalls", "responses", "firstUncached", "laterUncached"];
const counts = [...rates, "shellCalls", "patches", "addedTokens", "folds", "savedBody", "failedActions",
  "noInitialCache", "withSource", "firstInput", "firstCached", "contextRuns"];
const units = x => x.uncached * 200 + x.cached * 10 + x.output * 1000;
const pct = (a, b) => a ? Number((100 * (a - b) / a).toFixed(2)) || 0 : null;
// Test integer counts before rounding. A zero baseline cannot demonstrate savings.
const gate = (a, b) => a ? (a - b) * 5 >= a : null;

function verifyRun(x) {
  assert.deepEqual(Object.keys(x).sort(), [...counts, "estimatedCredits"].sort());
  for (const k of counts) assert.ok(Number.isSafeInteger(x[k]) && x[k] >= 0 && x[k] <= 1e10, k);
  assert.equal(x.input, x.cached + x.uncached);
  assert.equal(x.total, x.input + x.output);
  assert.equal(x.firstInput, x.firstCached + x.firstUncached);
  assert.ok(x.firstInput > 0 && x.firstCached <= x.cached && x.firstInput <= x.input);
  assert.equal(x.uncached, x.firstUncached + x.laterUncached);
  assert.equal(x.noInitialCache, Number(!x.firstCached));
  assert.equal(x.contextRuns, Number(x.addedTokens > 0));
  assert.ok(x.withSource <= x.contextRuns && x.addedTokens <= x.firstInput);
  assert.equal(x.toolCalls, x.shellCalls + x.patches);
  assert.ok(x.patches && x.shellCalls && x.toolCalls - x.failedActions >= 2 && x.responses);
  assert.equal(x.estimatedCredits, units(x) / 1e6);
}

function compare(off, on) {
  const a = units(off), b = units(on);
  const reductionsPct = Object.fromEntries(rates.map(k => [k, pct(off[k], on[k])]));
  reductionsPct.estimatedCredits = pct(a, b);
  const meets20Pct = { total: gate(off.total, on.total), uncached: gate(off.uncached, on.uncached), estimatedCredits: gate(a, b) };
  return {
    firstInputDelta: on.firstInput - off.firstInput, firstCachedDelta: on.firstCached - off.firstCached,
    firstUncachedDelta: on.firstUncached - off.firstUncached, laterUncachedDelta: on.laterUncached - off.laterUncached,
    saved: off.total - on.total, savedPct: reductionsPct.total, savedUncached: off.uncached - on.uncached,
    savedEstimatedCredits: (a - b) / 1e6, reductionsPct, meets20Pct,
    allThree20Pct: Object.values(meets20Pct).every(Boolean),
    noUncachedIncrease: on.uncached <= off.uncached, noEstimatedCreditIncrease: b <= a,
  };
}

function sum(pairs, arm) {
  const totals = Object.fromEntries(counts.map(k => [k, pairs.reduce((s, p) => s + p[arm][k], 0)]));
  return { ...totals, estimatedCredits: units(totals) / 1e6 };
}

function summarize(pairs) {
  const off = sum(pairs, "off"), on = sum(pairs, "on");
  return {
    valid: true, wire: true, runs: 2 * pairs.length, sameBytes: pairs.every(p => p.sameBytes),
    off, on, ...compare(off, on),
  };
}

const all = [];
for (const name of ["css", "javascript"]) {
  const { pairs, ...task } = tasks[name];
  assert.ok(Array.isArray(pairs) && pairs.length === 2);
  for (const [i, pair] of pairs.entries()) {
    const { off, on, sameBytes, ...result } = pair;
    verifyRun(off);
    verifyRun(on);
    assert.equal(typeof sameBytes, "boolean");
    assert.ok(!off.addedTokens && !off.withSource && !off.folds && !off.savedBody);
    assert.equal(on.withSource, 1);
    assert.ok(on.addedTokens <= 256 && on.addedTokens === pairs[0].on.addedTokens);
    const onFirst = (name === "javascript") !== (i === 1);
    assert.deepEqual(result, {
      order: onFirst ? ["ON", "OFF"] : ["OFF", "ON"], valid: true, wire: true, ...compare(off, on),
    });
    all.push(pair);
  }
  assert.deepEqual(task, summarize(pairs));
}
assert.deepEqual(aggregate, summarize(all));
if (record) {
  const { recordDevelopment } = await import("../dist/optimize/comparison.js");
  await recordDevelopment(process.env.NIX_IR_HOME || join(homedir(), ".nix-ir"), report);
}
console.log(JSON.stringify({ verified: true, pilot, recorded: record,
  pairsMeetingTarget: all.filter(p => p.allThree20Pct).length, ...aggregate }));
