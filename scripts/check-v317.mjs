import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {metadata as previous,verify as paired} from "./check-v316.mjs";

export const metadata={...previous,versions:{base:"3.16.0",candidate:"3.17.0"}};
export function verify(data) {
  const result=paired(data,data.mode==="input-only"?{...metadata,mode:"input-only"}:metadata);
  assert.equal(data.pairs.length,metadata.plannedPairs);
  for(const pair of data.pairs) for (const k of ["base","candidate"])
    assert.ok(["complete","quality"].includes(pair[k].stage) && pair[k].records.length);
  const {base,candidate}=result.allAttempts;
  const hitRate=x=>100*x.cached/x.input;
  const cache={base:hitRate(base),candidate:hitRate(candidate),
    deltaPoints:hitRate(candidate)-hitRate(base),maintained:hitRate(candidate)>=hitRate(base)};
  return {...result,mode:data.mode,cache, fewerResponses:candidate.responses<base.responses};
}

if(resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length<=3);
  const file=process.argv[2]??new URL("../benchmarks/v3.17-live.json",import.meta.url);
  console.log(JSON.stringify({verified:true,...verify(JSON.parse(await readFile(file,"utf8")))}));
}
