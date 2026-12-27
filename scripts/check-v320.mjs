// Offline validation only. A complete, well-formed experiment can still fail
// the release criteria. Input-only trials can never authorize deployment.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyMeasured} from "./check-v318.mjs";
import {metadata as prior,verify as verifyPrior} from "./check-v319.mjs";

export const metadata={...prior,versions:{base:"3.19.0",candidate:"3.20.0"}};
export const inputMetadata={...metadata,mode:"input-only",bothOn:false};

// The V3.19 candidate was measured with the installed launchers. Only its
// file digest is reused. Every baseline response is measured again.
const baseline=JSON.parse(await readFile(new URL("../benchmarks/v3.19-live.json",import.meta.url),"utf8"));
verifyPrior(baseline);
assert.equal(baseline.versions.candidate,metadata.versions.base);
assert.equal(baseline.digests.candidate,"7e00188f610f360d1ce6eb5ec4b093506374b38669e1291a3839364f99e625b9");
export function assertBaseDigest(digest) {
  assert.equal(digest,baseline.digests.candidate,"The baseline must match the measured V3.19 payload");
}

// Expected digests come from the runner's independently loaded live profiles.
// A standalone report can establish its metrics but cannot attest to the build.
export function verify(data,expectedLiveDigests) {
  assertBaseDigest(data.digests.base);
  const result=verifyMeasured(data,data.mode==="input-only"?inputMetadata:metadata);
  const {validPairs,allAttempts,bounds,tools}=result;
  const blockedBy=[];
  if (data.mode!=="live" || !data.bothOn) blockedBy.push("input-only");
  else if (!expectedLiveDigests) blockedBy.push("unbound-live");
  else assert.deepEqual(data.digests,expectedLiveDigests,"Live build or protocol changed");
  if (validPairs!==metadata.plannedPairs) blockedBy.push("quality");
  for (const key of ["base","candidate"]) {
    if (allAttempts[key].incompleteRecords) blockedBy.push(key+"-usage");
    if (tools[key].unavailable || tools[key].partial) blockedBy.push(key+"-trace");
    if (data.pairs.some(p=>!p[key].sourceBytes)) blockedBy.push(key+"-context");
  }
  for (const metric of ["total","uncached","credits"]) {
    const pct=allAttempts.reductionPct[metric];
    if (!Number.isFinite(pct) || pct<50) blockedBy.push(metric);
  }
  if (!(bounds?.jointLowerPct>=50)) blockedBy.push("joint-lower-bound");
  const deploymentAllowed=result.meetsTarget && blockedBy.length===0;
  return {...result,bothOn:data.bothOn,deploymentAllowed,blockedBy};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv.length<=3);
    const file=process.argv[2]??new URL("../benchmarks/v3.20-live.json",import.meta.url);
    const result=verify(JSON.parse(await readFile(file,"utf8")));
    console.log(JSON.stringify({verified:true,...result}));
    if (!result.deploymentAllowed) process.exitCode=1;
  } catch (error) {
    console.log(JSON.stringify({verified:false,deploymentAllowed:false,code:error?.code??"invalid_report"}));
    process.exitCode=2;
  }
}
