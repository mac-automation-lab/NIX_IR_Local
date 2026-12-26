import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {metadata as prior,verifyMeasured} from "./check-v318.mjs";

export const metadata={...prior,versions:{base:"3.18.0",candidate:"3.19.0"}};
export const verify=data=>verifyMeasured(data,metadata);

if(resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length<=3);
  const file=process.argv[2]??new URL("../benchmarks/v3.19-live.json",import.meta.url);
  console.log(JSON.stringify({verified:true,...verify(JSON.parse(await readFile(file,"utf8")))}));
}
