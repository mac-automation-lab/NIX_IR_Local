import { localWork } from "../optimize/work.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { disable, setAll, setCompression, setOptimization, setV3 } from "../auto/bindings.js";
import { gather } from "../optimize/gather.js";
import { configureLocations } from "../optimize/locator.js";
import { submitted } from "../optimize/hooks.js";
import { workingSet } from "../optimize/workingSet.js";

let base: string, cwd: string, root: string;
const a = "src/card.ts", b = "src/rate.ts";
const card = "export function cardTotal(value:number){return value*2}\nconst unrelated = 42;\n";
const rate = "export function getRate(){return 5}\nconst unrelated = 30;\n";
async function prompt(text: string, turn_id = "one", permission_mode?: string) {
  const event = {session_id:"room",turn_id,hook_event_name:"UserPromptSubmit",cwd,prompt:text,permission_mode};
  await submitted(root,event);
  return (await workingSet(root,event).catch(() => undefined))?.hookSpecificOutput.additionalContext;
}
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(),"nix-gather-")));
  cwd = join(base,"work");
  root = join(base,"state");
  await mkdir(join(cwd,"src"),{recursive:true});
  for (const f of [setAll,setOptimization,setCompression]) await f(root,true);
  await writeFile(join(cwd,a),card);
  await writeFile(join(cwd,b),rate);
  for (const args of [["init","-q","--template="],["add","--",a,b]]) execFileSync("/usr/bin/git",args,{
    cwd,stdio:"ignore",env:{HOME:base,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}});
});
afterEach(async () => { await rm(base,{recursive:true,force:true}); });

it("fetches two exact functions, skipping unrelated declarations and respecting raw requests",async()=>{
  const task = "src/card.ts의 cardTotal 함수와 src/rate.ts의 getRate 함수를 수정해줘";
  const text = await prompt(task);
  expect(text).toContain("return value*2");
  expect(text).toContain("return 5");
  expect(text).not.toContain("unrelated");
  expect(await prompt(task+" 원문 그대로", "two")).toBeUndefined();
  expect(await prompt(task,"three","plan")).toBeUndefined();
});
it("combines symbol, range and diff, only reusing an explicitly known view in the same thread",async()=>{
  const files=[{path:a,symbol:"cardTotal"},{path:b,start:1,end:1},{path:a,diff:true}];
  const first=await gather(root,cwd,{files},"room");
  expect(first.files[0].text).toContain("return value*2");
  expect(first.files[1].text).toBe(rate.split("\n")[0]);
  expect(first.files[2].text).toBe("");
  const query={files:files.map((q,i)=>({...q,previous:first.files[i].receipt}))};
  expect((await gather(root,cwd,query,"room")).files.every(f=>f.unchanged && !("text" in f))).toBe(true);
  expect((await gather(root,cwd,query,"other")).files.every(f=>typeof f.text==="string")).toBe(true);
  await writeFile(join(cwd,a),card.replace("*2","*3"));
  const changed=await gather(root,cwd,query,"room");
  expect(changed.files[0].text).toContain("return value*3");
  expect(changed.files[1].unchanged).toBe(true);
  expect(changed.files[2].text).toContain("-export function");
  const moved={files:[{...query.files[1],start:2,end:2}]};
  expect((await gather(root,cwd,moved,"room")).files[0].text).toContain("unrelated");
});
it("rejects unknown scope, unsafe paths, ambiguous and oversize selectors",async()=>{
  await writeFile(join(cwd,"other.ts"),card);
  for(const file of [{path:a},{path:a,command:"pwd"},{path:a,start:1,end:100},{path:a,start:1,end:1,diff:true},
    {path:"../src/card.ts",diff:true},{path:"other.ts",symbol:"cardTotal"},{path:a,symbol:"unknown"}])
    await expect(gather(root,cwd,{files:[file]})).rejects.toThrow();
  await disable(root,join(cwd,"src"));
  await expect(gather(root,cwd,{files:[{path:b,diff:true}]})).rejects.toThrow();
});
it("gives one location only on explicit enrollment, invalidating old/ambiguous and cleared paths",async()=>{
  const text = "cardTotal 함수를 수정해줘";
  expect(await prompt(text)).toBeUndefined();
  await configureLocations(root,cwd,{paths:[a,b]});
  const found=await prompt(text,"registered");
  expect(found).toContain('["src/card.ts",1]');
  expect(found).not.toContain("return");
  expect(await prompt(text+" 읽지 마세요","deny")).toBeUndefined();
  await writeFile(join(cwd,b),card);
  expect(await prompt(text,"ambiguous")).toBeUndefined();
  await writeFile(join(cwd,b),rate);
  await configureLocations(root,cwd,{paths:[]});
  expect(await prompt(text,"cleared")).toBeUndefined();
});
it("does not use a disabled, excluded, unsafe or replaced locator file",async()=>{
  await configureLocations(root,cwd,{paths:[a]});
  await setV3(root,false);
  expect(await prompt("cardTotal 함수를 수정해줘")).toBeUndefined();
  await setV3(root,true);
  await rm(join(cwd,a));
  await symlink(join(cwd,b),join(cwd,a));
  expect(await prompt("getRate 함수를 수정해줘","replaced")).toBeUndefined();
  await expect(configureLocations(root,cwd,{paths:[a]})).rejects.toThrow();
  await expect(configureLocations(root,cwd,{paths:[".env"]})).rejects.toThrow();
  await disable(root,join(cwd,"src"));
  await expect(configureLocations(root,cwd,{paths:[b]})).rejects.toThrow();
});

it("only suggests an exact authorized group, with no shell side effects or free-form arguments",async()=>{
  const advice = await prompt("pnpm typecheck, pnpm test 실행해줘");
  expect(advice).toContain('{"checks":["types","test"]}');
  for (const [i,text] of ["pnpm typecheck, pnpm test 실행하지 마","run pnpm typecheck and pnpm test partial",
    "run pnpm test and pnpm build --unsafe","run pnpm typecheck and pnpm test; echo hello"].entries())
    expect(await prompt(text,"deny"+i)).toBeUndefined();
});
it("uses an explicit unique secondary anchor for an oversized edit and never includes credential values",async()=>{
  const body = Array.from({length:14},(_,i)=>"  value += adjust(value, rank, exchange, tier, customer, level, "+i+");");
  body.splice(9,0,'  if (!value) throw Error("missing_amount");');
  const source = "export function cardTotal(value:number){\n"+body.join("\n")+"\n  return value;\n}\n"+"\n".repeat(45);
  const request = "src/card.ts의 cardTotal 함수에 missing_amount 예외 처리를 추가해줘";
  await writeFile(join(cwd,a),source);
  const out = await prompt(request);
  expect(out).toContain("missing_amount");
  expect(out).not.toContain("level, 0)");
  await writeFile(join(cwd,a),source+"const token = 'test';\n");
  expect(await prompt(request,"secrets")).toBeUndefined();
});
it("distinguishes an unrelated typed cancellation object from a credential assignment",async()=>{
  const request = "src/card.ts의 cardTotal 함수에 계산을 추가해줘";
  const sample = card + "\n".repeat(40);
  await writeFile(join(cwd,a),sample+"const token: ts.CancellationToken = {\n  isCancellationRequested: () => false\n};\n");
  expect(await prompt(request)).toContain("return value*2");
  await writeFile(join(cwd,a),sample+"const token: ts.CancellationToken = 'fixture';\n");
  expect(await prompt(request,"other")).toBeUndefined();
});


it("bundles a checked view with a bounded read-only brief, or omits successful source", async () => {
  const query = { read: [{path:a,symbol:"cardTotal"},{path:a,start:1,end:1}],
    verify:{checks:["diff"]}, review:{scope:"working",checks:["correctness"]} };
  const result = await localWork(root,cwd,query);
  expect(result).toMatchObject({ok:true,results:[{id:"diff",ok:true}],review:{fork_turns:"none"}});
  expect(JSON.stringify(result)).toContain("value*2");
  const lean = await localWork(root,cwd,{...query,returnSource:"failure"});
  expect(lean).toMatchObject({ok:true,sourceOmitted:true});
  expect(lean).not.toHaveProperty("files");
  expect(JSON.stringify(lean)).not.toContain("value*2");
  expect(JSON.stringify(lean).split(a)).toHaveLength(2);
  await writeFile(join(cwd,a),card.replace("2}","3}   "));
  const failed=await localWork(root,cwd,{...query,returnSource:"failure"});
  expect(failed).toMatchObject({ok:false,results:[{id:"diff",ok:false}]});
  expect(failed).not.toHaveProperty("review");
  expect(JSON.stringify(failed)).toContain("value*3");
});

it("preflights all selectors, filters and review scope before invoking package scripts", async () => {
  await writeFile(join(cwd,"package.json"),JSON.stringify({scripts:{build:"touch called"}}));
  const verify={checks:["build"]}, read=[{path:a,start:1,end:1}];
  for (const q of [{read,verify,command:"pwd"},{read:[...read,{path:"missing.ts",diff:true}],verify},
    {read,verify,review:{files:[b],scope:"staged",checks:["tests"]}},
    {read,verify:{checks:["test"],files:["../outside.test.ts"]}},
    {read,verify:{checks:["build","build"]}}])
    await expect(localWork(root,cwd,q)).rejects.toThrow();
  const {access}=await import("node:fs/promises");
  await expect(access(join(cwd,"called"))).rejects.toThrow();
  await disable(root,cwd);
  await expect(localWork(root,cwd,{read,verify})).rejects.toThrow();
  await expect(access(join(cwd,"called"))).rejects.toThrow();
});

it("discards stale source when a project check mutates a tracked file", async () => {
  await writeFile(join(cwd,"package.json"),JSON.stringify({scripts:{build:"echo changed >> src/card.ts"}}));
  const result=await localWork(root,cwd,{read:[{path:a,start:1,end:1}],verify:{checks:["build"]}});
  expect(result).toEqual({ok:false,error:"inputs_changed",attempted:["build"]});
},15000);

it("keeps edits in the native tool and never runs the requested test in a hook",async()=>{
  const query="src/card.ts의 cardTotal 함수를 수정하고 pnpm test 실행해줘";
  await writeFile(join(cwd,"package.json"),JSON.stringify({scripts:{test:"touch test-ran"}}));
  const advice = await prompt(query);
  expect(advice).toContain("native patch");
  expect(advice).toContain("Stop on failure.");
  expect(advice).toContain("One functions.exec if ready");
  expect(advice).toContain("On success await checks verbatim");
  expect(advice).toContain("return value*2");
  expect(advice).not.toMatch(/unrelated|touch|test-ran/);
  expect(await readFile(join(cwd,a),"utf8")).toBe(card);
  await expect(readFile(join(cwd,"test-ran"))).rejects.toMatchObject({code:"ENOENT"});
  expect(advice).not.toContain("one host call");
  expect(await prompt(query+" 취소","cancel") ?? "").not.toContain("native patch");
  expect(await prompt(query,"plan","plan")).toBeUndefined();
});
