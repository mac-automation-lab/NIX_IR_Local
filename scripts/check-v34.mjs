// Audit totals only. This never loads the original workspace or invokes a model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const report = JSON.parse(await readFile(new URL("../benchmarks/v3.4-live.json", import.meta.url), "utf8"));
assert.equal(report.mode, "live");
assert.equal(report.version, "3.4.0");
const arms = ["baseline", "optimized"];
const tasks = ["responsive-style", "number-format"];
const usage = ["input", "output", "cached", "uncached", "total"];
const counters = ["addedTokens", "toolCalls", "patches", "failedCommands", "responses", "folds"];
const count = n => assert.ok(Number.isSafeInteger(n) && n >= 0);

assert.equal(report.pairs.length, tasks.length * 2);
for (const [i, pair] of report.pairs.entries()) {
  assert.equal(pair.task, tasks[Math.floor(i / 2)]);
  assert.deepEqual(pair.order, i % 2 ? [...arms].reverse() : arms);
  assert.equal(pair.sameEdits, true);
  for (const arm of arms) {
    const run = pair[arm], on = arm === "optimized";
    for (const field of usage) count(run.usage[field]);
    for (const field of counters) count(run[field]);
    assert.equal(run.validated, true);
    assert.equal(run.verificationPassed, true);
    assert.equal(run.sourceSupplied, on);
    assert.equal(run.addedTokens > 0, on);
    assert.ok(run.patches > 0 && run.responses > 0 && run.toolCalls > run.patches + run.failedCommands);
    const { input, output, cached, uncached, total } = run.usage;
    assert.equal(cached + uncached, input);
    assert.equal(input + output, total);
    assert.ok(total > 0);
  }
}

function summarize(pairs) {
  const [off, on] = arms.map(arm => {
    const totals = Object.fromEntries([...usage, ...counters].map(key => [key, 0]));
    for (const pair of pairs) {
      const run = pair[arm];
      for (const key of usage) totals[key] += run.usage[key];
      for (const key of counters) totals[key] += run[key];
    }
    return totals;
  });
  const saved = off.total - on.total;
  const savedPct = Number((100 * saved / off.total).toFixed(2));
  return { off, on, saved, savedPct, meets20Pct: saved * 5 >= off.total };
}

const { off, on, ...computed } = summarize(report.pairs);
assert.deepEqual(computed, report.summary);
for (const task of tasks) {
  const s = summarize(report.pairs.filter(pair => pair.task === task));
  console.log(task, s.off.total, "→", s.on.total, s.savedPct + "%");
}
console.log({ off, on, ...computed });
