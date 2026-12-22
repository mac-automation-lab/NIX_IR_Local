import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseStart } from "./release-start.mjs";
const next=["inventory","compare","policy","inspect"];
const tree="a".repeat(40);
const plan=()=>({next,stopOnFailure:true});
const revision=()=>tree;
const read=step=>({step,ok:true,tree,text:"result "+step});
test("preflight passes complete evidence in order",async()=>{
  const r=await releaseStart({plan,revision,read});
  assert.deepEqual(r.completed.map(v=>v.step),next);
  assert.ok(next.every(step=>r.context.includes("result "+step)));
});
test("no writes, stale snapshots, partial preflight or extra steps",async()=>{
  for(const extra of [{requiresAuthorization:true},{next:[...next,"commit"]},{stop:"denied"}]){
    let called=false;
    await assert.rejects(releaseStart({plan:()=>({...plan(),...extra}),revision,read:()=>{called=true;}}));
    assert.ok(!called);
  }
  let calls=0;
  await assert.rejects(releaseStart({plan,read,revision:()=>++calls===6?"b".repeat(40):tree}),/changed/);
  for(const extra of [{ok:false},{tree:"b".repeat(40)},{step:"publish"},{text:""},{text:"a".repeat(65537)}]){
    const seen=[];
    await assert.rejects(releaseStart({plan,revision,read:step=>{
      seen.push(step);
      return step==="compare"?{...read(step),...extra}:read(step);
    }}));
    assert.deepEqual(seen,["inventory","compare"]);
  }
});
