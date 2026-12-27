// Compare against the same measured 3.19.0 payload as V3.20. Offline
// verification never supplies an independent live build and protocol digest.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyMeasured} from "./check-v318.mjs";
import {assertBaseDigest,metadata as prior} from "./check-v320.mjs";

export const metadata={...prior,versions:{base:prior.versions.base,candidate:"3.21.0"}};
export const inputMetadata={...metadata,mode:"input-only",bothOn:false};

export function verify(data,expectedLiveDigests) {
  return verifyBound(data,expectedLiveDigests,metadata);
}

export function verifyBound(data,expectedLiveDigests,expectedLive) {
  assertBaseDigest(data.digests.base);
  const expected=data.mode==="input-only"?{...expectedLive,mode:"input-only",bothOn:false}:expectedLive;
  const result=verifyMeasured(data,expected);
  const {validPairs,allAttempts,bounds,tools}=result;
  const blockedBy=[];
  if (!expected.bothOn) blockedBy.push("input-only");
  else if (!expectedLiveDigests) blockedBy.push("unbound-live");
  else assert.deepEqual(data.digests,expectedLiveDigests,"Live build or protocol changed");
  if (validPairs!==expected.plannedPairs) blockedBy.push("quality");
  const firstUncached={};
  for (const key of ["base","candidate"]) {
    if (allAttempts[key].incompleteRecords) blockedBy.push(key+"-usage");
    if (tools[key].unavailable || tools[key].partial) blockedBy.push(key+"-trace");
    if (data.pairs.some(p=>!p[key].sourceBytes)) blockedBy.push(key+"-context");
    firstUncached[key]=data.pairs.reduce((sum,p)=>sum+p[key].records[0].uncached,0);
  }
  for (const metric of ["total","uncached","credits"]) {
    const pct=allAttempts.reductionPct[metric];
    if (!Number.isFinite(pct) || pct<50) blockedBy.push(metric);
  }
  if (!(bounds?.jointLowerPct>=50)) blockedBy.push("joint-lower-bound");

  // First response per arm, then weighted hit share over every response,
  // including child records. Compare exact ratios before display rounding.
  const {base,candidate}=allAttempts;
  if (firstUncached.candidate>firstUncached.base) blockedBy.push("first-uncached");
  const maintained=BigInt(candidate.cached)*BigInt(base.input)>=BigInt(base.cached)*BigInt(candidate.input);
  if (!maintained) blockedBy.push("cache-hit-rate");
  const deploymentAllowed=result.meetsTarget && blockedBy.length===0;
  return {...result,cache:{...result.cache,maintained},firstUncached,bothOn:data.bothOn,deploymentAllowed,blockedBy};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv.length<=3);
    const file=process.argv[2]??new URL("../benchmarks/v3.21-live.json",import.meta.url);
    const result=verify(JSON.parse(await readFile(file,"utf8")));
    console.log(JSON.stringify({verified:true,...result}));
    if (!result.deploymentAllowed) process.exitCode=1;
  } catch (error) {
    console.log(JSON.stringify({verified:false,deploymentAllowed:false,code:error?.code??"invalid_report"}));
    process.exitCode=2;
  }
}
