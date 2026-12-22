// Recalculate the published comparison without a model request or local settings.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const report = JSON.parse(await readFile(new URL("../benchmarks/v3.3-live.json", import.meta.url), "utf8"));
const arms = ["baseline", "optimized"];
const fields = ["input", "output", "cached", "uncached", "total"];
assert.equal(report.version, "3.3.0");
assert.equal(report.scenario, "nonGitAndDiagnostics");
assert.equal(report.mode, "live");
assert.equal(report.pairs.length, 2);

function checkTotals(record, before, after) {
  assert.equal(record.saved, before - after);
  assert.equal(record.savedPct, Number(((before - after) * 100 / before).toFixed(2)));
}

for (const [i, pair] of report.pairs.entries()) {
  assert.deepEqual(pair.order, i === 0 ? arms : [...arms].reverse());
  for (const name of arms) {
    const run = pair[name], enabled = name === "optimized";
    assert.equal(run.filesVerified, true);
    assert.equal(run.evidenceVerified, true);
    assert.equal(run.postHooks, 4);
    assert.equal(run.edits, 2);
    assert.equal(run.roundTrip, enabled ? true : null);
    assert.equal(run.responses, run.snapshots.length);
    assert.deepEqual(run.usage, run.snapshots.at(-1));
    for (const [j, s] of run.snapshots.entries()) {
      for (const k of fields) assert.ok(Number.isSafeInteger(s[k]) && s[k] >= 0);
      assert.ok(s.total > (run.snapshots[j - 1]?.total ?? 0));
      assert.equal(s.input + s.output, s.total);
      assert.equal(s.uncached + s.cached, s.input);
    }
    const groups = [run.logs, run.duplicate, run.changed];
    for (const part of groups) {
      assert.equal(part.folds, Number(enabled));
      assert.equal(part.saved, part.before - part.after);
    }
    for (const key of ["before","after","folds","saved"]) {
      assert.equal(run.automatic[key], groups.reduce((sum, group) => sum + group[key], 0));
    }
    assert.equal(run.automatic.commands, enabled ? 4 : 0);
    assert.deepEqual(run.automatic, report.preflight[name].automatic);
  }
  checkTotals(pair, pair.baseline.usage.total, pair.optimized.usage.total);
}

for (const name of arms) {
  for (const key of fields) {
    const total = report.pairs.reduce((sum, pair) => sum + pair[name].usage[key], 0);
    assert.equal(report.aggregate[name][key], total);
  }
}
checkTotals(report.aggregate, report.aggregate.baseline.total, report.aggregate.optimized.total);
console.log(JSON.stringify(report.aggregate));
