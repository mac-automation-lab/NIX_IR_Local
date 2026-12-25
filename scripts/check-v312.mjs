// Recompute every aggregate from the public, anonymous CLI counters. Never
// write a comparison to the menu unless --record-menu is explicitly passed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tokens = ["input","cached","uncached","output","total"];
const baseActions = ["responses","tools","commands","edits","failures","tests","sourceTokens","folds"];
const weights = {uncached:200,cached:10,output:1000};
export const cost = r => r.uncached*weights.uncached+r.cached*weights.cached+r.output*weights.output;
const pct = (a,b) => a ? +((a-b)*100/a).toFixed(2) : null;
const exact = (row,keys) => assert.deepEqual(Object.keys(row).sort(),[...keys].sort());
const count = n => Number.isSafeInteger(n) && n>=0 && n<=1e9;

function validate(arm,enabled,tests,actions) {
  exact(arm,["usage","snapshots","verified",...actions,...(actions.includes("sourceFiles")?["referenceExact"]:[])]);
  assert.ok(arm.verified===true && actions.every(k=>count(arm[k])));
  assert.equal(arm.tests,tests);
  assert.equal(arm.tools,arm.commands+arm.edits);
  assert.ok(arm.commands>0 && arm.edits>0 && arm.failures<=arm.tools-2 && arm.folds<=arm.commands);
  assert.ok(Array.isArray(arm.snapshots));
  assert.equal(arm.snapshots.length,arm.responses);
  assert.ok(arm.responses>0 && arm.sourceTokens<=arm.snapshots[0].input);
  if (!enabled) assert.ok(!arm.sourceTokens && !arm.folds);
  if (actions.includes("sourceFiles")) {
    assert.equal(typeof arm.referenceExact,"boolean");
    assert.equal(Boolean(arm.sourceFiles),Boolean(arm.sourceTokens));
    assert.ok(arm.sourceFiles<=3 && arm.readAgain<=Math.min(1,arm.sourceFiles));
  }
  assert.deepEqual(arm.usage,lastUsage(arm.snapshots));
}

export function lastUsage(snapshots) {
  assert.ok(Array.isArray(snapshots) && snapshots.length);
  let prev = {input:0,cached:0,uncached:0,output:0,total:0};
  for (const row of snapshots) {
    exact(row,tokens);
    assert.ok(tokens.every(k=>count(row[k]) && row[k]>=prev[k]));
    assert.ok(row.input>prev.input && row.output>prev.output);
    assert.equal(row.input,row.cached+row.uncached);
    assert.equal(row.total,row.input+row.output);
    prev=row;
  }
  return prev;
}

export function compare(off,on) {
  const a=cost(off), b=cost(on);
  const reductionPct=Object.fromEntries(["total","uncached","responses","tools"].map(k=>[k,pct(off[k],on[k])]));
  reductionPct.credits=pct(a,b);
  // Test the threshold with integer arithmetic, before any display rounding.
  const allThree20Pct=[[off.total,on.total],[off.uncached,on.uncached],[a,b]]
    .every(([x,y])=>x>0 && y*5<=x*4);
  return {standard:{off:a/1e6,on:b/1e6},reductionPct,allThree20Pct};
}

export const originalCases = [
  {order:["off","on"],tests:6,exactPatch:true},
  {order:["on","off"],tests:8,exactPatch:true},
];

export function aggregate(pairs) {
  return summarize(pairs,originalCases);
}

export function summarize(pairs,cases,withContext=false) {
  assert.ok(Array.isArray(pairs) && pairs.length===cases.length);
  const actions = withContext ? [...baseActions,"sourceFiles","readAgain"] : baseActions;
  const comparisons=[];
  for (const [i,pair] of pairs.entries()) {
    exact(pair,["order","off","on","samePatch"]);
    assert.deepEqual(pair.order,cases[i].order);
    assert.equal(typeof pair.samePatch,"boolean");
    if (cases[i].exactPatch) assert.equal(pair.samePatch,true);
    if (withContext) {
      if (cases[i].exactPatch) assert.ok(pair.off.referenceExact && pair.on.referenceExact);
      if (pair.off.referenceExact && pair.on.referenceExact) assert.equal(pair.samePatch,true);
      if (pair.samePatch) assert.equal(pair.off.referenceExact,pair.on.referenceExact);
    }
    for (const key of pair.order) validate(pair[key],key==="on",cases[i].tests,actions);
    const flatten = arm => ({...arm.usage,responses:arm.responses,tools:arm.tools});
    comparisons.push(compare(flatten(pair.off),flatten(pair.on)));
  }
  function sum(key) {
    const rows=pairs.map(p=>p[key]);
    const totals=Object.fromEntries([...tokens,...actions].map(k=>[k,rows.reduce((n,r)=>n+(r.usage[k]??r[k]),0)]));
    const firstUncached=rows.reduce((n,r)=>n+r.snapshots[0].uncached,0);
    return {...totals,firstUncached,laterUncached:totals.uncached-firstUncached};
  }
  const off=sum("off"), on=sum("on");
  return {valid:true,wire:true,runs:2*pairs.length,sourceMisses:pairs.filter(p=>!p.on.sourceTokens).length,off,on,comparisons,
    passed:comparisons.filter(x=>x.allThree20Pct).length,...compare(off,on)};
}

export function verifyReport(report,version,calculate) {
  const {host,pairs,aggregate:result,...metadata}=report;
  assert.match(host,/^codex-cli \d+\.\d+\.\d+(?:-alpha[.\d]+)?$/u);
  assert.deepEqual(metadata,{version,scenario:"development",mode:"live",model:"gpt-6.3-astra",
    effort:"medium",estimatedOnly:true,weightsPerMillion:weights});
  assert.deepEqual(result,calculate(pairs));
  return result;
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  const record=process.argv[2]==="--record-menu";
  assert.equal(process.argv.length,record?3:2);
  const report=JSON.parse(await readFile(new URL("../benchmarks/v3.12-live.json",import.meta.url),"utf8"));
  const result=verifyReport(report,"3.12.0",aggregate);
  const {pairs}=report;
  if (record) {
    const volume=({uncached,cached,output})=>({uncached,cached,output});
    const sample={pairs:pairs.length,before:volume(result.off),after:volume(result.on)};
    const worker=fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs",import.meta.url));
    const saved=execFileSync(process.execPath,[worker,"development312"],
      {input:JSON.stringify(sample),encoding:"utf8",stdio:"pipe",timeout:15000});
    assert.deepEqual(JSON.parse(saved),sample);
  }
  console.log(JSON.stringify({verified:true,recorded:record,...result}));
}
