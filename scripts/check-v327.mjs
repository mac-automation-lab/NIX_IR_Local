// Offline arithmetic only. This never opens conversations or starts a model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const data = JSON.parse(await readFile(new URL("../benchmarks/v3.27-live.json", import.meta.url), "utf8"));
const metrics = ["uncached", "cached", "output", "total", "responses"];
const count = n => assert(Number.isSafeInteger(n) && n >= 0);
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const compare = pairs => Object.fromEntries(metrics.map(key => {
  const off = sum(pairs.map(p => p.off), key);
  const on = sum(pairs.map(p => p.on), key);
  return [key, { off, on, change: on - off, changePct: off ? +((on / off - 1) * 100).toFixed(2) : null }];
}));

assert.equal(data.pairs.length, 4);
for (const [i, pair] of data.pairs.entries()) {
  assert.equal(pair.task, i < 2 ? "range" : "pipes");
  assert.equal(pair.first, i % 2 ? "on" : "off");
  for (const run of [pair.off, pair.on]) {
    for (const key of metrics) count(run[key]);
    assert.equal(run.uncached + run.cached + run.output, run.total);
    assert.equal(run.commands, i < 2 ? 3 : 5);
    assert.equal(run.postHooks, run.commands);
    assert.equal(run.reads, 2);
    assert.equal(run.edits, 1);
    assert(run.exact && run.testsPassed && run.failed === 0);
  }
  assert.equal(pair.off.replacements, 0);
  const { observed, targeted, folded, before, after, reasons } = pair.tools;
  [observed, targeted, folded, before, after, ...Object.values(reasons)].forEach(count);
  assert.equal(pair.on.commands, observed);
  assert.equal(pair.on.replacements, folded);
  assert.equal(folded + Object.values(reasons).reduce((n, v) => n + v, 0), observed);
  assert.equal(targeted, folded + reasons.read_baseline + reasons.short_log);
  assert(before > after && folded <= targeted && targeted <= observed);
}
const tools = data.pairs.map(p => p.tools);
const totals = Object.fromEntries(["observed", "targeted", "folded", "before", "after"].map(k => [k, sum(tools, k)]));
console.log(JSON.stringify({
  range: compare(data.pairs.slice(0, 2)), pipes: compare(data.pairs.slice(2)), all: compare(data.pairs),
  tools: { ...totals, estimatedSavings: totals.before - totals.after },
}, null, 2));
