import assert from "node:assert/strict";
import test from "node:test";
import {cacheBreakdown,changes} from "./cache-v320.mjs";
const weights={uncached:200,cached:10,output:1000};
const row=(input,cached,output=10)=>({input,cached,uncached:input-cached,output,total:input+output});
const run=(...records)=>({records});

test("weights cache by input and includes later, failed and cold responses",()=>{
  const a=run(row(100,50),row(300,300)), b=run(row(200,50)), cold=run(row(400,0));
  const result=cacheBreakdown([{base:a,candidate:b},{base:cold,candidate:b}],weights);
  assert.equal(result.all.base.all.hitPct,43.75);
  assert.equal(result.all.base.first.uncached,450);
  assert.equal(result.all.base.zeroFirstHits,1);
  assert.equal(result.all.base.all.credits,0.1235);
  assert.equal(result.equalFirstCached.pairs,1);
  assert.equal(result.changedFirstCached.base.all.total,410);
  assert.equal(result.changedFirstCached.base.later.hitPct,null);
  assert.equal(result.all.candidate.all.responses,2);
});
test("rejects empty response sets and inconsistent totals",()=>{
  const a=run(row(100,50));
  for (const bad of [run(),run({...row(100,50),total:111}),run({...row(100,50),uncached:49})])
    assert.throws(()=>cacheBreakdown([{base:a,candidate:bad}],weights));
});

test("separates prompt changes, miss volume, output and later usage exactly",()=>{
  const base=run(row(10_000,8192),row(10_200,10_000));
  const candidate=run(row(9_900,0),row(10_100,10_000,12));
  const analyze=(base,candidate)=>changes(cacheBreakdown([{base,candidate}],weights).all,weights);
  const result=analyze(base,candidate);
  assert.deepEqual(result.uncached,{firstVolume:-100,firstLostHits:8192,later:-100,total:7992});
  assert.deepEqual(result.microcredits,{firstInput:-20000,firstCache:1556480,laterInput:-20000,output:2000,total:1518480});
  assert.equal(analyze(candidate,base).microcredits.total,-result.microcredits.total);
  assert.equal(analyze(candidate,candidate).microcredits.total,0);
});
