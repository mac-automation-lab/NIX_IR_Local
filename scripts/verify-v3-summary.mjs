// node scripts/verify-v3-summary.mjs <six JSON paths> > benchmarks/v3.0-live.json
// No filtering or averaging percentages. The acceptance denominator includes
// the no-lookup control and both turns of each multi-file task.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const paths = process.argv.slice(2);
assert.equal(paths.length, 6, "Supply one live result per scenario and order (six JSON files).");
const names = ["single", "multi", "control"], variants = ["baseline", "optimized"];
const measurements = ["input", "cached", "uncached", "output", "total"];
const runs = await Promise.all(paths.map(async p => JSON.parse(await readFile(p, "utf8"))));
const { version, workerSha256, host, model } = runs[0];
assert.ok([version, host, model].every(x => typeof x === "string" && x.length));
assert.match(workerSha256, /^[a-f0-9]{64}$/);
const count = x => assert.ok(Number.isSafeInteger(x) && x >= 0, "Invalid measurement.");
const sum = values => {
  const result = values.reduce((a, b) => a + b, 0);
  count(result);
  return result;
};
const percent = (a, b) => Number((100 * a / b).toFixed(2));
const check = u => {
  for (const k of measurements) count(u[k]);
  assert.ok(u.input && u.output);
  assert.equal(u.total, u.input + u.output);
  assert.equal(u.input, u.uncached + u.cached);
};

function validate(arm, scenario, key) {
  const { usage, snapshots, turns } = arm;
  assert.ok(arm.filesVerified && arm.evidenceVerified && arm.sameThread);
  assert.equal(arm.previousConstraintVerified, scenario === "multi" ? true : null);
  assert.equal(turns.length, scenario === "multi" ? 2 : 1);
  assert.equal(snapshots.length, arm.responses);
  for (const k of ["responses", "shellCalls", "postHooks", "patches", "failedInspections"]) count(arm[k]);
  assert.ok(arm.patches >= 1 && arm.failedInspections <= arm.shellCalls);
  check(usage);
  assert.deepEqual(snapshots.at(-1), usage);
  for (const [i, s] of snapshots.entries()) {
    check(s);
    if (i) {
      for (const k of measurements) assert.ok(s[k] >= snapshots[i - 1][k]);
      assert.ok(s.total > snapshots[i - 1].total);
    }
  }
  let cursor = 0;
  for (const t of turns) {
    count(t.responses);
    count(t.contextTokens);
    assert.equal(typeof t.sourceEvidence, "boolean");
    assert.equal(t.sourceEvidence, key === "optimized" && scenario !== "control" && t === turns.at(-1),
      "Expected targeted source only on the optimized edit turn.");
    if (key === "baseline") assert.equal(t.contextTokens, 0);
    assert.ok(t.responses > 0 && cursor + t.responses <= snapshots.length);
    const prior = snapshots[cursor - 1];
    cursor += t.responses;
    const last = snapshots[cursor - 1];
    check(t.usage);
    for (const k of measurements) assert.equal(t.usage[k], last[k] - (prior?.[k] ?? 0));
  }
  assert.equal(cursor, snapshots.length);
}

const seen = new Set();
for (const r of runs) {
  assert.equal(r.version, version);
  assert.equal(r.host, host);
  assert.equal(r.model, model);
  assert.equal(r.workerSha256, workerSha256);
  assert.equal(r.mode, "live");
  assert.match(r.fixtureSha256, /^[a-f0-9]{64}$/);
  assert.ok(names.includes(r.scenario));
  assert.deepEqual([...r.order].sort(), variants);
  const pair = r.scenario + "-" + r.order[0];
  assert.ok(!seen.has(pair), "Duplicate scenario/order.");
  seen.add(pair);
  for (const key of variants) validate(r[key], r.scenario, key);
  assert.equal(r.saved, r.baseline.usage.total - r.optimized.usage.total);
  assert.equal(r.savedPct, percent(r.saved, r.baseline.usage.total));
}

function aggregate(list) {
  const group = key => {
    const arms = list.map(r => r[key]);
    const counters = Object.fromEntries(measurements.map(k => [k, sum(arms.map(a => a.usage[k]))]));
    const totals = Object.fromEntries(["responses", "shellCalls", "failedInspections", "patches"].map(k =>
      [k, sum(arms.map(a => a[k]))]));
    return { ...counters, ...totals, cacheHitPct: percent(counters.cached, counters.input),
      turns: sum(arms.map(a => a.turns.length)),
      sourceEvidenceTurns: arms.flatMap(a => a.turns).filter(t => t.sourceEvidence).length };
  };
  const baseline = group("baseline"), optimized = group("optimized");
  const saved = baseline.total - optimized.total;
  const responsesSaved = baseline.responses - optimized.responses;
  return { pairs: list.length, baseline, optimized, saved, savedPct: percent(saved, baseline.total),
    responsesSaved, responsesSavedPct: percent(responsesSaved, baseline.responses) };
}

runs.sort((a, b) => names.indexOf(a.scenario) - names.indexOf(b.scenario) ||
  variants.indexOf(a.order[0]) - variants.indexOf(b.order[0]));
const summary = {
  ...Object.fromEntries(names.map(name => [name, aggregate(runs.filter(r => r.scenario === name))])),
  targeted: aggregate(runs.filter(r => r.scenario !== "control")),
  baselineFirst: aggregate(runs.filter(r => r.order[0] === "baseline")),
  optimizedFirst: aggregate(runs.filter(r => r.order[0] === "optimized")),
  all: aggregate(runs),
};
const { all } = summary;
const threshold = { targetPct: 20, group: "all", reached: 5n * BigInt(all.saved) >= BigInt(all.baseline.total) };
console.log(JSON.stringify({
  version, host, model,
  measurement: "Final cumulative thread input (includes cache hits) plus output per arm. Both arms keep V2.2 optimization on. Only V3 is toggled.",
  threshold, summary, runs,
}, null, 2));
