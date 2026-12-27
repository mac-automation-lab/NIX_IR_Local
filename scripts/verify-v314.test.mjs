import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, checkReport, counts, metadata, plan } from "./check-v314.mjs";
import { boundSeries, delegatedSeries, measuredSeries, records, reviewProfiles } from "./host-v314.mjs";
import { verify as verify315, metadata as metadata315 } from "./check-v315.mjs";
import { describe } from "./analyze-v314.mjs";
import { isolated, solutions } from "./tasks-v314.mjs";
import { metadata as native320, inputMetadata, verify as verify320 } from "./check-v320.mjs";
import { metadata as native323, inputMetadata as input323, verify as verify323 } from "./check-v323.mjs";
import { metadata as native322, inputMetadata as input322, verify as verify322 } from "./check-v322.mjs";
import { metadata as native321, inputMetadata as input321, verify as verify321 } from "./check-v321.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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

test("V3.20 and V3.21 bind the successful tool command to the requested suite and count",async()=>{
  const {measuredSuite}=await import("./host-v314.mjs");
  const task={command:"pnpm exec vitest run src/tests/cart.test.ts",suite:"cart",tests:3};
  const output=" ✓ src/tests/cart.test.ts (3 tests) 52ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n";
  await isolated(async ({env:{TMPDIR:tmp}})=>{
    const run=(command,aggregatedOutput=output,exitCode=0)=>
      measuredSuite({command,aggregatedOutput,exitCode,status:"completed"},task,tmp);
    const cmd=task.command;
    assert.ok(await run(cmd));
    assert.ok(await run("/bin/zsh -lc '"+cmd+"'"));
    for (const fake of ["echo "+cmd,cmd+" || true",cmd+"; echo pass",cmd+" --passWithNoTests"])
      assert.equal(await run(fake),false);
    for (const bad of ["",output.replace("cart","other"),output.replace("3 passed","2 passed")])
      assert.equal(await run(cmd,bad),false);
    assert.equal(await run(cmd,output,1),false);
    assert.ok(await run(cmd+" >/dev/null 2>&1",""));
    assert.equal(await run(cmd+" >/dev/null || true",""),false);
    const redirect=cmd+' > "$TMPDIR/actual.log" 2>&1';
    assert.equal(await run(redirect,""),false);
    await writeFile(join(tmp,"actual.log"),output);
    assert.ok(await run(redirect,""));
    assert.equal(await run(redirect.replace("actual","../actual"),""),false);
    await writeFile(join(tmp,"actual.log"),output+" ".repeat(65536));
    assert.equal(await run(redirect,""),false);
  });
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

const v319=JSON.parse(await readFile(new URL("../benchmarks/v3.19-live.json",import.meta.url),"utf8"));
const expectedLive={base:v319.digests.candidate,candidate:"b".repeat(64),protocol:"c".repeat(64)};
function sampleBound(expected=native320) {
  const data=measuredReport(expected);
  data.digests.base=v319.digests.candidate;
  return data;
}

for (const series of ["v320","v321","v322","v323"]) test(series+" uses only supplied review sections and can probe inputs without either profile",async()=>{
  await isolated(async ({cwd})=>{
    assert.equal(await reviewProfiles(cwd,series,true),undefined);
    const dir=join(cwd,".deploy",series);
    await mkdir(dir,{recursive:true});
    const plugin="nix-ir-local@personal";
    const fixture=key=>[
      '[plugins."'+plugin+'"]','enabled = true','unrelated = "omit"',
      ...["session","hook","result"].flatMap(name=>[
        '[hooks.state."'+plugin+':hooks/hooks.json:'+name+'"]','trusted_hash = "'+key+'"',
      ]),
    ].join("\n");
    await writeFile(join(dir,"base-profile.toml"),fixture("old"));
    await assert.rejects(reviewProfiles(cwd,series,false),{code:"ENOENT"});
    await writeFile(join(dir,"candidate-profile.toml"),fixture("new"));
    const {base,candidate}=await reviewProfiles(cwd,series,false);
    assert.match(base,/"old"/u);
    assert.match(candidate,/"new"/u);
    assert.doesNotMatch(base+candidate,/unrelated/u);
  });
});

test("V3.20 requires the measured V3.19 baseline and the complete native schedule",()=>{
  assert.ok(measuredSeries("v320") && delegatedSeries("v320"));
  const data=sampleBound();
  const result=verify320(data,expectedLive);
  assert.equal(result.validPairs,20);
  assert.equal(result.bounds.jointLowerPct,50);
  assert.equal(result.deploymentAllowed,true);
  assert.deepEqual(result.blockedBy,[]);
  for (const change of [{versions:v319.versions},{bothOn:false},{mode:"input-only"},
    {source:"estimate"},{model:"alternate"},{weightsPerMillion:{uncached:1,cached:1,output:1}},
    {digests:{...data.digests,base:v319.digests.base}},{traces:data.traces.slice(0,19)}])
    assert.throws(()=>verify320({...data,...change}));
  const pilot=data.pairs.slice(0,4);
  assert.throws(()=>verify320({...data,pairs:pilot,traces:data.traces.slice(0,4),aggregate:aggregate(pilot,true)}));
  data.traces[1].candidate.requests[0].usage.total++;
  assert.throws(()=>verify320(data));
});

test("V3.20 cannot promote a diagnostic or stale build by rewriting metadata",()=>{
  const sample=sampleBound(inputMetadata);
  sample.digests.protocol="d".repeat(64);
  const relabeled={...sample,mode:"live",bothOn:true};
  assert.equal(verify320(relabeled).deploymentAllowed,false);
  assert.throws(()=>verify320(relabeled,expectedLive),/Live build or protocol changed/u);
  const stale=sampleBound();
  stale.digests.candidate="e".repeat(64);
  assert.throws(()=>verify320(stale,expectedLive),/Live build or protocol changed/u);
  const result=verify320(sampleBound());
  assert.equal(result.meetsTarget,true);
  assert.equal(result.deploymentAllowed,false);
  assert.deepEqual(result.blockedBy,["unbound-live"]);
});

test("V3.20 blocks quality failures, missing records, absent context and incomplete traces",()=>{
  const data=sampleBound();
  data.traces[0].base=null;
  data.traces[1].candidate.partial=true;
  data.pairs[0].candidate.sourceBytes=0;
  data.aggregate=aggregate(data.pairs,true);
  const observed=verify320(data,expectedLive);
  assert.equal(observed.deploymentAllowed,false);
  assert.deepEqual(observed.blockedBy,["base-trace","candidate-trace","candidate-context"]);
  const failed=sampleBound();
  const candidate=failed.pairs[0].candidate;
  Object.assign(candidate,{stage:"quality",valid:false,tests:false});
  failed.aggregate=aggregate(failed.pairs,true);
  const result=verify320(failed,expectedLive);
  assert.equal(result.allAttempts.candidate.runs,20);
  assert.equal(result.validPairs,19);
  assert.equal(result.deploymentAllowed,false);
  assert.ok(result.blockedBy.includes("quality"));
  Object.assign(candidate,{stage:"records",records:[]});
  failed.aggregate=aggregate(failed.pairs,true);
  assert.throws(()=>verify320(failed));
});

test("V3.20 checks all three all-attempt reductions and the joint bound independently",()=>{
  function assess(makeUsage) {
    const data=sampleBound();
    for (const [i,pair] of data.pairs.entries()) {
      const usage=makeUsage(i);
      Object.assign(pair.candidate,{usage,records:[usage]});
      data.traces[i].candidate.requests[0].usage=usage;
    }
    data.aggregate=aggregate(data.pairs,true);
    const result=verify320(data,expectedLive);
    assert.equal(result.deploymentAllowed,false);
    return result.blockedBy;
  }
  for (const [metric,usage] of [["total",counts(53,33,9,62)],["uncached",counts(50,29,8,58)],["credits",counts(45,25,11,56)]])
    assert.deepEqual(assess(()=>usage),[metric,"joint-lower-bound"]);
  assert.deepEqual(assess(i=>arm(i===0?14:4).usage),["joint-lower-bound"]);
});

for (const [series,liveMeta,inputMeta] of [["v320",native320,inputMetadata],["v321",native321,input321],["v322",native322,input322],["v323",native323,input323]])
test(series+" CLI cannot authorize deployment from offline, input-only or malformed reports",async()=>{
  await isolated(async ({cwd})=>{
    const report=join(cwd,"sample.json");
    const run=(name,...flags)=>{
      const path=fileURLToPath(new URL("./"+name+".mjs",import.meta.url));
      const {status,stdout}=spawnSync(process.execPath,[path,...flags,report],{cwd,encoding:"utf8"});
      return {status,result:JSON.parse(stdout)};
    };
    const data=sampleBound(inputMeta);
    await writeFile(report,JSON.stringify(data));
    const diagnostic=run("check-"+series);
    assert.equal(diagnostic.status,1);
    assert.equal(diagnostic.result.verified,true);
    assert.equal(diagnostic.result.deploymentAllowed,false);
    assert.deepEqual(diagnostic.result.blockedBy,["input-only"]);
    const analysis=run("analyze-v314","--"+series);
    assert.equal(analysis.status,0);
    assert.equal(analysis.result.mode,"input-only");
    assert.equal(analysis.result.bothOn,false);
    assert.equal(analysis.result.deploymentAllowed,false);
    await writeFile(report,JSON.stringify({...data,bothOn:true}));
    const invalid=run("check-"+series);
    assert.equal(invalid.status,2);
    assert.equal(invalid.result.deploymentAllowed,false);
    await writeFile(report,JSON.stringify(sampleBound(liveMeta)));
    const native=run("check-"+series);
    assert.equal(native.status,1);
    assert.equal(native.result.deploymentAllowed,false);
    assert.deepEqual(native.result.blockedBy,["unbound-live"]);
  });
});

test("V3.21 binds the unchanged 20-pair protocol to measured 3.19 and rejects stale or missing evidence",()=>{
  assert.ok(boundSeries("v321") && measuredSeries("v321") && delegatedSeries("v321"));
  assert.deepEqual(native321,{...native320,versions:{base:"3.19.0",candidate:"3.21.0"}});
  const data=sampleBound(native321);
  const result=verify321(data,expectedLive);
  assert.equal(result.validPairs,20);
  assert.equal(result.bounds.jointLowerPct,50);
  assert.equal(result.deploymentAllowed,true);
  assert.deepEqual(result.firstUncached,{base:800,candidate:400});
  assert.equal(result.cache.maintained,true);
  assert.throws(()=>verify321(sampleBound(native320),expectedLive));
  assert.throws(()=>verify320(data,expectedLive));
  assert.throws(()=>verify321({...data,digests:{...expectedLive,base:v319.digests.base}}));
  assert.throws(()=>verify321(data,{...expectedLive,protocol:"d".repeat(64)}));
  assert.equal(verify321(sampleBound(input321),expectedLive).deploymentAllowed,false);
  const pilot=data.pairs.slice(0,4);
  assert.throws(()=>verify321({...data,pairs:pilot,traces:data.traces.slice(0,4),aggregate:aggregate(pilot,true)}));
  data.traces[0].base=null;
  data.traces[1].candidate.partial=true;
  data.pairs[2].candidate.sourceBytes=0;
  Object.assign(data.pairs[3].candidate,{stage:"quality",commandSeen:false,valid:false});
  data.aggregate=aggregate(data.pairs,true);
  const failed=verify321(data,expectedLive);
  assert.equal(failed.deploymentAllowed,false);
  assert.equal(failed.allAttempts.candidate.runs,20);
  assert.deepEqual(failed.blockedBy,["quality","base-trace","candidate-trace","candidate-context","joint-lower-bound"]);
  data.traces[1].candidate.requests[0].usage.cached++;
  assert.throws(()=>verify321(data,expectedLive));
});

test("V3.21 blocks first-response and input-weighted hit regressions even when all reductions pass",()=>{
  function compare(firstBase,firstCandidate,laterCandidate) {
    const data=sampleBound(native321);
    for (const [i,pair] of data.pairs.entries()) {
      const laterBase=counts(100-firstBase.input,60-firstBase.cached,10,110-firstBase.input);
      for (const [key,first,later] of [["base",firstBase,laterBase],["candidate",firstCandidate,laterCandidate]]) {
        const input=first.input+later.input, output=first.output+later.output;
        const usage=counts(input,first.cached+later.cached,output,input+output);
        // A direct child's cost affects the total hit rate, never the first request.
        Object.assign(pair[key],{usage,records:[first,later],childRecords:[1]});
        data.traces[i][key].requests[0].usage=first;
      }
    }
    data.aggregate=aggregate(data.pairs,true);
    const result=verify321(data,expectedLive);
    assert.equal(result.meetsTarget,true);
    assert.equal(result.deploymentAllowed,result.blockedBy.length===0);
    return result;
  }
  const first=counts(40,30,10,50);
  const equal=compare(first,counts(20,10,5,25),counts(30,20,5,35));
  assert.deepEqual(equal.firstUncached,{base:200,candidate:200});
  assert.deepEqual(equal.blockedBy,[]);
  const cold=compare(first,counts(20,9,5,25),counts(30,21,5,35));
  assert.deepEqual(cold.firstUncached,{base:200,candidate:220});
  assert.deepEqual(cold.blockedBy,["first-uncached"]);
  const lower=compare(first,counts(10,9,5,15),counts(30,11,5,35));
  assert.equal(lower.cache.deltaPoints,-10);
  assert.deepEqual(lower.blockedBy,["cache-hit-rate"]);
});

test("V3.22 blocks a response regression even with 50% lower usage and complete traces",()=>{
  const data=sampleBound(native322);
  const clean=verify322(data,expectedLive);
  assert.equal(clean.deploymentAllowed,true);
  assert.equal(clean.nonIncrease.passed,true);
  const arm=data.pairs[0].candidate;
  arm.records=[counts(30,18,6,36),counts(20,12,4,24)];
  data.traces[0].candidate.requests=arm.records.map((usage,i)=>({index:i+1,usage,outputs:[]}));
  data.aggregate=aggregate(data.pairs,true);
  const result=verify322(data,expectedLive);
  assert.equal(result.meetsTarget,true);
  assert.equal(result.deploymentAllowed,false);
  assert.deepEqual(result.blockedBy,["increase.overall.responses","increase.feature.responses"]);
  assert.equal(verify322(sampleBound(input322)).nonIncrease,null);
  assert.throws(()=>verify322(sampleBound(native321),expectedLive));
});

test("V3.23 separates all-attempt goals from quality of the baseline and the existing deployment conditions",()=>{
  const data=sampleBound(native323);
  assert.equal(verify323(data).experiment.confirmed,false);
  const base=data.pairs[0].base;
  Object.assign(base,{stage:"quality",valid:false,tests:false});
  data.aggregate=aggregate(data.pairs,true);
  const result=verify323(data,expectedLive);
  assert.equal(result.experiment.confirmed,true);
  assert.equal(result.deploymentAllowed,false);
  assert.ok(result.blockedBy.includes("quality"));
  Object.assign(data.pairs[1].candidate,{stage:"quality",valid:false,tests:false});
  data.aggregate=aggregate(data.pairs,true);
  assert.deepEqual(verify323(data,expectedLive).experiment.reasons,["candidate-quality"]);
  assert.equal(verify323(sampleBound(input323)).experiment.criteriaMet,false);
  assert.throws(()=>verify323(sampleBound(native322)));
});

test("V3.23 distinguishes an empty completion from a running cell and retains no command text",async()=>{
  const {execObservations}=await import("./exec-observations.mjs");
  const call=(id,code)=>({type:"response_item",payload:{type:"custom_tool_call",call_id:id,name:"exec",input:code}});
  const out=(id,output)=>({type:"response_item",payload:{type:"custom_tool_call_output",call_id:id,output}});
  const result=execObservations([
    call("one",'await tools.apply_patch("secret"); await tools.exec_command({cmd:"secret"})'),
    out("one","Script running with cell ID 123"),
    call("two",'await tools.write_stdin({session_id:23})'),
    out("two","Script completed\nWall time: 0.12 seconds\nOutput:\n"),
    call("three",'await tools.apply_patch("secret")'),
    out("three","Script completed\nWall time: 0.12 seconds\nOutput:\nsecret"),
    out("missing","Script running with cell ID 0"),
  ]);
  assert.deepEqual(result,{exec:3,patch:2,combined:1,patchOnly:1,polls:1,empty:1,pending:1});
});

test("V3.23 refuses a third feature response even with equal credits, even if another task improved",()=>{
  const data=sampleBound(native323);
  for (const [i,pair] of data.pairs.entries()) {
    for (const key of ["base","candidate"]) {
      const n=key==="base"?10:5;
      const extra=i===0 && key==="candidate" || i===1 && key==="base";
      pair[key].records=extra ? [arm(1).usage,arm(1).usage,arm(n-2).usage] : [arm(1).usage,arm(n-1).usage];
      data.traces[i][key].requests=pair[key].records.map((usage,j)=>({index:j+1,usage,outputs:[]}));
    }
  }
  data.aggregate=aggregate(data.pairs,true);
  const r=verify323(data,expectedLive);
  assert.equal(r.nonIncrease.overall.passed,true);
  assert.equal(r.allAttempts.candidate.responses,41);
  assert.deepEqual(r.experiment.reasons,["feature-responses"]);
  assert.equal(r.deploymentAllowed,false);
});

test("V3.23 saved loops use distinct candidates, preserve every attempt and stop on the first passing round", async () => {
  const load = async file => JSON.parse(await readFile(new URL("../benchmarks/" + file + ".json",import.meta.url),"utf8"));
  const loops = await load("v3.23-loops");
  assert.ok(loops.length >= 1 && loops.length <= 5);
  const seen = new Set();
  for (const [index,{series,observations}] of loops.entries()) {
    const last = index === loops.length - 1;
    assert.equal(series, last ? "v3.23" : "v3.23-loop" + (index + 1));
    const report = await load(series + "-live");
    const budget = await load(series + "-context");
    const result = verify323(report);
    assert.equal(result.attempted,20);
    assert.equal(result.experiment.bound,false);
    assert.equal(result.deploymentAllowed,false);
    if (!last || loops.length < 5) assert.equal(result.experiment.criteriaMet,last);
    assert.equal(seen.has(report.digests.candidate),false);
    seen.add(report.digests.candidate);
    assert.deepEqual(budget.versions,report.versions);
    assert.deepEqual(Object.keys(observations).sort(),Object.keys(result.byType).sort());
    for (const key of ["base","candidate"]) {
      assert.equal(budget[key + "Digest"],report.digests[key]);
      for (const pair of report.pairs) {
        const task = budget.tasks.find(row => row.type === pair.type);
        assert.ok(task.candidate.tokens > 0 && task.candidate.tokens <= task.base.tokens);
        assert.equal(pair[key].sourceBytes,task[key].bytes);
      }
      for (const [type,counts] of Object.entries(observations)) {
        const c = counts[key];
        assert.equal(c.patch,c.patchOnly + c.combined);
        if (index) assert.equal(c.reads + c.other + c.requestedChecks,result.byType[type][key].commands);
        if (index >= 3) {
          assert.ok(c.exactChecks <= c.requestedChecks && c.suiteEvidence <= c.requestedChecks);
          const verified = report.pairs.filter(p=>p.type===type && p[key].commandSeen);
          assert.ok(c.suiteEvidence >= verified.length);
        }
      }
    }
  }
});
