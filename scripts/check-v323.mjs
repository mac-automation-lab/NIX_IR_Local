// A successful cost experiment does not authorize installation.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {verifyBound} from "./check-v321.mjs";
import {metadata as previous,verify as verifyPrior} from "./check-v322.mjs";
import {assessNonIncrease} from "./nonincrease.mjs";

export const metadata={...previous,versions:{base:previous.versions.base,candidate:"3.23.0"}};
export const inputMetadata={...metadata,mode:"input-only",bothOn:false};
const last=verifyPrior(JSON.parse(await readFile(new URL("../benchmarks/v3.22-live.json",import.meta.url),"utf8")));
const responseCap=last.allAttempts.candidate.responses-2;
const featureCap=last.byType.feature.candidate.responses-2;
assert.equal(responseCap,46);
assert.equal(featureCap,10);

export function verify(data,expectedLiveDigests) {
  const result=verifyBound(data,expectedLiveDigests,metadata);
  const nonIncrease=data.bothOn?assessNonIncrease(data):null;
  const blockedBy=[...result.blockedBy,...(nonIncrease?.blockedBy??[]).map(k=>"increase."+k)];
  const reasons=result.blockedBy.filter(k=>k==="input-only" || /-(?:usage|trace|context)$/u.test(k));
  if (nonIncrease) {
    if(result.allAttempts.candidate.passed!==metadata.plannedPairs) reasons.push("candidate-quality");
    if(result.allAttempts.candidate.responses>responseCap) reasons.push("two-fewer-responses");
    if(result.byType.feature.candidate.responses>featureCap) reasons.push("feature-responses");
    for (const k of nonIncrease.overall.blockedBy) {
      if (k!=="firstUncached") reasons.push("increase."+k);
    }
  }
  // Keep offline recomputation distinct from live identity verification.
  const bound=Boolean(expectedLiveDigests && data.bothOn);
  const experiment={responseCap,featureCap,reasons,criteriaMet:!reasons.length,bound,
    confirmed:bound && !reasons.length};
  if (data.bothOn && !experiment.criteriaMet) blockedBy.push("experiment");
  return {...result,nonIncrease,experiment,blockedBy,
    deploymentAllowed:result.deploymentAllowed && nonIncrease?.passed===true && experiment.confirmed};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv.length<=3);
    const file=process.argv[2]??new URL("../benchmarks/v3.23-live.json",import.meta.url);
    const result=verify(JSON.parse(await readFile(file,"utf8")));
    console.log(JSON.stringify({verified:true,...result}));
    if (!result.deploymentAllowed) process.exitCode=1;
  } catch(error) {
    console.log(JSON.stringify({verified:false,deploymentAllowed:false,code:error?.code??"invalid_report"}));
    process.exitCode=2;
  }
}
