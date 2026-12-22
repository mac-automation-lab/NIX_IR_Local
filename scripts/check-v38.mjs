// Recompute all totals from cumulative per-thread snapshots. No model calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregate } from "./check-v37.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";
import { evaluateTool } from "../dist/optimize/logs.js";
import { expandRelease } from "../dist/optimize/release.js";

const record=process.argv[2]==="--record-menu";
const preflight=process.argv.at(-1)==="--preflight";
assert.ok(!(record && preflight),"Only the default replay belongs in the release menu.");
assert.equal(process.argv.length,2+Number(record)+Number(preflight));
const load=name=>readFile(new URL("../benchmarks/v3.8-"+name+".json",import.meta.url));
const data=JSON.parse(await load(preflight?"preflight":"live"));
const capture=await load("release");
assert.equal(createHash("sha256").update(capture).digest("hex"),data.digest);
const reports=[];
for(const {step,command,output} of JSON.parse(capture)){
  const result=await evaluateTool({tool_name:"Bash",tool_input:{command},tool_response:{exit_code:0,output}});
  assert.equal(expandRelease(result.body),output);
  assert.ok(result.before>result.after && countTokens(result.feedback)===result.after);
  reports.push({step,before:result.before,after:result.after});
}
assert.equal(reports.length,10);
assert.equal(data.version,"3.8.0");
assert.equal(data.mode,preflight?"preflight-replay":"gated-replay");
assert.equal(data.scenario,"release");
assert.equal(data.effort,"medium");
assert.equal(data.estimatedOnly,true);
assert.ok(["gpt-6.3-astra","gpt-6.2-astra"].includes(data.model));
assert.deepEqual(data.weightsPerMillion,{uncached:200,cached:10,output:1000});
assert.deepEqual(data.aggregate,aggregate(data.pairs));
const calls={off:0,on:0};
for(const pair of data.pairs)for(const key of pair.order){
  const arm=pair[key];
  assert.ok(arm.files===13 && arm.tests===1033 && arm.actions===10 && arm.verifiedRemotes===2);
  assert.deepEqual(arm.folds,key==="on"?reports:[]);
  const ends=arm.batches;
  assert.ok(ends.every((n,i)=>Number.isInteger(n) && n>(ends[i-1]??0)));
  assert.ok(ends.includes(4)&&ends.includes(8)&&ends.at(-1)===10);
  assert.equal(arm.parentSnapshots.length,ends.length+1-Number(preflight&&key==="on"));
  assert.equal(arm.reviewerSnapshots.length,1);
  calls[key]+=arm.parentSnapshots.length;
  for(const role of ["parent","reviewer"]){
    const list=arm[role+"Snapshots"];
    let a={input:0,output:0,cached:0,uncached:0};
    for(const b of list){
      assert.deepEqual(Object.keys(b).sort(),["cached","input","output","total","uncached"]);
      assert.ok(Object.values(b).every(Number.isSafeInteger) && b.input>a.input && b.output>a.output &&
        b.cached>=a.cached && b.uncached>=a.uncached && b.cached+b.uncached===b.input && b.input+b.output===b.total);
      a=b;
    }
    assert.deepEqual(a,arm[role]);
  }
}
if(record){
  const {recordRelease}=await import("../dist/optimize/comparison.js");
  await recordRelease(process.env.NIX_IR_HOME||join(homedir(),".nix-ir"),data);
}
console.log(JSON.stringify({verified:true,recorded:record,calls,...data.aggregate}));
