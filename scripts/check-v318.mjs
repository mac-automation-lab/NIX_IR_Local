// Offline validation of the native usage ledger and the separate o200k_base
// observations from both arms. Never add tool tokens to native model usage.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {metadata as prior,verify as paired} from "./check-v316.mjs";

export const metadata={...prior,versions:{base:"3.17.0",candidate:"3.18.0"}};
const arms=["base","candidate"];
const categories=["full","range","search","check","shell","exec","edit","agent","other"];
const exact=(value,keys)=>assert.deepEqual(Object.keys(value).sort(),[...keys].sort());
const count=n=>Number.isSafeInteger(n) && n>=0 && n<=1e9;

export function toolsFor(traces,pairs,key) {
  const summary={turns:0,partial:0,unavailable:0,requests:0,outputs:0,unknown:0,tokens:0,
    large:0,largeRequests:0,duplicates:0,failures:0,unmatched:0,trailing:0,second:0,secondUncached:0,byTool:{}};
  for (const [i,pair] of pairs.entries()) {
    exact(traces[i],arms);
    const t=traces[i][key], arm=pair[key];
    if (t===null) { summary.unavailable++; continue; }
    exact(t,["encoding","requests","partial","unmatchedCalls","trailingOutputs","duplicateResponses"]);
    assert.equal(t.encoding,"o200k_base");
    assert.ok([t.unmatchedCalls,t.trailingOutputs,t.duplicateResponses].every(count));
    assert.ok(typeof t.partial==="boolean" && Array.isArray(t.requests));
    assert.equal(t.requests.length,arm.records.length-arm.childRecords.reduce((a,b)=>a+b,0));
    summary.turns++;
    summary.unmatched+=t.unmatchedCalls;
    summary.trailing+=t.trailingOutputs;
    if (t.partial) summary.partial++;
    if (t.unmatchedCalls || t.trailingOutputs) assert.ok(t.partial);
    for (const [n,r] of t.requests.entries()) {
      exact(r,["index","usage","outputs"]);
      assert.equal(r.index,n+1);
      assert.deepEqual(r.usage,arm.records[n]);
      assert.ok(Array.isArray(r.outputs));
      summary.requests++;
      if (n===1) summary.secondUncached+=r.usage.uncached;
      let total=0;
      for (const o of r.outputs) {
        exact(o,["tool","matched","failed","duplicate","bytes","tokens","oversized"]);
        assert.ok(categories.includes(o.tool) && [o.matched,o.failed,o.duplicate].every(b=>typeof b==="boolean"));
        assert.ok(o.bytes===null || count(o.bytes));
        assert.ok(o.tokens===null ? o.oversized===null : count(o.tokens) && count(o.bytes) && o.tokens<=o.bytes && o.oversized===(o.tokens>2048));
        if (!o.matched || o.tokens===null) assert.ok(t.partial);
        summary.outputs++;
        if (o.failed) summary.failures++;
        if (o.duplicate) summary.duplicates++;
        if (o.oversized) summary.large++;
        if (o.tokens===null) { summary.unknown++; continue; }
        const entry=summary.byTool[o.tool]??={outputs:0,tokens:0};
        entry.outputs++; entry.tokens+=o.tokens;
        total+=o.tokens;
      }
      if (total>2048) summary.largeRequests++;
      summary.tokens+=total;
      if (n===1) summary.second+=total;
    }
  }
  return summary;
}

export function verify(data) {
  return verifyMeasured(data,metadata);
}

// Validate completed arms even when only a pilot has been saved.
export function measuredTools({traces,pairs}) {
  assert.ok(Array.isArray(traces) && traces.length===pairs.length);
  for(const pair of pairs) for (const k of arms)
    assert.ok(["complete","quality"].includes(pair[k].stage) && pair[k].records.length);
  return Object.fromEntries(arms.map(k=>[k,toolsFor(traces,pairs,k)]));
}

export function verifyMeasured(data,expected) {
  const {traces,...usage}=data;
  const result=paired(usage,expected);
  assert.equal(usage.pairs.length,expected.plannedPairs);
  const tools=measuredTools(data);
  const {base,candidate}=result.allAttempts;
  const hitRate=x=>100*x.cached/x.input;
  const cache={base:hitRate(base),candidate:hitRate(candidate),
    deltaPoints:hitRate(candidate)-hitRate(base),maintained:hitRate(candidate)>=hitRate(base)};
  return {...result,mode:usage.mode,cache,tools,fewerResponses:candidate.responses<base.responses};
}

if(resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length<=3);
  const file=process.argv[2]??new URL("../benchmarks/v3.18-live.json",import.meta.url);
  console.log(JSON.stringify({verified:true,...verify(JSON.parse(await readFile(file,"utf8")))}));
}
