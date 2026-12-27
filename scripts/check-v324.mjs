// Recompute charges and reductions offline. No transcripts or credentials required.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const data = JSON.parse(await readFile(new URL("../benchmarks/v3.24-live.json", import.meta.url), "utf8"));
const { runs, weights } = data;
assert.equal(data.version, "3.24.0");
assert.deepEqual(data.columns, ["cached", "uncached", "output"]);
assert.deepEqual(weights, { cached: 10, uncached: 200, output: 1000 });
assert.deepEqual(runs.map(r => r.round), [1, 2, 3, 4, 5, 6]);
assert.deepEqual(runs.map(r => r.candidate), [1, 1, 2, 3, 4, 5]);

const keys = ["total", "cached", "uncached", "creditsMicro"];
function calculate(arm) {
  const rows = arm.stages.flat();
  assert.equal(arm.stages.length, 4);
  assert(arm.stages.every(stage => stage.length));
  assert(rows.every(r => r.length === 3 && r.every(n => Number.isSafeInteger(n) && n >= 0)));
  const sum = i => rows.reduce((n, row) => n + row[i], 0);
  const [cached, uncached, output] = [0, 1, 2].map(sum);
  const total = cached + uncached + output;
  const creditsMicro = cached * weights.cached + uncached * weights.uncached + output * weights.output;
  const counts = { total, cached, uncached, output, creditsMicro, calls: rows.length };
  for (const [key, amount] of Object.entries(counts)) assert.equal(arm[key], amount, key);
  assert(arm.checks.common === 25 && arm.checks.unit > 0 && arm.checks.unitFailed === 0);
  const firstUncached = arm.stages.reduce((n, stage) => n + stage[0][1], 0);
  return { ...counts, firstUncached, followUpUncached: uncached - firstUncached };
}

function compare(group) {
  const sum = (side, key) => group.reduce((n, row) => n + row[side][key], 0);
  return Object.fromEntries(keys.map(key => {
    const baseline = sum("off", key), candidate = sum("on", key);
    assert(baseline > 0);
    return [key, {
      reductionPct: Number((100 * (baseline - candidate) / baseline).toFixed(2)),
      halved: 2 * candidate <= baseline,
    }];
  }));
}
const paired = runs.map(({ round, off, on }) => {
  const { before, after, saved } = on.toolFolds;
  assert.equal(before - after, saved);
  return { round, off: calculate(off), on: calculate(on) };
});
const final = paired.at(-1);
console.log(JSON.stringify({
  final, comparison: compare([final]), priorFive: compare(paired.slice(0, -1)),
  allSix: compare(paired), creditsEstimated: true,
}, null, 2));
