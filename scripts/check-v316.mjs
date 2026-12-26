import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {checkReport, metadata as prior, plus, empty} from "./check-v314.mjs";

export const metadata = {...prior, versions:{base:"3.15.0",candidate:"3.16.0"},
  scenario:"ordinary-development", delegation:"enabled-direct-children-included"};

export function verify(data, expected=metadata) {
  const summary=checkReport(data,expected);
  const children={};
  for (const k of ["base","candidate"]) {
    const arms=data.pairs.map(p=>p[k]);
    const sizes=arms.flatMap(a=>a.childRecords);
    const rows=arms.flatMap(a=>a.records.slice(a.records.length-a.childRecords.reduce((n,c)=>n+c,0)));
    children[k]={threads:sizes.length,responses:rows.length,...rows.reduce(plus,empty())};
  }
  return {...summary,children};
}

if (resolve(process.argv[1]??"")===fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length<=3);
  const path=process.argv[2]??new URL("../benchmarks/v3.16-live.json",import.meta.url);
  const data=JSON.parse(await readFile(path,"utf8"));
  console.log(JSON.stringify({verified:true,...verify(data)}));
}
