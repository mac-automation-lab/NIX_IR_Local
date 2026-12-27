// Supplemental, descriptive analysis only. The predeclared decision rule
// and all pass/fail results remain in check-v314.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkReport, metadata, types } from "./check-v314.mjs";

const variants = ["base", "candidate"];
const { weightsPerMillion: weights } = metadata;
const creditWeight = usage => usage.uncached * weights.uncached +
  usage.cached * weights.cached + usage.output * weights.output;
const metrics = { total: u => u.total, uncached: u => u.uncached, credits: creditWeight };
const reduction = (a, b) => a ? 100 * (a - b) / a : null;
const sum = values => values.reduce((a, b) => a + b, 0);
const median = sorted => {
  const center = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[center] : (sorted[center - 1] + sorted[center]) / 2;
};

export function describe(report, expected = metadata) {
  const checked = checkReport(report, expected);
  assert.equal(checked.scheduled, metadata.plannedPairs);
  const { pairs } = report;
  const inputs = {};
  for (const key of variants) {
    const arms = pairs.map(p => p[key]);
    assert.ok(arms.every(a => a.records.length && ["complete", "quality"].includes(a.stage)));
    const total = checked.allAttempts[key];
    const first = sum(arms.map(a => a.records[0].uncached));
    inputs[key] = {
      first, later: total.uncached - first, hitPct: 100 * total.cached / total.input,
      contextCount: arms.filter(a => a.sourceBytes > 0).length,
    };
  }
  const groups = types.map(type => pairs.filter(p => p.type === type));
  const estimates = {};
  for (const [name, metric] of Object.entries(metrics)) {
    const values = groups.map(group => group.map(p => variants.map(k => metric(p[k].usage))));
    const points = values.flat().map(([a, b]) => reduction(a, b));
    // Match draws across metrics. Always keep both arms and the task mix.
    let seed = 3142026;
    const samples = [];
    for (let i = 0; i < 10000; i++) {
      let base = 0, candidate = 0;
      for (const group of values) {
        for (let j = 0; j < group.length; j++) {
          seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
          const [a, b] = group[Math.floor(seed * group.length / 2 ** 32)];
          base += a;
          candidate += b;
        }
      }
      samples.push(reduction(base, candidate));
    }
    samples.sort((a, b) => a - b);
    estimates[name] = {
      medianPairPct: points.includes(null) ? null : median(points.sort((a, b) => a - b)),
      interval95Pct: samples.includes(null) ? null : [samples[249], samples[9749]],
      pairsReduced: points.filter(v => v > 0).length,
    };
  }
  return { scope: "allAttempts", inputs, estimates };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const next = ["--v315","--v316","--v317","--v318","--v319","--v320","--v321","--v322","--v323"].includes(process.argv[2]) && process.argv[2].slice(2);
  const checker = next ? await import("./check-"+next+".mjs") : {metadata};
  const expected = checker.metadata;
  const args = process.argv.slice(next ? 3 : 2);
  assert.ok(args.length <= 1);
  const source = args[0] ?? new URL(next ? "../benchmarks/v3."+next.slice(2)+"-live.json" : "../benchmarks/v3.14-live.json", import.meta.url);
  const report=JSON.parse(await readFile(source,"utf8"));
  let decision={};
  if (["v318","v319","v320","v321","v322","v323"].includes(next)) {
    const {mode,bothOn,deploymentAllowed,blockedBy}=checker.verify(report);
    if (["v320","v321","v322","v323"].includes(next)) decision={mode,bothOn,deploymentAllowed,blockedBy};
    delete report.traces;
  }
  const meta=["v317","v320","v321","v322","v323"].includes(next) && report.mode==="input-only" ?
    checker.inputMetadata??{...expected,mode:"input-only"} : expected;
  console.log(JSON.stringify({...decision,...describe(report,meta)},null,2));
}
