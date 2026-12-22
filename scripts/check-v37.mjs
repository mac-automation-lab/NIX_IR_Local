import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fields = ["input","cached","uncached","output","total"];
const sum = rows => Object.fromEntries(fields.map(k => [k, rows.reduce((n,r) => n+r[k],0)]));
const weight = n => 200*n.uncached+10*n.cached+1000*n.output;
const rate = (a,b) => a ? Number(((a-b)*100/a).toFixed(2)) : null;
function checkUsage(u) {
  assert.deepEqual(Object.keys(u).sort(),[...fields].sort());
  assert.ok(fields.every(k=>Number.isSafeInteger(u[k]) && u[k]>=0 && u[k]<1e9));
  assert.ok(u.input>0 && u.output>0 && u.input===u.cached+u.uncached && u.total===u.input+u.output);
}
function compare(off,on) {
  const gross = [off.total,off.uncached,weight(off)], net = [on.total,on.uncached,weight(on)];
  return {off,on,standard:{off:weight(off)/1e6,on:weight(on)/1e6},
    reductionPct:{total:rate(gross[0],net[0]),uncached:rate(gross[1],net[1]),credits:rate(gross[2],net[2])},
    allThree20Pct:gross.every((v,i)=>v>0 && 5*net[i]<=4*v)};
}
export function aggregate(pairs) {
  assert.ok(pairs.length===2);
  let passed = 0;
  for (const [i,p] of pairs.entries()) {
    assert.deepEqual(p.order,i===0?["off","on"]:["on","off"]);
    for (const key of p.order) {
      const r=p[key];
      assert.equal(r.verified,true);
      for (const scope of ["parent","reviewer"]) checkUsage(r[scope]);
      assert.deepEqual(r.total,sum([r.parent,r.reviewer]));
    }
    if (compare(p.off.total,p.on.total).allThree20Pct) passed++;
  }
  const both = scope => compare(...["off","on"].map(k=>sum(pairs.map(p=>p[k][scope]))));
  return {valid:true,wire:true,childIncluded:true,runs:pairs.length*2,passed,
    ...both("total"),parent:both("parent"),reviewer:both("reviewer")};
}
export function runCounters(parent,reviewer) {
  checkUsage(parent);checkUsage(reviewer);
  return {parent,reviewer,total:sum([parent,reviewer]),verified:true};
}
if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  const record=process.argv[2]==="--record-menu";
  assert.ok(process.argv.length===(record?3:2));
  const data=JSON.parse(await readFile(new URL("../benchmarks/v3.7-live.json",import.meta.url),"utf8"));
  assert.equal(data.version,"3.7.0");
  assert.equal(data.scenario,"release");
  assert.equal(data.mode,"controlled-replay");
  assert.equal(data.estimatedOnly,true);
  assert.deepEqual(data.weightsPerMillion,{uncached:200,cached:10,output:1000});
  assert.ok(["gpt-6.2-astra","gpt-6.3-astra"].includes(data.model));
  assert.ok(data.fixture.destinations===2 && data.fixture.files===13 && data.fixture.tests===1033);
  assert.ok(data.fixture.folds>0 && data.fixture.before-data.fixture.after===data.fixture.saved && data.fixture.saved>0);
  assert.deepEqual(data.aggregate,aggregate(data.pairs));
  if(record) {
    const {recordRelease}=await import("../dist/optimize/comparison.js");
    await recordRelease(process.env.NIX_IR_HOME||join(homedir(),".nix-ir"),data);
  }
  console.log(JSON.stringify({verified:true,recorded:record,...data.aggregate}));
}
