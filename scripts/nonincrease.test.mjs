import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {aggregate,counts,empty,plus} from "./check-v314.mjs";
import {verify} from "./check-v321.mjs";
import {assessNonIncrease} from "./nonincrease.mjs";

const ledger=JSON.parse(await readFile(new URL("../benchmarks/v3.21-live.json",import.meta.url),"utf8"));

function equalLedger(change=()=>{}) {
  const data=structuredClone(ledger);
  for (const [i,pair] of data.pairs.entries()) {
    pair.candidate=structuredClone(pair.base);
    data.traces[i].candidate=structuredClone(data.traces[i].base);
    change(pair,i);
    for (const key of ["base","candidate"]) {
      const arm=pair[key];
      arm.usage=arm.records.reduce(plus,empty());
      for (const [j,request] of data.traces[i][key].requests.entries()) request.usage=arm.records[j];
    }
  }
  data.aggregate=aggregate(data.pairs,true);
  verify(data);
  return data;
}

test("V3.21 retains all measured attempts, including the failed feature runs",()=>{
  const checked=verify(ledger);
  assert.equal(checked.validPairs,14);
  const {passed,blockedBy,overall,tasks}=assessNonIncrease(ledger);
  assert.equal(passed,false);
  assert.deepEqual(overall.base,{total:514868,uncached:98033,creditMicros:30127780,responses:48,firstUncached:74904});
  assert.deepEqual(overall.candidate,{total:548920,uncached:77177,creditMicros:26684850,responses:52,firstUncached:58726});
  assert.deepEqual(overall.blockedBy,["total","responses"]);
  assert.equal(tasks.feature.pairs,5);
  assert.equal(tasks.feature.candidate.total,133420);
  assert.equal(tasks.bugfix.passed,true);
  assert.deepEqual(tasks.diagnostics.blockedBy,["uncached","creditMicros","firstUncached"]);
  assert.deepEqual(tasks.release.blockedBy,["total","responses"]);
  assert.ok(blockedBy.includes("overall.responses") && blockedBy.includes("feature.total"));
});

test("equality passes the cost check and leaves the 50% target unmet",()=>{
  const data=equalLedger();
  const result=assessNonIncrease(data);
  assert.equal(result.passed,true);
  assert.deepEqual(result.blockedBy,[]);
  assert.deepEqual(result.overall.candidate,result.overall.base);
  assert.equal(data.aggregate.meetsTarget,false);
});

test("offsetting cost differences cannot hide an increase in one task",()=>{
  const data=equalLedger(({candidate},i)=>{
    if (i>1) return;
    const delta=i===0 ? 1 : -1;
    const {input,cached,output,total}=candidate.records[0];
    candidate.records[0]=counts(input-delta,cached-delta,output+delta,total);
  });
  const result=assessNonIncrease(data);
  assert.equal(result.overall.passed,true);
  assert.equal(result.passed,false);
  assert.deepEqual(result.blockedBy,["feature.creditMicros"]);
  const {candidate,base}=result.tasks.feature;
  assert.equal(candidate.creditMicros-base.creditMicros,990);
});

test("child responses count even when the sum of their usage is unchanged",()=>{
  const data=equalLedger(({candidate},i)=>{
    if (i!==0) return;
    const {input,cached,output,total}=candidate.records[1];
    candidate.records[1]=counts(input-1,cached,output-1,total-2);
    candidate.records.push(counts(1,0,1,2));
    candidate.childRecords=[1];
  });
  assert.deepEqual(assessNonIncrease(data).blockedBy,["overall.responses","feature.responses"]);
});

test("zero uncached baselines have no percentage and still block increases",()=>{
  const data=equalLedger(({base,candidate},i)=>{
    for (const arm of [base,candidate]) {
      arm.records=arm.records.map(({input,output,total},j)=>
        counts(input,input-(arm===candidate && i===0 && j===0 ? 1 : 0),output,total));
    }
  });
  const {overall,tasks}=assessNonIncrease(data);
  assert.equal(overall.reductionPct.uncached,null);
  assert.equal(overall.reductionPct.firstUncached,null);
  assert.deepEqual(overall.blockedBy,["uncached","creditMicros","firstUncached"]);
  assert.equal(tasks.bugfix.passed,true);
});

test("rejects partial schedules, missing native measurements and diagnostic inputs",()=>{
  assert.throws(()=>assessNonIncrease({...ledger,pairs:ledger.pairs.slice(0,4)}));
  assert.throws(()=>assessNonIncrease({...ledger,mode:"input-only",bothOn:false}));
  const data=structuredClone(ledger);
  data.pairs[0].candidate.records=[];
  assert.throws(()=>assessNonIncrease(data),/Missing native measurement/u);
});

test("rejects higher context on one maintenance task even with a smaller combined prompt", async()=>{
  const {checkBudget}=await import("./budget-v322.mjs");
  const {maintenance}=await import("./development-v316.mjs");
  const entries=new Map(maintenance.map(({prompt},i)=>[prompt,{base:"abcd",candidate:i===0?"abcde":"ab"}]));
  const sizes=checkBudget(entries,text=>text.length);
  assert.ok(sizes.tokens.candidate<sizes.tokens.base);
  assert.equal(sizes.passed,false);
  assert.equal(sizes.deploymentAllowed,false);
  assert.equal(sizes.tasks[0].passed,false);
  assert.ok(!JSON.stringify(sizes).includes("abcd"));
  entries.get(maintenance[0].prompt).candidate="";
  assert.throws(()=>checkBudget(entries,text=>text.length));
});

test("V3.20 blocks on uncached input and credit even without higher total tokens", async()=>{
  const prior=JSON.parse(await readFile(new URL("../benchmarks/v3.20-live.json",import.meta.url),"utf8"));
  const {verify}=await import("./check-v320.mjs");
  verify(prior);
  const result=assessNonIncrease(prior);
  assert.equal(result.passed,false);
  assert.deepEqual(result.overall.blockedBy,["uncached","creditMicros","firstUncached"]);
});

test("V3.22 real ledger matches each preview and identifies the growing task", async()=>{
  const read=name=>readFile(new URL("../benchmarks/v3.22-"+name+".json",import.meta.url),"utf8").then(JSON.parse);
  const [data,budget]=await Promise.all([read("live"),read("context")]);
  const {verify}=await import("./check-v322.mjs");
  const result=verify(data);
  assert.equal(result.deploymentAllowed,false);
  assert.equal(result.validPairs,15);
  assert.deepEqual(result.nonIncrease.overall.blockedBy,["total","responses"]);
  assert.deepEqual(Object.keys(result.nonIncrease.tasks).filter(t=>!result.nonIncrease.tasks[t].passed),["feature"]);
  assert.deepEqual(data.versions,budget.versions);
  assert.equal(budget.passed,true);
  for (const key of ["base","candidate"]) {
    assert.equal(budget[key+"Digest"],data.digests[key]);
    assert.equal(budget.tokens[key],budget.tasks.reduce((n,row)=>n+row[key].tokens,0));
    for (const pair of data.pairs) {
      const task=budget.tasks.find(row=>row.type===pair.type);
      assert.equal(pair[key].sourceBytes,task[key].bytes);
      assert.ok(task.candidate.tokens<=task.base.tokens);
    }
  }
});
