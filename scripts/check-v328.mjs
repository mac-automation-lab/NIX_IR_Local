// Offline only. Row order is cached input, uncached input, model output.
// Sum native model records once, never count a cache hit as a saving.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const fields = ["total","uncached","cached","output","creditsMicro","calls","commands","toolOutput","folds","saved","firstUncached","laterUncached"];
const change = (a,b) => a ? +((a-b)*100/a).toFixed(2) : null;
const weight = {cached:10,uncached:200,output:1000};
const valid = x => Number.isSafeInteger(x) && x >= 0;
const pct = (a,b) => Object.fromEntries(fields.map(k=>[k,change(a[k],b[k])]));
function one(run) {
  assert(run.records.length>0);
  for (const row of run.records) assert(row.length===3 && row.every(valid));
  for (const field of ["commands","edits","failures","retries","contextBytes","folds","saved","toolOutput"]) assert(valid(run[field]));
  if ("unchanged" in run.checks) assert.equal(Object.keys(run.checks).length,3);
  else assert.equal(Object.keys(run.checks).length,10);
  assert(Object.values(run.checks).every(x=>typeof x==="boolean"));
  assert.equal(run.commands,run.folds+Object.values(run.reasons).reduce((n,x)=>n+x,0));
  assert(Object.values(run.reasons).every(valid));
  if (run.operations) {
    assert(Object.values(run.operations).every(valid));
    assert(run.operations.combined <= run.operations.exec && valid(run.added));
    assert.equal(run.added>0,run.contextBytes>0);
  }
  const [cached,uncached,output] = [0,1,2].map(i=>run.records.reduce((acc,row)=>acc+row[i],0));
  return {
    total:cached+uncached+output,uncached,cached,output,
    creditsMicro:cached*weight.cached+uncached*weight.uncached+output*weight.output,
    calls:run.records.length,commands:run.commands,toolOutput:run.toolOutput,
    folds:run.folds,saved:run.saved,firstUncached:run.records[0][1],
    firstInput:run.records[0][0]+run.records[0][1],
    firstCached:run.records[0][0],laterUncached:uncached-run.records[0][1],
    ...(run.operations && {combined:run.operations.combined,reads:run.operations.reads,added:run.added}),
    quality:Number(Object.values(run.checks).every(Boolean)),
    passed:Object.values(run.checks).filter(Boolean).length,failures:run.failures,
  };
}
function sum(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(k=>[k,rows.reduce((n,x)=>n+x[k],0)]));
}
function analyze(data) {
  assert.equal(data.model,"gpt-6.3-astra");
  assert.equal(data.effort,"medium");
  const a="3.27.0", b="3.28.0";
  assert.deepEqual(data.runs.map(r=>r.version),[a,b,b,a,b,a,a,b]);
  const pairs=[];
  for (let i=0;i<8;i+=2) {
    const pair=data.runs.slice(i,i+2);
    const left=pair.find(r=>r.version===a), right=pair.find(r=>r.version===b);
    assert.equal(left.contextBytes,0);
    assert(right.contextBytes>0);
    const base=one(left),candidate=one(right);
    pairs.push({base,candidate,percent:pct(base,candidate),firstCache:[left.records[0][0],right.records[0][0]]});
  }
  const summarize = set => {
    if (!set.length) return null;
    const base=sum(set.map(p=>p.base)),candidate=sum(set.map(p=>p.candidate));
    return {n:set.length,base,candidate,percent:pct(base,candidate)};
  };
  return {all:summarize(pairs),sameInitialCache:summarize(pairs.filter(p=>p.firstCache[0]===p.firstCache[1])),
    pairs:pairs.map(p=>({calls:[p.base.calls,p.candidate.calls],firstCache:p.firstCache,percent:p.percent}))};
}
function reads(data) {
  assert.deepEqual(data.runs.map(r=>r.version),["3.27.0","3.28.0"]);
  const [a,b]=data.runs.map(run=>{
    assert.deepEqual(run.checks,{unchanged:true,twice:true,onlyTarget:true});
    assert.equal(run.commands,2);
    assert.equal(run.edits,0);
    assert.equal(run.added,0);
    return one(run);
  });
  return {base:a,candidate:b,percent:pct(a,b)};
}
const file=process.argv[2] || new URL("../benchmarks/v3.28-live.json", import.meta.url);
const data=JSON.parse(await readFile(file,"utf8"));
const report=data.runs ? (data.runs.length===2 && "unchanged" in data.runs[0].checks ? reads(data) : analyze(data)) : {
  initial:analyze(data.initial),intermediate:analyze(data.intermediate),final:analyze(data.final),
  intermediateReadProbe:reads(data.intermediateReadProbe),readProbe:reads(data.readProbe),
};
console.log(JSON.stringify({estimatePerMillion:weight,...report},null,2));
