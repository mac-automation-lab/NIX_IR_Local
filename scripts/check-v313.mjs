// The older pair remains a distinct comparison. The standalone project may
// have two different, valid implementations of the same function.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, cost, lastUsage, originalCases, summarize, verifyReport } from "./check-v312.mjs";

const standalone = [{ order: ["off","on"], tests: 8, exactPatch: false }];

export function aggregate(pairs) {
  const combined = summarize(pairs,[...originalCases,...standalone],true);
  return {
    existing: summarize(pairs.slice(0,2),originalCases,true),
    synthetic: summarize(pairs.slice(2),standalone,true),
    combined,
  };
}

// A first, unpaired OFF attempt passed the tests but failed final source
// verification. Preserve the runner's counters and show the additional cost
// separately. This unequal run count is unsuitable for a paired comparison.
export function includingRejected(result, rejected) {
  const { snapshots, commands, edits, failures, ...metadata } = rejected;
  assert.deepEqual(metadata,{verified:false,task:1,enabled:false,probe:false,stage:"patch",
    sourceTokens:0,checked:true,patched:true});
  assert.ok([commands,edits,failures].every(n=>Number.isSafeInteger(n) && n>=0 && n<=1e9));
  const tools = commands+edits;
  assert.ok(commands>0 && edits>0 && failures<=tools-2);
  const additional = {...lastUsage(snapshots),responses:snapshots.length,tools};
  const add = (scope,delta) => Object.fromEntries(Object.keys(additional).map(k=>[k,scope[k]+(delta?.[k]??0)]));
  function costs(group) {
    const off = add(group.off,additional), on = add(group.on);
    return {runs:group.runs+1,off,on,...compare(off,on)};
  }
  const credits = cost(additional)/1e6;
  return {additional,credits,existing:costs(result.existing),combined:costs(result.combined)};
}

export function checkReport(data) {
  const { rejectedAttempt, allCosts, ...report } = data;
  const result = verifyReport(report,"3.13.0",aggregate);
  assert.equal(Object.hasOwn(data,"rejectedAttempt"),Object.hasOwn(data,"allCosts"));
  if (Object.hasOwn(data,"rejectedAttempt")) {
    assert.deepEqual(allCosts,includingRejected(result,rejectedAttempt));
    return {...result,allCosts};
  }
  return result;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length,2);
  const data = JSON.parse(await readFile(new URL("../benchmarks/v3.13-live.json",import.meta.url),"utf8"));
  console.log(JSON.stringify({verified:true,...checkReport(data)}));
}
