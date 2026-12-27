// Keep the stronger release criteria separate from the regression check.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {metadata as previous,verifyBound} from "./check-v321.mjs";
import {assessNonIncrease} from "./nonincrease.mjs";

export const metadata={...previous,versions:{base:previous.versions.base,candidate:"3.22.0"}};
export const inputMetadata={...metadata,mode:"input-only",bothOn:false};

export function verify(data,expectedLiveDigests) {
  const result=verifyBound(data,expectedLiveDigests,metadata);
  const nonIncrease=data.bothOn?assessNonIncrease(data):null;
  const blockedBy=[...result.blockedBy,...(nonIncrease?.blockedBy??[]).map(k=>"increase."+k)];
  return {...result,nonIncrease,blockedBy,
    deploymentAllowed:result.deploymentAllowed && nonIncrease?.passed===true};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv.length<=3);
    const file=process.argv[2]??new URL("../benchmarks/v3.22-live.json",import.meta.url);
    const result=verify(JSON.parse(await readFile(file,"utf8")));
    console.log(JSON.stringify({verified:true,...result}));
    if (!result.deploymentAllowed) process.exitCode=1;
  } catch(error) {
    console.log(JSON.stringify({verified:false,deploymentAllowed:false,code:error?.code??"invalid_report"}));
    process.exitCode=2;
  }
}
