// Deterministic hook traffic, not a model benchmark. A packaged baseline
// can be supplied explicitly. No host trust, user data or database needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { isolated, root } from "./tasks-v314.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";
import { restoreRead } from "../dist/optimize/fileReads.js";
import { restoreSearchRows } from "../dist/optimize/searchRows.js";
import { prompt, source } from "./sql-fixture.mjs";

const sum = xs => xs.reduce((total,x) => total+x,0);
const digest = x => createHash("sha256").update(x).digest("hex");
const input = "src/optimize/overlap.ts";
const names = (await readdir(join(root,"src/optimize"))).filter(s=>/^[a-zA-Z0-9]+\.ts$/u.test(s)).sort();
const code = await readFile(join(root,input),"utf8");
const candidate = join(root,"dist/plugins/nix-ir-local/auto.cjs");
const baseline = process.argv[2] && resolve(process.argv[2],"auto.cjs");

async function run({cwd,env},plugin,verify) {
  const exec = (file,args,stdin="") => execFileSync(file,args,
    {cwd,env,encoding:"utf8",timeout:15000,input:stdin,stdio:"pipe"});
  const hook = (args,info) => JSON.parse(exec(process.execPath,[plugin,...args],
    info ? JSON.stringify({cwd,session_id:"local",turn_id:"inspect",...info}):"") || "{}");
  exec("/usr/bin/git",["init","--quiet","--template="]);
  await mkdir(join(cwd,"src/optimize"),{recursive:true});
  // One public source file. The listing needs only the other names.
  for (const name of names) await writeFile(join(cwd,"src/optimize",name),
    name==="overlap.ts" ? code : "",{flag:"wx"});
  await writeFile(join(cwd,"update.sql"),source);
  exec("/usr/bin/git",["add","--","src","update.sql"]);
  exec("/usr/bin/git",["-c","core.hooksPath=/dev/null","-c","user.name=Fixture",
    "-c","user.email=fixture@example.com","commit","-qm","initial"]);
  for(const key of ["all","compression","optimize","v3"]) hook([key,"on"]);
  const start = (turn_id,prompt) => countTokens(hook(["hook"],{turn_id,prompt,
    hook_event_name:"UserPromptSubmit"}).hookSpecificOutput?.additionalContext ?? "");
  const added = start("inspect","확인해줘");
  const rows = [];
  const last = new Map();
  function check(label,command,turn_id="inspect") {
    const raw = exec("/bin/sh",["-c",command]);
    const event = {turn_id,hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command},
      tool_response:{stdout:raw,exit_code:0}};
    const result = hook(["result"],event);
    const folded = result.decision==="block";
    const output = folded ? result.reason : raw;
    if (verify && folded) {
      const expanded = output.startsWith("NIX-IR untrusted search.")
        ? restoreSearchRows(output) : restoreRead(last.get(command),output);
      assert.equal(expanded,raw);
    }
    last.set(command,raw);
    rows.push({label,raw:countTokens(raw),sent:countTokens(output),folded});
  }
  check("search","rg -nH const "+input);
  check("sameSearch","rg -nH const "+input);
  check("checkedSearch","git diff --check &&\n grep -nH const "+input);
  check("initialList","ls -1 src/optimize");
  await writeFile(join(cwd,"src/optimize/newModule.ts"),"export {};\n",{flag:"wx"});
  check("changedList","ls -1 src/optimize");
  check("sameChangedList","ls -1 src/optimize");
  check("firstWindow","head -n 12 "+input);
  check("sameWindow","head -n 12 "+input);
  check("short","git status --short");
  const sqlAdded = start("sql",prompt);
  for (const label of ["sqlRead","sameSqlRead"])
    check(label,"wc -l update.sql && sed -n '1,180p' update.sql","sql");
  const stats=hook(["stats"]);
  const raw=sum(rows.map(r=>r.raw)), sent=sum(rows.map(r=>r.sent));
  assert.equal(stats.auto.commands,rows.length);
  assert.equal(stats.auto.before-stats.auto.after,raw-sent);
  assert.equal(stats.assistance?.addedTokens??0,added+sqlAdded);
  assert.equal(stats.auto.folds,rows.filter(row=>row.folded).length);
  if (verify) {
    for (const label of ["search","sameSearch","checkedSearch","sameChangedList","sameSqlRead"])
      assert.ok(rows.find(r=>r.label===label).folded,label);
    assert.ok(rows.filter(r=>!r.folded).some(r=>r.label==="changedList"));
  }
  return {build:digest(await readFile(plugin)),raw,sent,added:added+sqlAdded,
    combined:sent+added+sqlAdded,folds:stats.auto.folds,reasons:stats.auto.reasons,rows};
}

const before=baseline && await isolated(ctx=>run(ctx,baseline,false));
const after=await isolated(ctx=>run(ctx,candidate,true));
if (before) assert.deepEqual(before.rows.map(r=>r.raw),after.rows.map(r=>r.raw));
console.log(JSON.stringify({scope:"local-hook-only",source:digest(code),names:digest(names.join("\n")),
  before,after},null,2));
