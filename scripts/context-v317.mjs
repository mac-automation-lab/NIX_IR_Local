// Optional input-only experiment. Run a preflight fixture with no auth
// or registered plugin. The measured host is a separate clean Codex home.
// Never change the user's trust settings or silently fall back to this mode.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";

export async function preview(ctx, payload, prompt) {
  const {cwd,env}=ctx;
  const temp=join(env.TMPDIR,"nix-test");
  await mkdir(temp,{mode:0o700});
  const worker=join(temp,"preview.cjs");
  await writeFile(worker,payload.get("auto.cjs"),{flag:"wx",mode:0o600});
  const config={...env,CODEX_HOME:join(temp,"host"),HOME:temp,NIX_IR_HOME:join(temp,"state")};
  await mkdir(config.CODEX_HOME,{mode:0o700});
  const fixture=join(temp,"fixture.json");
  await writeFile(fixture,JSON.stringify({cwd,session_id:randomUUID(),turn_id:randomUUID(),
    hook_event_name:"UserPromptSubmit",prompt}),{flag:"wx",mode:0o600});
  const probe=String.raw`
    const {execFileSync}=require("node:child_process");
    const run=(...args)=>execFileSync(process.execPath,[process.argv[1],...args],{
      input:args[0]==="hook"?require("node:fs").readFileSync(process.argv[2]):"",
      stdio:"pipe",timeout:45000});
    for(const k of ["all","compression","optimize","v3"]) if(!JSON.parse(run(k,"on"))[k]) process.exit(1);
    process.stdout.write(run("hook"));`;
  const result=JSON.parse(execFileSync("codex",["sandbox","-c",'sandbox_mode="workspace-write"',
    "-c","sandbox_workspace_write.network_access=false","-c","sandbox_workspace_write.exclude_slash_tmp=true",
    "--",process.execPath,"-e",probe,worker,fixture],
    {cwd:cwd,env:config,encoding:"utf8",stdio:"pipe",timeout:62000}));
  assert.equal(result?.hookSpecificOutput?.hookEventName,"UserPromptSubmit");
  const text=result.hookSpecificOutput.additionalContext;
  assert.ok(typeof text==="string" && text.length>0 && Buffer.byteLength(text)<=7400);
  return text;
}

// Generate these before any model request. Only fixed, pinned workloads
// belong in this cache. No transcript or measurement credentials are read.
export async function contexts(data,tasks) {
  const {isolated,prepare}=await import("./tasks-v314.mjs");
  const map=new Map();
  for(const task of tasks) {
    const entries=await Promise.all(["base","candidate"].map(key=>isolated(async ctx=>{
      await prepare(ctx,task);
      return [key,await preview(ctx,data[key],task.prompt)];
    })));
    map.set(task.prompt,Object.fromEntries(entries));
  }
  return map;
}
