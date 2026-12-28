import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, setAll, setCompression, setOptimization, setV3 } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { submitted, lifecycle } from "../optimize/hooks.js";
import { active, Project } from "../optimize/project.js";
import { batch, targets, workingSet } from "../optimize/workingSet.js";
import { restoreOverlap } from "../optimize/overlap.js";
import { fakeApiKey } from "./sensitive-fixtures.js";

const prompt = "그럼 JSON 제거하고 테이블 3개 구성으로 update.sql 수정해줘 DB 적용은 내가할게";
const block = [
  "CREATE TABLE tickets (", "    id BIGINT PRIMARY KEY,",
  ...Array.from({length:10},(_,i) => "    field_" + i + " VARCHAR(120) NOT NULL,"),
  "    items JSONB NOT NULL", ");",
].join("\n") + "\n";
const source = "BEGIN;\n\n"+block+"\nCREATE INDEX tickets_id ON tickets(id);\nCOMMIT;\n";
let tmp:string, root:string, cwd:string;
const git = (...args:string[]) => execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],
  {cwd,stdio:"ignore",env:{HOME:tmp,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}});
const event = (text=prompt,turn="turn")=>({cwd,prompt:text,hook_event_name:"UserPromptSubmit",session_id:"sql",turn_id:turn});
async function request(text=prompt,turn="turn",extra={}) {
  const e={...event(text,turn),...extra};
  await submitted(root,e);
  return (await workingSet(root,e).catch(()=>undefined))?.hookSpecificOutput.additionalContext;
}
beforeEach(async()=>{
  tmp=await realpath(await mkdtemp(join(tmpdir(),"nix-328-")));
  root=join(tmp,"state"); cwd=join(tmp,"repo");
  await mkdir(cwd);
  git("init","--quiet","--template=");
  await writeFile(join(cwd,"update.sql"),source);
  git("add","--","update.sql");
  for(const enable of [setAll,setOptimization,setCompression]) await enable(root,true);
});
afterEach(async()=>{await rm(tmp,{recursive:true,force:true});});

describe("intent-driven development",()=>{
  it("requires an explicit code edit and an unambiguous path",()=>{
    expect(targets(prompt)).toMatchObject({files:[{path:"update.sql",symbols:["JSON"]}],
      focus:{kind:"sql",tables:3,userApplies:true}});
    for(const p of ["JSON 제거 update.sql","update.sql JSON 제거 예시 설명해줘","JSON 변경해줘",
      "JSON 제거하고 ../update.sql 수정해줘","update.sql JSON 수정해줘 DB 적용해줘",
      "update.sql JSON 읽지 말고 수정해줘", "Do not edit JSON in update.sql", "update.sql JSON 수정해줘 원문 그대로"])
      expect(targets(p)?.focus,p).toBeUndefined();
  });

  it("supplies a complete tracked table once, preserving the native edit boundary",async()=>{
    const ctx=await request();
    expect(ctx).toContain("No DB execution");
    expect(ctx).toContain("3 tables");
    expect(ctx).toContain("on success");
    expect(ctx).toContain("await tools.apply_patch, on success await tools.exec_command");
    expect(ctx).toContain("grep -inE");
    expect(JSON.parse(ctx!.split("\n")[1])).toEqual(["update.sql",3,block.trimEnd()]);
    expect(countTokens(ctx!)).toBeLessThanOrEqual(256);
    expect(await request()).toBeUndefined();
    expect(await readFile(join(cwd,"update.sql"),"utf8")).toBe(source);
    const stats=await new Project(root,(await active(root,cwd))!).stats();
    expect(stats.assistance?.addedTokens).toBe(countTokens(ctx!));
    expect(stats.saved).toBe(0);
    const result=await lifecycle(root,"result",{...event(),hook_event_name:"PostToolUse",tool_name:"Bash",
      tool_input:{command:"sed -n '3,16p' update.sql"}, tool_response:{stdout:block,exit_code:0}});
    expect(result?.reason).toContain("attached");
    expect(restoreOverlap([{path:"update.sql",start:3,text:block}],result!.reason!)).toBe(block);
    const mixed=await lifecycle(root,"result",{...event(),hook_event_name:"PostToolUse",tool_name:"Bash",
      tool_input:{command:"rg -ic JSON update.sql && sed -n '3,16p' update.sql"}, tool_response:"1\n"+block});
    expect(mixed?.reason).toContain("@@ output 1 @@\n1\n");
    expect(restoreOverlap([{path:"update.sql",start:3,text:block}],mixed!.reason!)).toBe("1\n"+block);
  });

  it("only counts declarations and diff changes on an explicit local check",async()=>{
    const value=await batch(root,cwd,{mode:"check",files:[{path:"update.sql"}]});
    expect(value.files[0]).toMatchObject({declarations:{tables:1,json:true,foreignKeys:0}});
    const edited=source.replace("items JSONB NOT NULL","value TEXT");
    await writeFile(join(cwd,"update.sql"),edited);
    const final=await batch(root,cwd,{mode:"check",files:[{path:"update.sql"}]});
    expect(final.files[0]).toMatchObject({added:1,removed:1,declarations:{tables:1,json:false,foreignKeys:0}});
    expect(JSON.stringify(final)).not.toContain("tickets");
    expect(await readFile(join(cwd,"update.sql"),"utf8")).toBe(edited);
  });

  it("selects named lowercase fields in ordinary source edits",async()=>{
    const settings="export const options = { timeout: 20 };\n"+"\n".repeat(9)+"const unused = 4;\n";
    await writeFile(join(cwd,"options.ts"),settings);
    git("add","options.ts");
    const ctx=await request("options.ts에서 timeout 필드를 60으로 변경해줘");
    expect(ctx).toContain("timeout: 20");
    expect(ctx).not.toContain("unused");
    expect(ctx).toContain("on success");
  });

  it("does not attach if the project, message, source, or budget is unsuitable",async()=>{
    expect(await request(prompt,"plan",{permission_mode:"plan"})).toBeUndefined();
    expect(await request(prompt,"agent",{agent_id:"child"})).toBeUndefined();
    expect(await request(prompt+" 원문 그대로","raw")).toBeUndefined();
    await writeFile(join(cwd,"update.sql"),source+"-- "+fakeApiKey+"\n");
    expect(await request(prompt,"secret")).toBeUndefined();
    await writeFile(join(cwd,"update.sql"),source.replace("    id", "    -- "+"oversized ".repeat(300)+"\n    id"));
    expect(await request(prompt,"large")).toBeUndefined();
    await writeFile(join(cwd,"update.sql"),source);
    await setV3(root,false);
    expect(await request(prompt,"off")).toBeUndefined();
    await setV3(root,true);
    git("rm","--cached","update.sql");
    expect(await request(prompt,"untracked")).toBeUndefined();
    git("add","update.sql");
    await disable(root,cwd);
    expect(await request(prompt,"excluded")).toBeUndefined();
  });
});
