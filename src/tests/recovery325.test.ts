import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, Project, turnKey, usageAudit } from "../optimize/project.js";
import { resumedRequest } from "../optimize/resume.js";
import { developmentHint, handoff } from "../optimize/handoff.js";
import { menuReport } from "../menu/report.js";
import { UsageSync } from "../menu/usageSync.js";

const s = randomUUID(), prev = randomUUID(), next = randomUUID();
const key = (turn:string) => turnKey({session_id:s,turn_id:turn})!;
let cwd:string,root:string,home:string,file:string,project:Project;
const stamp = () => new Date().toISOString();
const row = (type:string,payload:object) => ({timestamp:stamp(),type,payload});
const start = (turn:string, trigger:string) => row("event_msg",{type:"task_started",turn_id:turn,root_turn_id:turn,
  turn_attribution:{turn_id:turn,root_turn_id:turn,turn_trigger:trigger,parent_turn_id:null,initiating_agent_path:null}});
const context = (turn:string,more={}) => row("turn_context",{turn_id:turn,root_turn_id:turn,cwd,
  model:turn===prev?"a":"b",disabled_plugin_ids:[],...more});
const msg = (turn:string,text:string) => row("response_item",{type:"message",role:"user",content:[{type:"input_text",text}],
  internal_chat_message_metadata_passthrough:{turn_id:turn}});
function history(prompt="Implement the change",trigger="resume_interrupted_task") {
  return [row("session_meta",{id:s,session_id:s,source:"vscode",thread_source:"user",cwd}),
    start(prev,"composer"),context(prev),msg(prev,prompt),
    row("event_msg",{type:"turn_aborted",turn_id:prev,root_turn_id:prev,reason:"interrupted"}),
    start(next,trigger),row("compacted",{resume_metadata:{last_started_turn_id:next,
      turn_attribution:{turn_id:next,turn_trigger:trigger}}}),context(next)];
}
async function save(rows: ReturnType<typeof row>[], torn=false) {
  await writeFile(file,rows.map(x=>JSON.stringify(x)).join("\n")+(torn?"":"\n"),{mode:0o600});
}
const submit = (prompt="Implement the change",turn=prev) =>
  submitted(root,{session_id:s,turn_id:turn,cwd,prompt,hook_event_name:"UserPromptSubmit"});
const body="export const item = 123;\n".repeat(70);
const post = (turn=next,command="cat data.js",stdout=body) => lifecycle(root,"result",{session_id:s,turn_id:turn,
  cwd,hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command},tool_response:{stdout,exit_code:0}});
beforeEach(async()=>{
  root=await realpath(await mkdtemp(join(tmpdir(),"nix-resume-")));
  home=join(root,"codex");cwd=join(root,"project-a");
  const day=stamp().slice(0,10),dir=join(home,"sessions",...day.split("-"));
  await mkdir(dir,{recursive:true,mode:0o700}); await mkdir(cwd);
  file=join(dir,"rollout-"+day+"T12-00-00-"+s+".jsonl");
  await writeFile(join(cwd,"data.js"),body);
  vi.stubEnv("CODEX_HOME",home);vi.stubEnv("NIX_IR_V3","1");
  for (const setter of [setAll,setOptimization,setCompression]) await setter(root,true);
  project=new Project(root,(await active(root,cwd))!);
});
afterEach(async()=>{vi.unstubAllEnvs();await rm(root,{force:true,recursive:true});});

describe("authorized recovery",()=>{
  it("recovers a switched model after compaction with a fresh baseline and separate counters",async()=>{
    const begin=stamp();
    await submit();await post(prev);
    const records=history();
    records[1].timestamp=begin; // host starts a turn before the first callback
    await save(records);
    expect(await resumedRequest(s,next)).toMatchObject({previous:prev,cwd});
    expect(await post()).toBeUndefined();
    expect((await post())?.reason).toContain("NIX-IR file duplicate");
    expect(await project.evidence(key(next))).toMatchObject({resumedAt:expect.any(Number),automaticFolds:1});
    expect(await project.evidence(key(prev))).toMatchObject({automaticFolds:0});
    const info=await menuReport(root,home);
    expect(info.rows[0].health?.state).toBe("recovered");
    expect(info.rows[0].submissions).toHaveLength(1);
  });
  it("rejects delayed results after a resumed turn ends or its context changes",async()=>{
    await submit();await save(history());await post();
    await save([...history(),row("event_msg",{type:"task_complete",turn_id:next})]);
    expect(await post()).toBeUndefined();
    await save([...history().slice(0,-1),context(next,{permission_profile:{type:"other"}})]);
    expect(await post()).toBeUndefined();
    expect((await project.stats()).auto.folds).toBe(0);
  });
  it("keeps parallel callbacks and a resumed verification in its original store",async()=>{
    const prompt="[NIX-IR verify] Fix a test";await submit(prompt);await save(history(prompt));
    await Promise.all([post(),post(),post()]);
    const a=await usageAudit(root,(await active(root,cwd))!,true);
    expect(a.receipts.filter(x=>x.key===key(next))).toHaveLength(1);
    expect(a.stats.auto.commands).toBe(3);
    expect((await project.stats()).auto.commands).toBe(0);
  });
  it("will not issue a permit from an unobserved or denied origin",async()=>{
    await save(history());await post();expect(await project.allowed(key(next))).toBe(false);
    await submit("원문 그대로 보여줘");await post();expect(await project.allowed(key(next))).toBe(false);
  });
  it("will not borrow a settled receipt",async()=>{
    await submit();await save(history());
    await project.rememberModel(key(prev),{input:5,uncached:3,cached:2,output:1,total:6,at:Date.now()});
    await post();expect(await project.allowed(key(next))).toBe(false);
  });
  it("honors later denials, exclusions and verification isolation",async()=>{
    await submit();await save(history());await post();await submit("원문 그대로 보여줘",next);
    expect(await post()).toBeUndefined();expect(await project.allowed(key(next))).toBe(false);
    await disable(root,cwd);expect(await post()).toBeUndefined();
  });
  it("rejects another turn, project, user input, policy, expired or truncated history",async()=>{
    await submit();
    for(const rows of [
      history("Show the raw output verbatim","composer"),history("원문 그대로 보여줘"),
      [...history(),msg(next,"new message")], [...history(),row("event_msg",{type:"task_complete",turn_id:next})],
      [...history().slice(0,-1),context(next,{cwd:root})],
      [...history().slice(0,-1),context(next,{disabled_plugin_ids:["nix-ir-local@personal"]})],
      [...history().slice(0,-1),context(next,{approval_policy:"new-policy"})],
      history().filter((_,i)=>i!==4),history().filter((_,i)=>i!==3),
      [...history(),row("compacted",{})], [...history(),start(randomUUID(),"composer")],
      history().map((r,i)=>i===1?{...r,timestamp:new Date(Date.now()-16_000_000).toISOString()}:r),
    ]) {await save(rows);expect(await resumedRequest(s,next)).toBeUndefined();}
    await save(history(),true);expect(await post()).toBeUndefined();
    expect(await project.allowed(key(next))).toBe(false);
  });
  it("alerts on missing input or result receipts, never claims zero or saves commands",async()=>{
    await submit();
    const n={input_tokens:5,cached_input_tokens:2,output_tokens:1,total_tokens:6};
    const close=(turn:string)=>[
      row("response_item",{type:"custom_tool_call",name:"exec",input:"await tools.exec_command({cmd:'ls'})"}),
      row("token_usage_record",{session_id:s,thread_id:s,turn_id:turn,response_id:"a",usage:n,turn_token_usage:n,thread_token_usage:n}),
      row("event_msg",{type:"task_complete",turn_id:turn})];
    await save([...history(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    const a=await menuReport(root,home);
    expect(a.rows[0].health?.state).toBe("missingSubmission");
    expect(a.matched).toBeUndefined();
    await submit("Implement the change",next);
    await save([...history(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    const b=await menuReport(root,home);
    expect(b.rows[0].health?.state).toBe("missingResult");
    expect(b.matched).toBeUndefined();
    expect(JSON.stringify(b)).not.toContain("exec_command");
    expect((await readFile(file,"utf8")).length).toBeGreaterThan(400);
  });
  it("uses the actual status result every time and passes a changed one", async()=>{
    const status="worker ready on local port 3100\n".repeat(14);
    await submit();
    const check=(out:string)=>post(prev,"make server-status",out);
    expect(await check(status)).toBeUndefined();
    expect((await check(status))?.reason).toContain("identical output");
    expect(await check(status+"new warning\n")).toBeUndefined();
    expect(await post(prev,"make server-status && make install",status)).toBeUndefined();
  });
  it("batches progress work and removes already assigned paths from review",()=>{
    expect(developmentHint("현재까지 진행사항 정리하고 개선방향 정해서 진행해봐")).toContain("disjoint");
    expect(developmentHint("진행사항 요약만")).toBeUndefined();
    const q={scope:"working",checks:["tests"],files:["a.ts","b.ts"],assigned:["a.ts"]};
    expect(handoff(q).message).not.toContain("a.ts");
    expect(handoff({...q,assigned:q.files})).toMatchObject({skip:true,message:""});
  });
});
