// Requires the saved 3.13 installed payload at .deploy/v314/base, the built
// dist/plugins/nix-ir-local candidate, installed dependencies and reviewed hooks.
//   node scripts/verify-v314.mjs                     offline Git regression checks
//   node scripts/verify-v314.mjs --save-base         before upgrading from approved 3.13
//   node scripts/verify-v314.mjs --probe             local hooks/list only
//   node scripts/verify-v314.mjs --live --pilot      first 4 pairs (8 model turns)
//   node scripts/verify-v314.mjs --live --resume     continue exactly that run to 20 pairs
//   node scripts/verify-v314.mjs --live              new full run (40 model turns)
//   node scripts/check-v314.mjs .deploy/v314/run.json
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { aggregate, checkReport, empty, metadata as prior, plan, types } from "./check-v314.mjs";
import { boundSeries, delegatedSeries, measuredSeries, profiles, saveBase, trial } from "./host-v314.mjs";
import { isolated, prepare, root, tasks as original } from "./tasks-v314.mjs";

// Bound series use the measured 3.19.0 baseline and an independently
// reviewed .deploy/<series>/candidate-profile.toml for each candidate.
// Keep the schedule, isolation and quality checks consistent across versions.
const series=["--v315","--v316","--v317","--v318","--v319","--v320","--v321","--v322","--v323"].includes(process.argv[2]) ? process.argv[2].slice(2) : "v314";
const measured=measuredSeries(series);
const delegated=delegatedSeries(series);
const tasks=delegated ? (await import("./development-v316.mjs")).maintenance : original;
const flags=process.argv.slice(series!=="v314"?3:2);
const inputOnly=(series==="v317" || boundSeries(series)) && flags[0]==="--input-only";
if(inputOnly) flags.shift();
const checker=series!=="v314" ? await import("./check-"+series+".mjs") : {metadata:prior};
const metadata=inputOnly ? checker.inputMetadata??{...checker.metadata,mode:"input-only"} : checker.metadata;
const args=flags.join(" ");
assert.ok(["","--save-base","--probe","--live","--live --resume","--live --pilot"].includes(args));
const live=args.startsWith("--live");
const diagnostic=boundSeries(series) && inputOnly;
if (diagnostic) assert.ok(live || args==="--probe");
const shutdown=new AbortController();
for (const signal of ["SIGINT","SIGTERM","SIGHUP"]) process.on(signal,()=>shutdown.abort());
if (live) assert.notEqual(process.env.NIX_IR_LOCAL_ONLY,"1");
assert.deepEqual(tasks.map(t=>t.type),types);
const dir=join(root,".deploy",series), run=join(dir,diagnostic?"input-only.json":"run.json");
const interrupted=()=>({usage:empty(),records:[],...(delegated?{childRecords:[]}:{} ),commands:0,edits:0,mcp:0,failures:0,retries:0,sourceBytes:0,
  commandSeen:false,answer:false,tests:false,patch:false,valid:false,stage:"interrupted"});

async function measure(data) {
  const limit=args.endsWith("--pilot")?4:20;
  const profile={...metadata,host:data.host,digests:data.digests};
  const lock=join(dir,".running");
  await mkdir(lock,{mode:0o700});
  try {
    let pairs=[];
    const traces=[];
    if (args.endsWith("--resume")) {
      const prior=JSON.parse(await readFile(run,"utf8"));
      const {pairs:previous,aggregate:summary,...header}=prior;
      if (measured) {
        (await import("./check-v318.mjs")).measuredTools(prior);
        traces.push(...header.traces);
        delete header.traces;
      }
      assert.deepEqual(header,profile);
      assert.deepEqual(summary,aggregate(previous,delegated));
      assert.ok(previous.every(p=>[p.base,p.candidate].every(a=>a.records.length)),
        "Interrupted or unmeasured schedule cannot be resumed");
      pairs=previous;
    } else {
      // Exclusive create prevents any implicit replacement of pilot results.
      await writeFile(run,"", {flag:"wx",mode:0o600});
    }
    let serial=Promise.resolve();
    const save=()=>{
      const bytes=JSON.stringify({...profile,pairs,...(measured?{traces}:{}),aggregate:aggregate(pairs,delegated)},null,2)+"\n";
      serial=serial.then(async()=>{
        const path=run+"."+randomUUID();
        await writeFile(path,bytes,{flag:"wx",mode:0o600});
        await rename(path,run);
      });
      return serial;
    };
    let halt=false;
    async function worker() {
      while (!shutdown.signal.aborted && !halt && pairs.length<limit) {
        const spec=plan[pairs.length];
        const pair={...spec,base:interrupted(),candidate:interrupted()};
        pairs.push(pair);
        const trace={base:null,candidate:null};
        if (measured) traces.push(trace);
        await save();
        const task=tasks.find(t=>t.type===pair.type);
        for (const key of spec.order) {
          if (halt || shutdown.signal.aborted) return;
          await isolated(async ctx=>{
            const workload = await prepare(ctx,task);
            shutdown.signal.throwIfAborted();
            const capture=measured ? value=>{trace[key]=value;} : undefined;
            const observe=series==="v323" && !diagnostic ? counts=>{
              console.error(JSON.stringify({pair:pair.number,key,observations:counts}));
            } : undefined;
            pair[key]=await trial(ctx,key,data,workload,shutdown.signal,capture,observe);
            await save();
          });
          const {stage,usage,records,commands,commandSeen,tests,patch}=pair[key];
          console.error(JSON.stringify({pair:pair.number,type:pair.type,key,stage,usage,responses:records.length,commands,commandSeen,tests,patch}));
          if (!pair[key].valid && stage!=="quality") halt=true;
        }
      }
    }
    const workers=await Promise.allSettled([worker(),worker()]);
    for (const result of workers) if (result.status==="rejected") throw result.reason;
    const report=JSON.parse(await readFile(run,"utf8"));
    if (measured) {
      const {traces:observations,...usage}=report;
      checkReport(usage,metadata);
      if (!halt && !shutdown.signal.aborted) {
        if (limit===20) {
          if (boundSeries(series)) {
            // Reload independently of the saved report, including on resume.
            // Refuse a changed host, payload, review profile or protocol.
            const current=diagnostic ? undefined : await profiles(root,series,metadata.versions);
            if (current) assert.equal(current.host,report.host);
            const result=checker.verify(report,current?.digests);
            const {mode,deploymentAllowed,blockedBy}=result;
            console.error(JSON.stringify({mode,deploymentAllowed,blockedBy,experiment:result.experiment}));
            if (!deploymentAllowed) process.exitCode=1;
          } else checker.verify(report);
        }
        else (await import("./check-v318.mjs")).measuredTools(report);
      }
    } else checkReport(report,metadata);
    console.log(JSON.stringify(report,null,2));
    if (halt || shutdown.signal.aborted) {
      console.error("Stopped after a host error or cancellation. All observed attempts retained.");
      process.exitCode=1;
    }
  } finally { await rm(lock,{recursive:true,force:true}); }
}

async function main() {
  if (args==="--save-base") {
    await isolated(ctx=>saveBase(root,ctx,series,metadata.versions));
    console.log(JSON.stringify({verified:true,mode:"save-base",version:metadata.versions.base}));
    return;
  }
  if (args!=="--probe") {
    for (const task of tasks) await isolated(ctx=>prepare(ctx,task,true));
    if (!live) {
      console.log(JSON.stringify({verified:true,mode:"offline",tests:tasks.map(t=>t.tests)}));
      return;
    }
  }
  const data=await profiles(root,series,metadata.versions,{inputOnly});
  if(inputOnly) {
    const {contexts}=await import("./context-v317.mjs");
    data.contexts=live || diagnostic ? await contexts(data,tasks) : new Map();
  }
  for (const key of ["base","candidate"]) await isolated(ctx=>trial(ctx,key,data));
  if (!live) {
    const probe={verified:true,mode:inputOnly?"input-probe":"probe",host:data.host,digests:data.digests};
    if (boundSeries(series)) probe.deploymentAllowed=false;
    if (diagnostic) probe.sourceBytes=Object.fromEntries(tasks.map(({type,prompt})=>{
      const {base,candidate}=data.contexts.get(prompt);
      return [type,{base:Buffer.byteLength(base),candidate:Buffer.byteLength(candidate)}];
    }));
    console.log(JSON.stringify(probe));
  }
  else await measure(data);
}
try { await main(); }
catch (error) {
  if (!live) throw error;
  console.error(JSON.stringify({code:error?.code??"trial_failed",line:error?.stack?.match(/(?:host|tasks|check|verify)-v314[.]mjs:[0-9]+/u)?.[0]}));
  // RPC messages, terminal text and paths can contain private data.
  console.error("Live run incomplete. Check offline regressions, --probe, login and checkpoint status.");
  process.exitCode=1;
}
