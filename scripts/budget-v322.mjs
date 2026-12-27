// Compare the two reviewed builds in throwaway profiles. No thread,
// auth copy, live prompt, command execution by the model or raw output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { metadata } from "./check-v322.mjs";
import { maintenance } from "./development-v316.mjs";
import { profiles,trial } from "./host-v314.mjs";
import { isolated,prepare,root } from "./tasks-v314.mjs";

export function checkBudget(entries, count) {
  assert.equal(entries.size, maintenance.length);
  const tasks = maintenance.map(({type, prompt}) => {
    const pair = entries.get(prompt);
    function size(text) {
      assert.ok(typeof text === "string" && text.trim().length);
      const tokens = count(text);
      assert.ok(Number.isSafeInteger(tokens) && tokens > 0);
      return {tokens, bytes:Buffer.byteLength(text)};
    }
    const base = size(pair?.base), candidate = size(pair?.candidate);
    return {type,base,candidate,passed:candidate.tokens <= base.tokens};
  });
  const total = key => tasks.reduce((n,task) => n + task[key].tokens,0);
  return {mode:"context-only", deploymentAllowed:false, tasks,
    tokens:{base:total("base"),candidate:total("candidate")}, passed:tasks.every(t=>t.passed)};
}

async function preview(data,task,key) {
  return isolated(async ctx=>{
    await prepare(ctx,task);
    // With no task passed to trial, the host only performs hooks/list.
    // It verifies identity, source path and trust for all three hooks.
    await trial(ctx,key,data);
    const path=join(ctx.env.CODEX_HOME,"plugins/cache/personal/nix-ir-local",JSON.parse(data[key].get("plugin.json")).version,"auto.cjs");
    const invoke=(args,input)=>JSON.parse(execFileSync(process.execPath,[path,...args],
      {...ctx,stdio:"pipe",timeout:45000,encoding:"utf8",input}));
    for (const name of ["all","compression","optimize","v3"]) assert.equal(invoke([name,"on"])[name],true);
    const result=invoke(["hook"],JSON.stringify({cwd:ctx.cwd,session_id:randomUUID(),turn_id:randomUUID(),
      hook_event_name:"UserPromptSubmit",prompt:task.prompt}));
    assert.equal(result.hookSpecificOutput?.hookEventName,"UserPromptSubmit");
    return result.hookSpecificOutput.additionalContext;
  });
}

async function contexts(data) {
  const entries=new Map();
  for (const task of maintenance) {
    const base=await preview(data,task,"base");
    const candidate=await preview(data,task,"candidate");
    entries.set(task.prompt,{base,candidate});
  }
  return entries;
}

if (resolve(process.argv[1]??"") === fileURLToPath(import.meta.url)) {
  const next = process.argv[2]==="--v323";
  assert.equal(process.argv.length,next ? 3 : 2);
  const series = next ? "v323" : "v322";
  const expected = next ? (await import("./check-v323.mjs")).metadata : metadata;
  const {countTokens,encoding} = await import("../dist/benchmark/tokens.js");
  const data = await profiles(root,series,expected.versions);
  const result = checkBudget(await contexts(data),countTokens);
  console.log(JSON.stringify({...result,encoding,versions:expected.versions,
    baseDigest:data.digests.base,candidateDigest:data.digests.candidate},null,2));
  if (!result.passed) process.exitCode=1;
}
