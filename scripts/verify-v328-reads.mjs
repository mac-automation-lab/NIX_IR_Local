// Offline regression with the actual packaged hooks and a literal local
// read. Run after building and staging a 3.27.0 snapshot. No DB or model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isolated, root } from "./tasks-v314.mjs";
import { prompt, source } from "./sql-fixture.mjs";
import { restoreRead } from "../dist/optimize/fileReads.js";
import { countTokens } from "../dist/benchmark/tokens.js";

const commands = [
  "wc -l update.sql && sed -n '1,180p' update.sql",
  "cat update.sql; git status --short; ls -1",
];
async function run({cwd,env},plugin,command) {
  const exec=(file,args,input="") => execFileSync(file,args,{cwd,env,input,encoding:"utf8",timeout:15000});
  const event = {cwd,session_id:"offline",turn_id:"repeat"};
  const hook=(args,extra) => JSON.parse(exec(process.execPath,[join(root,plugin,"auto.cjs"),...args],
    extra ? JSON.stringify({...event,...extra}) : "") || "{}");
  exec("/usr/bin/git",["init","-q","--template="]);
  await writeFile(join(cwd,"update.sql"),source);
  exec("/usr/bin/git",["add","--","update.sql"]);
  for (const name of ["all","compression","composer","optimize","v3"]) hook([name,"on"]);
  const add=hook(["hook"],{hook_event_name:"UserPromptSubmit",prompt}).hookSpecificOutput?.additionalContext ?? "";
  const reads=[];
  let original;
  for (let i=0;i<2;i++) {
    const text=exec("/bin/sh",["-c",command]);
    const output=hook(["result"],{hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command},tool_response:text});
    const feedback=output.decision==="block" ? output.reason : text;
    if (!i) { assert.equal(feedback,text); original=text; }
    if (feedback!==text) assert.equal(restoreRead(original,feedback),text);
    reads.push(countTokens(feedback));
  }
  const stats=hook(["stats"]).auto;
  const added=countTokens(add);
  assert.equal(stats.before-stats.after,reads[0]-reads[1]);
  return {added,reads,combined:added+reads[0]+reads[1],folds:stats.folds,reasons:stats.reasons};
}
for (const command of commands) {
  const base=await isolated(ctx=>run(ctx,".deploy/v328/base",command));
  const candidate=await isolated(ctx=>run(ctx,"dist/plugins/nix-ir-local",command));
  console.log({command,base,candidate});
  assert.equal(base.folds,0);
  assert.equal(candidate.folds,1);
  assert.equal(base.reads[0],candidate.reads[0]);
  assert.ok(candidate.combined<base.combined);
}
