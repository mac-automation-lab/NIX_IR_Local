import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregate } from "./check-v37.mjs";
import { order } from "./release-run.mjs";

const record=process.argv[2]==="--record-menu";
assert.equal(process.argv.length,record?3:2);
const data=JSON.parse(await readFile(new URL("../benchmarks/v3.9-live.json",import.meta.url),"utf8"));
assert.equal(data.version,"3.9.0");
assert.equal(data.mode,"release-evidence");
assert.equal(data.scenario,"release");
assert.equal(data.github,true);
assert.equal(data.effort,"medium");
assert.equal(data.estimatedOnly,true);
assert.deepEqual(data.weightsPerMillion,{uncached:200,cached:10,output:1000});
assert.ok(["gpt-6.3-astra","gpt-6.2-astra"].includes(data.model));
assert.deepEqual(data.aggregate,aggregate(data.pairs));
const stats={off:{calls:0,review:0,firstCached:[]},on:{calls:0,review:0,firstCached:[]}};
const initial=data.pairs[0].off;
assert.equal(initial.patchDigest,"cb86c31272049462dc53a7de5960750864b72a66857bb788dc80b7d96d06a5f5");
assert.equal(initial.patchTokens,5817);
for(const pair of data.pairs)for(const key of pair.order){
  const r=pair[key];
  assert.ok(r.localRefs===2 && r.githubDryRuns===2 && r.tests===1033 && r.files===13);
  assert.ok(Number.isSafeInteger(r.promptTokens) && r.promptTokens>0 && r.promptTokens===data.pairs[0][key].promptTokens);
  assert.equal(r.patchDigest,initial.patchDigest);
  assert.equal(r.patchTokens,initial.patchTokens);
  assert.deepEqual(r.evidence.map(x=>x.step),order);
  for(const [i,row] of r.evidence.entries()) {
    assert.ok([row.raw,row.sent].every(v=>Number.isSafeInteger(v)&&v>0));
    if(row.step==="compare" && key==="on") assert.equal(row.sent,222);
    if(row.step!=="checks")assert.equal(row.raw,initial.evidence[i].raw);
    if(key==="on" && ["compare","checks"].includes(row.step))assert.ok(row.sent<row.raw);
    else assert.equal(row.sent,row.raw);
  }
  assert.ok(r.batches.every((n,i)=>Number.isInteger(n)&&n>(r.batches[i-1]??0)));
  assert.ok(r.batches.includes(4)&&r.batches.includes(8)&&r.batches.at(-1)===10);
  assert.equal(r.parentSnapshots.length,r.batches.length+1);
  assert.equal(r.reviewerSnapshots.length,1);
  stats[key].calls+=r.parentSnapshots.length;
  stats[key].review+=r.reviewerSnapshots.length;
  stats[key].firstCached.push([r.parentSnapshots[0].cached,r.reviewerSnapshots[0].cached]);
  for(const role of ["parent","reviewer"]){
    let prev={input:0,output:0,cached:0,uncached:0};
    for(const current of r[role+"Snapshots"]){
      assert.deepEqual(Object.keys(current).sort(),["cached","input","output","total","uncached"]);
      assert.ok(Object.values(current).every(Number.isSafeInteger));
      assert.ok(current.cached>=prev.cached && current.uncached>=prev.uncached &&
        current.input>prev.input && current.output>prev.output && current.total===current.input+current.output &&
        current.cached+current.uncached===current.input);
      prev=current;
    }
    assert.deepEqual(prev,r[role]);
  }
}
const rate=v=>v.cached/v.input*100;
for(const key of ["off","on"])stats[key].hitPct=+rate(data.aggregate[key]).toFixed(2);
const preserved=rate(data.aggregate.on)>=rate(data.aggregate.off);
// Diagnostic only. Use the OFF reviewer usage for both arms to cancel
// first-request cache differences on their identical review input.
const raw=data.aggregate;
const adjusted={};
for(const field of ["input","output","cached","uncached","total"])
  adjusted[field]=raw.parent.on[field]+raw.reviewer.off[field];
const change=(a,b)=>+((1-b/a)*100).toFixed(2);
const cost=s=>s.uncached*200+s.cached*10+s.output*1000;
const matchedReview={total:change(raw.off.total,adjusted.total),
  uncached:change(raw.off.uncached,adjusted.uncached),credits:change(cost(raw.off),cost(adjusted)),
  hitPct:+rate(adjusted).toFixed(2)};
if(record){
  const {recordRelease}=await import("../dist/optimize/comparison.js");
  await recordRelease(process.env.NIX_IR_HOME||join(homedir(),".nix-ir"),data);
}
console.log(JSON.stringify({verified:true,recorded:record,cachePreserved:preserved,matchedReview,stats,...data.aggregate}));
