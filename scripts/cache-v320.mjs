// Descriptive only. Do not use the cache-matched subset for a release
// decision. The complete ledger and its original ordering are authoritative.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {verify} from "./check-v320.mjs";

const sum = (rows,key) => rows.reduce((total,r)=>total+r[key],0);
function usage(rows,weights) {
  const input=sum(rows,"input"), cached=sum(rows,"cached"), uncached=sum(rows,"uncached");
  const output=sum(rows,"output"), total=sum(rows,"total");
  assert.equal(input,cached+uncached);
  assert.equal(total,input+output);
  return {responses:rows.length,input,cached,uncached,output,total,
    hitPct:input===0?null:100*cached/input,
    credits:(cached*weights.cached+uncached*weights.uncached+output*weights.output)/1e6};
}

export function cacheBreakdown(pairs,weights) {
  const group = rows => {
    const result={pairs:rows.length};
    for (const key of ["base","candidate"]) {
      const arms=rows.map(p=>p[key]);
      const first=arms.map(a=>a.records[0]);
      assert.ok(first.every(Boolean),"Missing first response");
      result[key]={
        zeroFirstHits:first.filter(r=>r.cached===0).length,
        first:usage(first,weights),later:usage(arms.flatMap(a=>a.records.slice(1)),weights),
        all:usage(arms.flatMap(a=>a.records),weights),
      };
    }
    return result;
  };
  const same=pairs.filter(p=>p.base.records[0]?.cached===p.candidate.records[0]?.cached);
  return {
    all:group(pairs),equalFirstCached:group(same),
    changedFirstCached:group(pairs.filter(p=>!same.includes(p))),
  };
}

// An accounting identity, not a counterfactual savings estimate. Report
// model input volume, hit volume and generation separately in integer
// microcredits so cache misses cannot be mistaken for longer prompts.
export function changes({base, candidate}, weights) {
  const delta = (stage,field) => candidate[stage][field] - base[stage][field];
  const volume = delta("first","input");
  const lostHits = -delta("first","cached") || 0;
  const later = delta("later","uncached");
  const total = delta("all","uncached");
  assert.equal(volume+lostHits+later,total);
  const components = {
    firstInput: volume*weights.uncached,
    firstCache: lostHits*(weights.uncached-weights.cached),
    laterInput: later*weights.uncached+delta("later","cached")*weights.cached,
    output: delta("all","output")*weights.output,
  };
  const microcredits=Object.values(components).reduce((sum,n)=>sum+n,0);
  assert.equal(microcredits,Math.round(delta("all","credits")*1e6)||0);
  return {uncached:{firstVolume:volume,firstLostHits:lostHits,later,total},
    microcredits:{...components,total:microcredits}};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  const next=["--v321","--v322","--v323"].includes(process.argv[2]) && process.argv[2].slice(2);
  const path=process.argv[next?3:2]??new URL(next?"../benchmarks/v3."+next.slice(2)+"-live.json":"../benchmarks/v3.20-live.json",import.meta.url);
  const data=JSON.parse(await readFile(path,"utf8"));
  const result=next?(await import("./check-"+next+".mjs")).verify(data):verify(data);
  assert.equal(result.mode,"live");
  const rows=cacheBreakdown(data.pairs,data.weightsPerMillion);
  for (const key of ["base","candidate"]) {
    const measured=result.allAttempts[key];
    assert.equal(rows.all[key].all.total,measured.total);
    assert.equal(rows.all[key].all.uncached,measured.uncached);
    assert.equal(rows.all[key].all.credits,measured.estimatedCredits);
  }
  const output=next?{...rows,candidateMinusBase:changes(rows.all,data.weightsPerMillion)}:rows;
  console.log(JSON.stringify(output,null,2));
}
