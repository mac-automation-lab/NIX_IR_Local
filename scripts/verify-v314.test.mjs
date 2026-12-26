import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, checkReport, counts, metadata, plan } from "./check-v314.mjs";
import { delegatedSeries, measuredSeries, records } from "./host-v314.mjs";
import { verify as verify315, metadata as metadata315 } from "./check-v315.mjs";
import { describe } from "./analyze-v314.mjs";
import { solutions } from "./tasks-v314.mjs";

function arm(n) {
  const usage=counts(10*n,6*n,2*n,12*n);
  return {usage,records:[usage],commands:2,edits:1,mcp:0,failures:0,retries:0,sourceBytes:120,
    commandSeen:true,answer:true,tests:true,patch:true,valid:true,stage:"complete"};
}
const pairs=()=>plan.map(row=>({...row,base:arm(10),candidate:arm(5)}));
const report=rows=>({...metadata,host:"codex-cli 0.180.0-alpha.5.1",digests:{base:"a".repeat(64),candidate:"b".repeat(64),protocol:"c".repeat(64)},
  pairs:rows,aggregate:aggregate(rows)});

test("balanced order per round and pilot, strict schedule and anonymous report",()=>{
  const rows=pairs();
  for (let i=0;i<20;i+=4) assert.equal(rows.slice(i,i+4).filter(p=>p.order[0]==="base").length,2);
  for (const type of new Set(rows.map(p=>p.type))) {
    const first=rows.filter(p=>p.type===type).map(p=>p.order[0]);
    assert.equal(first.length,5);
    assert.ok(first.slice(1).every((k,i)=>k!==first[i]));
  }
  const pilot=report(rows.slice(0,4));
  assert.equal(checkReport(pilot).bounds,null);
  assert.equal(checkReport(pilot).meetsTarget,false);
  assert.throws(()=>aggregate(rows.slice(1)));
  assert.throws(()=>checkReport({...pilot,folder:"arbitrary"}));
  pilot.pairs[1].candidate.prompt="private";
  assert.throws(()=>checkReport(pilot));
});

test("counts native response units once and cross-checks turn and thread totals",()=>{
  const raw=n=>({input_tokens:11*n,cached_input_tokens:7*n,output_tokens:2*n,total_tokens:13*n});
  const record=(id,n,extra={})=>JSON.stringify({type:"token_usage_record",payload:{response_id:id,model:metadata.model,
    thread_id:"thread",session_id:"thread",turn_id:"turn",usage:raw(1),thread_token_usage:raw(n),turn_token_usage:raw(n),...extra}});
  const first=record("r1",1),last=record("r2",2);
  const result=records([first,last,last].join("\n"),"thread","turn");
  assert.deepEqual(result.rows,[counts(11,7,2,13),counts(11,7,2,13)]);
  assert.deepEqual(result.total,counts(22,14,4,26));
  assert.throws(()=>records(last,"thread","turn"));
  for (const extra of [{thread_id:"other"},{turn_id:"other"},{model:"other"},{usage:raw(2)},{thread_token_usage:raw(2)}]) {
    assert.throws(()=>records(record("r1",1,extra),"thread","turn"));
  }
});

test("rejects fabricated totals and ignores neither cache hits nor output charges",()=>{
  const data=report(pairs());
  const summary=checkReport(data);
  assert.equal(summary.allAttempts.base.estimatedCredits,20*(40*200+60*10+20*1000)/1e6);
  assert.equal(summary.bounds.jointLowerPct,50);
  assert.equal(summary.meetsTarget,true);
  data.aggregate.meetsTarget=false;
  assert.throws(()=>checkReport(data));
  data.pairs[1].base.records=[];
  assert.throws(()=>aggregate(data.pairs));
  assert.throws(()=>counts(4,5,1,5));
});

test("invalid pairs, failed tools and retries keep their full observed costs",()=>{
  const rows=pairs();
  Object.assign(rows[0].base,{valid:false,patch:false,tests:false,stage:"quality",failures:1,retries:2});
  const summary=checkReport(report(rows));
  assert.deepEqual(summary.invalid,[1]);
  assert.equal(summary.paired.base.total,19*120);
  assert.equal(summary.allAttempts.base.total,20*120);
  assert.equal(summary.allAttempts.base.failures,1);
  assert.equal(summary.allAttempts.base.retries,2);
  assert.equal(summary.meetsTarget,false);
  assert.equal(summary.bounds,null);
});

test("joint lower bound reflects the weakest metric and is reproducible",()=>{
  const rows=pairs();
  rows[1].candidate=arm(9);
  const summary=aggregate(rows);
  assert.deepEqual(aggregate(rows).bounds,summary.bounds);
  assert.ok(summary.bounds.jointLowerPct<summary.allAttempts.reductionPct.total);
  assert.equal(summary.meetsTarget,false);
  assert.equal(summary.meets40Pct,true);
  const altered=pairs();
  const changed=counts(50,0,10,60);
  for (const row of altered) Object.assign(row.candidate,{usage:changed,records:[changed]});
  const lower=aggregate(altered).bounds.jointLowerPct;
  assert.equal(lower,-25);
});

test("hidden file reference permits formatting but rejects unrelated edits",()=>{
  const fixed="function run() { return 3; }";
  const accepted=solutions("release",fixed);
  assert.deepEqual(solutions("release","function run () {return 3}"),accepted);
  assert.notDeepEqual(solutions("release",fixed+"\nrun();"),accepted);
  assert.notDeepEqual(solutions("release","function run(){return 0;}"),accepted);
});

test("interrupted runs never contribute a zero-cost reduction or meet a gate",()=>{
  const sample=pairs().slice(0,4);
  sample[1].candidate={...arm(0),stage:"interrupted",records:[],valid:false,answer:false,
    commandSeen:false,patch:false,tests:false,commands:0,edits:0,sourceBytes:0};
  const totals=aggregate(sample);
  assert.equal(totals.allAttempts.candidate.runs,3);
  assert.equal(totals.allAttempts.candidate.scheduled,4);
  assert.equal(totals.allAttempts.reductionPct.credits,null);
  assert.equal(totals.allAttempts.reductionPct.total,null);
  assert.equal(totals.allAttempts.reductionPct.uncached,null);
  assert.equal(totals.meetsTarget,false);
});

test("independent retest requires one complete expected suite",async()=>{
  const {verifiedSuite}=await import("./host-v314.mjs");
  const task={command:"pnpm exec vitest run src/tests/cart.test.ts",suite:"cart",tests:3};
  const output=" ✓ src/tests/cart.test.ts (3 tests) 52ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n";
  const verify=(aggregatedOutput,command=task.command)=>verifiedSuite({aggregatedOutput,command},task);
  assert.equal(verify(output),true);
  assert.equal(verify(output,"echo "+task.command),false);
  assert.equal(verify(output.replace("cart","other")),false);
  assert.equal(verify(output.replace("3 passed","2 passed")),false);
  assert.equal(verify(output+output),false);
});

test("supplemental intervals include costly quality failures and reject missing observations",()=>{
  const rows=pairs();
  const r=describe(report(rows));
  assert.deepEqual(r.inputs.base,{first:800,later:0,hitPct:60,contextCount:20});
  for (const metric of Object.values(r.estimates))
    assert.deepEqual(metric,{medianPairPct:50,interval95Pct:[50,50],pairsReduced:20});
  assert.throws(()=>describe(report(rows.slice(0,4))));
  Object.assign(rows[0].candidate,arm(20),{stage:"quality",valid:false,answer:false});
  const failed=describe(report(rows));
  assert.equal(failed.estimates.credits.pairsReduced,19);
  assert.ok(failed.estimates.credits.interval95Pct[0]<50);
  Object.assign(rows[0].candidate,{stage:"interrupted",records:[],usage:counts(0,0,0,0)});
  assert.throws(()=>describe(report(rows)));
});


test("V3.15 accepts only the new pair and retains the original quality and usage gates",()=>{
  const old=report(pairs());
  assert.throws(()=>verify315(old));
  const next={...old,versions:metadata315.versions};
  assert.throws(()=>checkReport(next));
  assert.throws(()=>describe(next));
  assert.deepEqual(describe(next,metadata315),describe(old));
  assert.equal(verify315(next).meetsTarget,true);
  Object.assign(next.pairs[1].candidate,{stage:"quality",answer:false,valid:false});
  assert.throws(()=>verify315(next));
  next.aggregate=aggregate(next.pairs);
  assert.equal(verify315(next).meetsTarget,false);
  assert.equal(next.aggregate.allAttempts.candidate.runs,20);
});

test("V3.16 counts completed child response units and ignores inherited parent records",async()=>{
  const {childRecords}=await import("./development-v316.mjs");
  const u={input_tokens:17,cached_input_tokens:10,output_tokens:3,total_tokens:20};
  const row={thread_id:"child",session_id:"root",root_turn_id:"r",turn_id:"c",response_id:"reply",
    model:metadata.model,usage:u,turn_token_usage:u,thread_token_usage:u};
  const event=(type,payload)=>JSON.stringify({type,payload})+"\n";
  const meta=event("session_meta",{id:"child",session_id:"root",parent_thread_id:"root"});
  const start=event("event_msg",{type:"task_started",turn_id:"c",root_turn_id:"r"});
  const done=event("event_msg",{type:"task_complete",turn_id:"c",root_turn_id:"r"});
  const parent=event("token_usage_record",{...row,thread_id:"root",response_id:"parent"});
  const entry=changes=>event("token_usage_record",{...row,...changes});
  const run=(data,ids=new Set())=>childRecords(meta+parent+start+data,"root","r",ids);
  const valid=entry({})+done;
  assert.deepEqual(run(valid),{id:"child",rows:[counts(17,10,3,20)]});
  for(const changes of [{root_turn_id:"wrong"},{thread_id:"grandchild"},{turn_id:"r"},{session_id:"foreign"},
    {model:"unknown"},{turn_token_usage:{...u,cached_input_tokens:12}}])
    assert.throws(()=>run(entry(changes)+done));
  for(const bad of [done,entry({}),valid.trimEnd(),entry({})+valid]) assert.throws(()=>run(bad));
  assert.throws(()=>run(valid,new Set(["reply"])));
});

test("V3.16 separates child costs and rejects incomplete accounting",async()=>{
  const {metadata:expected,verify}=await import("./check-v316.mjs");
  const rows=pairs();
  const data={...report(rows),...expected,pairs:rows};
  for(const p of rows){
    p.base.usage=counts(200,120,40,240);
    p.base.records.push({...p.base.records[0]});
    p.base.childRecords=[1];
    p.candidate.childRecords=[];
  }
  data.aggregate=aggregate(rows,true);
  const check=verify(data);
  assert.equal(check.children.base.threads,20);
  assert.equal(check.children.base.total,2400);
  assert.equal(check.children.candidate.total,0);
  assert.equal(check.allAttempts.base.total,4800);
  for (const bad of [[2],[-1],[0],["1"],undefined]) {
    rows[0].base.childRecords=bad;
    assert.throws(()=>verify(data));
  }
});

test("V3.17 distinguishes cache share from response counts and rejects partial schedules",async()=>{
  const {metadata:expected,verify}=await import("./check-v317.mjs");
  const rows=pairs();
  for(const {base,candidate} of rows){
    base.childRecords=[];
    candidate.childRecords=[];
    candidate.records=[counts(3,1,1,4),counts(7,1,1,8)];
    candidate.usage=counts(10,2,2,12);
  }
  const data={...report(pairs()),...expected,pairs:rows,aggregate:aggregate(rows,true)};
  const result=verify(data);
  assert.equal(result.cache.deltaPoints,-40);
  assert.equal(result.cache.maintained,false);
  assert.equal(result.fewerResponses,false);
  const subset=rows.slice(0,4);
  assert.throws(()=>verify({...data,pairs:subset,aggregate:aggregate(subset,true)}));
});

test("V3.17 keeps isolated input diagnostics distinct from installed hook trials", async () => {
  const {metadata:expected, verify} = await import("./check-v317.mjs");
  const rows = pairs();
  for (const {base, candidate} of rows) {
    base.childRecords = [];
    candidate.childRecords = [];
  }
  const data = {...report(pairs()), ...expected, pairs:rows, aggregate:aggregate(rows,true)};
  const live = verify(data);
  assert.equal(live.mode, "live");
  assert.equal(live.cache.maintained, true);
  assert.equal(live.cache.deltaPoints, 0);
  assert.equal(verify({...data,mode:"input-only"}).mode, "input-only");
  assert.throws(() => verify({...data,mode:"mixed"}));
  assert.throws(() => verify({...data,versions:{...expected.versions,base:"3.15.0"}}));
  assert.throws(() => verify({...data,extra:"unexpected"}));
});

function measuredReport(expected) {
  const rows=pairs();
  const data=report(rows);
  const traces=rows.map(pair=>Object.fromEntries(["base","candidate"].map(k=>{
    const arm=pair[k];
    arm.childRecords=[];
    const t={encoding:"o200k_base",partial:false,unmatchedCalls:0,trailingOutputs:0,duplicateResponses:0,
      requests:[{index:1,usage:{...arm.usage},outputs:[]}]};
    return [k,t];
  })));
  return {...data,...expected,traces,aggregate:aggregate(rows,true)};
}

test("V3.18 joins each tool record to matching main usage without counting it twice", async () => {
  const {metadata:expected,verify}=await import("./check-v318.mjs");
  const data=measuredReport(expected);
  const {traces}=data;
  const original=verify(data);
  traces[2].base=null;
  const t=traces[1].candidate;
  t.requests[0].outputs.push({tool:"full",matched:true,failed:false,duplicate:false,bytes:8000,tokens:2200,oversized:true});
  const metered=verify(data);
  assert.deepEqual(metered.allAttempts,original.allAttempts);
  assert.equal(metered.tools.base.unavailable,1);
  assert.equal(metered.tools.candidate.large,1);
  for (const change of [{tool:"private/path"},{command:"raw"},{tokens:1},{matched:false}]) {
    const copy=structuredClone(data);
    Object.assign(copy.traces[1].candidate.requests[0].outputs[0],change);
    assert.throws(()=>verify(copy));
  }
  t.requests[0].usage.total++;
  assert.throws(()=>verify(data));
});

test("V3.19 uses the V3.18 paired protocol and rejects mixed versions or unverified measurements", async () => {
  const prior=await import("./check-v318.mjs");
  const {metadata:expected,verify}=await import("./check-v319.mjs");
  assert.deepEqual(expected,{...prior.metadata,versions:{base:"3.18.0",candidate:"3.19.0"}});
  for (const series of ["v318","v319"]) {
    assert.ok(delegatedSeries(series) && measuredSeries(series));
  }
  const data=measuredReport(expected);
  const old={...data,versions:prior.metadata.versions};
  assert.deepEqual(verify(data),prior.verify(old));
  assert.throws(()=>verify(old));
  assert.throws(()=>prior.verify(data));
  const {digests,pairs,traces}=data;
  for (const change of [{mode:"input-only"},{effort:"high"},{digests:{...digests,protocol:""}},
    {digests:{...digests,candidate:digests.base}},{traces:traces.slice(1)}])
    assert.throws(()=>verify({...data,...change}));
  const pilot={...data,pairs:pairs.slice(0,4),traces:traces.slice(0,4)};
  pilot.aggregate=aggregate(pilot.pairs,true);
  assert.equal(prior.measuredTools(pilot).base.turns,pilot.pairs.length);
  assert.throws(()=>verify(pilot));
  Object.assign(pairs[0].candidate,{stage:"quality",valid:false,tests:false});
  data.aggregate=aggregate(pairs,true);
  const result=verify(data);
  assert.equal(result.meetsTarget,false);
  assert.equal(result.allAttempts.candidate.runs,pairs.length);
  traces[0].base.requests[0].usage.cached++;
  assert.throws(()=>prior.measuredTools(pilot));
  assert.throws(()=>verify(data));
});
