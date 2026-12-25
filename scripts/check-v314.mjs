// Recompute anonymous paired counts locally. No hooks, rollouts, auth or CLI.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const versions = {base:"3.13.0",candidate:"3.14.0"};
export const model = "gpt-6.3-astra", effort = "medium";
const weightsPerMillion = {uncached:200,cached:10,output:1000};
export const metadata = {versions,scenario:"maintenance",mode:"live",bothOn:true,model,effort,estimatedOnly:true,
  weightsPerMillion,sandbox:"workspace-write",toolNetwork:false,source:"token_usage_record",plannedPairs:20};
export const types = ["feature","bugfix","diagnostics","release"];
export const plan = Array.from({length:20},(_,i)=>({
  number:i+1,type:types[i%4],round:Math.floor(i/4)+1,
  order:(i+Math.floor(i/4))%2?["candidate","base"]:["base","candidate"],
}));
const fields = ["input","cached","uncached","output","total"];
const actions = ["commands","edits","mcp","failures","retries","sourceBytes"];
const exact = (o,keys)=>assert.deepEqual(Object.keys(o).sort(),[...keys].sort());
const counter = n=>Number.isSafeInteger(n) && n>=0 && n<=1e9;
export function counts(input,cached,output,total) {
  assert.ok([input,cached,output,total].every(counter) && cached<=input && input+output===total);
  return {input,cached,uncached:input-cached,output,total};
}
export const empty = ()=>counts(0,0,0,0);
export const plus = (a,b)=>Object.fromEntries(fields.map(k=>[k,a[k]+b[k]]));
const micro = r=>r.uncached*weightsPerMillion.uncached+r.cached*weightsPerMillion.cached+r.output*weightsPerMillion.output;
const validate = row=>assert.deepEqual(row,counts(row.input,row.cached,row.output,row.total));

function checkArm(arm, includeChildren) {
  exact(arm,["usage","records",...(includeChildren?["childRecords"]:[]),...actions,"commandSeen","answer","tests","patch","valid","stage"]);
  assert.ok(["interrupted","initialize","hooks","sandbox","turn","records","quality","complete"].includes(arm.stage));
  assert.ok(actions.every(k=>counter(arm[k])) && arm.failures<=arm.commands+arm.edits+arm.mcp);
  assert.ok(["commandSeen","answer","tests","patch","valid"].every(k=>typeof arm[k]==="boolean"));
  assert.ok(Array.isArray(arm.records));
  if (includeChildren) {
    assert.ok(Array.isArray(arm.childRecords) && arm.childRecords.every(n=>counter(n) && n>0));
    if (arm.childRecords.length) assert.ok(arm.childRecords.reduce((a,b)=>a+b,0)<arm.records.length);
  }
  validate(arm.usage);
  for (const row of arm.records) {
    validate(row);
    assert.ok(row.input>0 && row.output>0);
  }
  if (arm.records.length) assert.deepEqual(arm.usage,arm.records.reduce(plus,empty()));
  assert.equal(arm.valid,arm.stage==="complete");
  assert.equal(arm.valid,arm.commandSeen && arm.answer && arm.tests && arm.patch && arm.commands>0 && arm.records.length>0);
  if (arm.stage==="quality") assert.ok(arm.records.length>0);
}

function sum(arms) {
  const total=arms.map(arm=>arm.usage).reduce(plus,empty());
  for (const field of actions) total[field]=arms.reduce((n,a)=>n+a[field],0);
  total.responses=arms.reduce((n,a)=>n+a.records.length,0);
  total.tools=total.commands+total.edits+total.mcp;
  total.estimatedCredits=micro(total)/1e6;
  total.scheduled=arms.length;
  total.runs=arms.filter(a=>a.stage!=="interrupted").length;
  total.passed=arms.filter(arm=>arm.valid).length;
  total.incompleteRecords=arms.filter(arm=>!arm.records.length).length;
  return total;
}
const pct = (a,b)=>a ? 100*(a-b)/a : null;
function compare(pairs) {
  const base=sum(pairs.map(p=>p.base)), candidate=sum(pairs.map(p=>p.candidate));
  const reductionPct=Object.fromEntries(["total","uncached","output","responses","tools"].map(k=>[k,pct(base[k],candidate[k])]));
  reductionPct.credits=pct(micro(base),micro(candidate));
  if (base.incompleteRecords || candidate.incompleteRecords)
    for (const k of Object.keys(reductionPct)) reductionPct[k]=null;
  return {pairs:pairs.length,base,candidate,reductionPct};
}

// One-sided percentile bound on the weakest of the three reductions. Resample
// matched pairs WITHIN each workload, never independent arms or API responses.
// Pilot data (one observation per stratum) cannot support an uncertainty claim.
export function bootstrap(pairs) {
  if (pairs.length!==20) return null;
  const seed=3142026, draws=10000;
  let rng=seed;
  const strata=types.map(type=>pairs.filter(p=>p.type===type).map(p=>{
    const a=p.base.usage,b=p.candidate.usage;
    return [a.total,b.total,a.uncached,b.uncached,micro(a),micro(b)];
  }));
  assert.ok(strata.every(s=>s.length===5));
  const lower=[];
  for (let d=0;d<draws;d++) {
    const sums=[0,0,0,0,0,0];
    for (const stratum of strata) for (let n=0;n<5;n++) {
      rng=(Math.imul(1664525,rng)+1013904223)>>>0;
      const p=stratum[Math.floor(rng*5/2**32)];
      for (let j=0;j<6;j++) sums[j]+=p[j];
    }
    const [a,b,c,d2,e,f]=sums;
    if (!a || !c || !e) return null;
    lower.push(Math.min(pct(a,b),pct(c,d2),pct(e,f)));
  }
  lower.sort((a,b)=>a-b);
  return {draws,seed,confidence:0.95,jointLowerPct:lower[499]};
}

export function aggregate(pairs, includeChildren=false) {
  assert.ok(Array.isArray(pairs) && pairs.length>0 && pairs.length<=20);
  const valid=[],invalid=[];
  for (const [i,pair] of pairs.entries()) {
    const {base,candidate,...row}=pair;
    assert.deepEqual(row,plan[i]);
    checkArm(base,includeChildren);
    checkArm(candidate,includeChildren);
    if (base.valid && candidate.valid) valid.push(pair);
    else invalid.push(row.number);
  }
  const bounds=bootstrap(valid);
  const totals=compare(pairs);
  const {total,uncached,credits}=totals.reductionPct;
  const pointPct=Math.min(total??-Infinity,uncached??-Infinity,credits??-Infinity);
  const meets=threshold=>Boolean(bounds && pointPct>=threshold && bounds.jointLowerPct>=threshold);
  return {scheduled:pairs.length,attempted:pairs.filter(p=>p.base.stage!=="interrupted" || p.candidate.stage!=="interrupted").length,
    validPairs:valid.length,invalid,allAttempts:totals,
    byType:Object.fromEntries(types.map(t=>[t,compare(pairs.filter(p=>p.type===t))])),
    byOrder:Object.fromEntries(["base","candidate"].map(k=>[k,compare(pairs.filter(p=>p.order[0]===k))])),
    paired:compare(valid),bounds,
    meets40Pct:meets(40),meets45Pct:meets(45),meetsTarget:meets(50)};
}

export function checkReport(data, expected = metadata) {
  const {host,digests,pairs,aggregate:result,...meta}=data;
  assert.deepEqual(meta,expected);
  assert.match(host,/^codex-cli \d+\.\d+\.\d+(?:-alpha[.\d]+)?$/u);
  exact(digests,["base","candidate","protocol"]);
  for (const digest of Object.values(digests)) assert.match(digest,/^[0-9a-f]{64}$/u);
  assert.notEqual(digests.base,digests.candidate);
  const verified=aggregate(pairs, Boolean(expected.delegation));
  assert.deepEqual(result,verified);
  return verified;
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length<=3);
  const path=process.argv[2]??new URL("../benchmarks/v3.14-live.json",import.meta.url);
  const data=JSON.parse(await readFile(path,"utf8"));
  console.log(JSON.stringify({verified:true,...checkReport(data)}));
}
