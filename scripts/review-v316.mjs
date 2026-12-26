// Separate, explicitly requested peer review. Never pool these runs with
// the ordinary task schedule, even when the model chooses not to delegate.
import assert from "node:assert/strict";
import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {counts, empty, model, effort, plus} from "./check-v314.mjs";
const args=process.argv.slice(2);
const series=args[0]==="--v317" ? args.shift().slice(2) : "v316";
const inputOnly=series==="v317" && args[0]==="--input-only";
if (inputOnly) args.shift();
const {metadata}=await import("./check-"+series+".mjs");
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const sequence=["base","candidate","candidate","base"];
const spec={scenario:"requested-review",...(inputOnly?{mode:"input-only"}:{}),versions:metadata.versions,model,effort,
  promptDigest:"3bc18aa8ab9b4f3241376ab8d836239238f943457979974a625ecf14fd351820"};
const out=join(root,".deploy",series,"review.json");
const live=args[0]==="--live";
assert.ok(args.length<=1);
if (live) {
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY,"1");
  // Stored summaries can be checked with Node alone. Only live measurements
  // need the compiler, Git workspaces and the Codex runtime.
  const {maintenance}=await import("./development-v316.mjs");
  const {profiles,trial}=await import("./host-v314.mjs");
  const {isolated,prepare}=await import("./tasks-v314.mjs");
  const task=maintenance.find(t=>t.type==="diagnostics");
  const prompt=task.prompt+" 수정 후 검토자 한 명을 호출해 변경된 줄에 오류가 있는지 읽기 전용으로 확인받고 답변을 기다려 줘.";
  assert.equal(createHash("sha256").update(prompt).digest("hex"),spec.promptDigest);
  const data=await profiles(root,series,metadata.versions);
  if(inputOnly) {
    const {contexts}=await import("./context-v317.mjs");
    data.contexts=await contexts(data,[{...task,prompt}]);
  }
  const result={...spec,digests:data.digests,runs:[]};
  await writeFile(out,"",{flag:"wx",mode:0o600});
  for (const key of sequence) {
    const arm=await isolated(async ctx=>{
      const workload=await prepare(ctx,{...task,prompt});
      return trial(ctx,key,data,workload);
    });
    const {usage,records,childRecords,stage}=arm;
    result.runs.push({key,stage,usage,records,childRecords});
    await writeFile(out,JSON.stringify(result,null,2)+"\n");
    console.error(JSON.stringify({key,stage,responses:records.length,childRecords}));
    assert.ok(["complete","quality"].includes(stage),"Review coverage incomplete");
  }
}
const {digests,runs,...header}=JSON.parse(await readFile(live?out:args[0]??join(root,"benchmarks/v3."+series.slice(2)+"-review.json"),"utf8"));
assert.deepEqual(header,spec);
assert.deepEqual(runs.map(r=>r.key),sequence);
assert.deepEqual(Object.keys(digests).sort(),["base","candidate","protocol"]);
for (const d of Object.values(digests)) assert.match(d,/^[a-f0-9]{64}$/u);
const summary={};
for (const key of ["base","candidate"]) {
  const children=[], main=[];
  let passed=0, spawned=0;
  for (const run of runs.filter(r=>r.key===key)) {
    const {records,childRecords,usage,stage,...rest}=run;
    assert.deepEqual(rest,{key});
    assert.ok(["complete","quality"].includes(stage));
    for(const r of records) assert.deepEqual(r,counts(r.input,r.cached,r.output,r.total));
    assert.deepEqual(records.reduce(plus,empty()),usage);
    assert.ok(childRecords.every(n=>Number.isSafeInteger(n) && n>0));
    const split=records.length-childRecords.reduce((a,b)=>a+b,0);
    assert.ok(split>0);
    main.push(...records.slice(0,split));
    children.push(...records.slice(split));
    spawned+=childRecords.length;
    if(stage==="complete" && childRecords.length===1) passed++;
  }
  summary[key]={passed,spawned,childResponses:children.length,mainResponses:main.length,
    children:children.reduce(plus,empty()),all:main.concat(children).reduce(plus,empty())};
}
console.log(JSON.stringify(summary));
