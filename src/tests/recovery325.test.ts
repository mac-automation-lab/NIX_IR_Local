import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, initializeLive, noteHookHealth, Project, turnKey, usageAudit } from "../optimize/project.js";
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
function close(turn: string) {
  const n={input_tokens:5,cached_input_tokens:2,output_tokens:1,total_tokens:6};
  return [
    row("response_item",{type:"custom_tool_call",name:"exec",input:"await tools.exec_command({cmd:'ls'})"}),
    row("token_usage_record",{session_id:s,thread_id:s,turn_id:turn,response_id:"a",usage:n,turn_token_usage:n,thread_token_usage:n}),
    row("event_msg",{type:"task_complete",turn_id:turn})];
}
const typed = () => [history()[0], start(next,"composer"), context(next), msg(next,"Implement the change")];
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
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();await rm(root,{force:true,recursive:true});});

function ordinary(prompt = "Fix the search field") {
  return [history()[0], row("event_msg",{...start(next,"composer").payload,collaboration_mode_kind:"default"}),
    context(next),msg(next,prompt)];
}
describe("missing submit recovery",()=>{
  it("recovers only on a result without fabricating an input receipt", async()=>{
    await initializeLive(root);
    await save(ordinary("입력 훅 기록이 누락되는 원인을 찾아서 수정해줘"));
    expect(await post()).toBeUndefined();
    expect((await post())?.reason).toContain("NIX-IR file duplicate");
    const report = await usageAudit(root,(await active(root,cwd))!);
    expect(report.submit).toBeUndefined();
    expect(report.post?.key).toBe(key(next));
    expect(report.receipts[0].submittedAt).toBeUndefined();
    expect(report.receipts[0].recoveredAt).toBeGreaterThan(0);
    expect((await menuReport(root,home)).rows[0].health?.state).toBe("recovered");
    await save([...ordinary(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    expect((await project.stats()).auto.folds).toBe(1);
    expect(await post()).toBeUndefined();
  });
  it("rechecks the native task before each result and respects later denials", async()=>{
    const initial=ordinary();
    await save(initial);await post();
    await save([...initial,msg(next,"누락 없이 전부 보여줘")]);expect(await post()).toBeUndefined();
    await save([...initial,row("event_msg",{type:"turn_aborted",turn_id:next})]);expect(await post()).toBeUndefined();
    await save(initial);await submit("압축 없이 보여줘",next);
    expect(await post()).toBeUndefined();
    expect(await project.allowed(key(next))).toBe(false);
  });
  it("isolates parallel verification callbacks", async()=>{
    await save(ordinary("[NIX-IR verify] Inspect data.js"));
    await Promise.all([post(),post(),post()]);
    const a=await usageAudit(root,(await active(root,cwd))!,true);
    expect(a.receipts).toHaveLength(1);
    expect(a.stats.auto.commands).toBe(3);
    expect((await project.stats()).auto.commands).toBe(0);
  });
  it("never authorizes plan, forwarded, foreign, sensitive, raw, torn or ambiguous tasks",async()=>{
    const [m,a,c,q]=ordinary();
    for (const rows of [
      ordinary("입력 훅 기록이 누락되는 원인 및 로그 누락 없이 알려줘"),ordinary("전체 출력"),ordinary("password=private"),
      ordinary("<forwarded>"),[m,start(next,"app_tool_send_message"),c,q],[m,a,c,msg(prev,"read")],
      [m,a,c,q,row("compacted",{})],[m,a,c,q,msg(next,"another")],[m,a,c],
      [m,a,context(next,{cwd:root}),q],[m,a,context(next,{collaboration_mode:{mode:"plan"}}),q],
      [m,a,context(next,{disabled_plugin_ids:["nix-ir-local@personal"]}),q],
      [m,a,c,row("response_item",{...q.payload,content:[{type:"input_image"}]})],
      [m,a,c,q,...close(next)],
    ]) {
      await save(rows);await post();expect(await project.allowed(key(next))).toBe(false);
    }
    await save(ordinary(),true);await post();expect(await project.allowed(key(next))).toBe(false);
    await save(ordinary());await disable(root,cwd);await post();expect(await project.allowed(key(next))).toBe(false);
  });
});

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
    await save([...records,...close(next)]);
    await new UsageSync(root,home).reconcile();
    expect((await menuReport(root,home)).rows[0].health?.state).toBe("recovered");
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
  it("distinguishes an unconfirmed resume from a skipped input hook",async()=>{
    await submit();
    await save([...history(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    const report=await menuReport(root,home);
    expect(report.rows[0].health).toEqual({at:expect.any(Number),state:"missingRecovery"});
    expect(report.matched).toBeUndefined();
    expect(await project.allowed(key(next))).toBe(false);
  });
  it("shows recovery from a direct result without inventing an input timestamp",async()=>{
    const rows=typed();
    expect(await project.recover(key(next),Date.parse(rows[1].timestamp),false)).toBe(true);
    await project.observeResult(key(next));
    const live=await menuReport(root,home);
    expect(live.rows[0].health?.state).toBe("recovered");
    expect(live.rows[0].submissions).toBeUndefined();
    await save([...rows,...close(next)]);
    await new UsageSync(root,home).reconcile();
    const report=await menuReport(root,home);
    expect(report.rows[0].health).toEqual({at:expect.any(Number),state:"recovered"});
    expect(report.rows[0].submissions).toBeUndefined();
  });
  it("alerts on missing input or result receipts in another session without claiming zero",async()=>{
    await project.permit(turnKey({session_id:randomUUID(),turn_id:randomUUID()})!);
    await save([...typed(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    const a=await menuReport(root,home);
    expect(a.rows[0].health?.state).toBe("missingSubmission");
    expect(a.matched).toBeUndefined();
    await submit("Implement the change",next);
    await save([...typed(),...close(next)]);
    await new UsageSync(root,home).reconcile();
    const b=await menuReport(root,home);
    expect(b.rows[0].health?.state).toBe("missingResult");
    expect(b.matched).toBeUndefined();
    expect(JSON.stringify(b)).not.toContain("exec_command");
    expect(JSON.stringify(b)).not.toContain(key(next));
    expect((await readFile(file,"utf8")).length).toBeGreaterThan(400);
  });
  it("avoids plan warnings even if a refreshed context reveals the mode",async()=>{
    await submit();
    const rows=typed();
    await save([...rows,context(next,{collaboration_mode:{mode:"plan"}}),...close(next)]);
    await new UsageSync(root,home).reconcile();
    expect((await menuReport(root,home)).rows[0].health).toBeUndefined();
    Object.assign(rows[1].payload,{collaboration_mode_kind:"plan"});
    await save([...rows,...close(next)]);
    await new UsageSync(root,home).reconcile();
    expect((await menuReport(root,home)).rows[0].health).toBeUndefined();
  });
  it("corrects a warning only for stronger evidence from the exact turn at the same time",async()=>{
    const binding=(await active(root,cwd))!;
    const at=Date.now();
    vi.spyOn(Date,"now").mockReturnValue(at);
    const note=(turn:string)=>noteHookHealth(root,binding,key(turn),at);
    const status=async()=>(await menuReport(root,home)).rows[0].health;
    await project.permit(key(prev));
    await project.observeResult(key(prev));
    expect(await note(next)).toBe(true);
    expect(await note(prev)).toBe(false);
    expect(await status()).toEqual({at,state:"missingSubmission"});
    await project.permit(key(next));
    expect(await status()).toEqual({at,state:"missingResult"});
    expect(await note(next)).toBe(true);
    expect(await note(next)).toBe(false);
    await project.observeResult(key(next));
    expect(await status()).toEqual({at,state:"active"});
    expect(await note(next)).toBe(true);
    expect(await note(next)).toBe(false);
  });
  it("expires warnings and live result indicators together after four hours",async()=>{
    const binding=(await active(root,cwd))!;
    await submit();await post(prev);
    const at=Date.now();
    expect(await noteHookHealth(root,binding,key(next),at)).toBe(true);
    expect((await menuReport(root,home)).rows[0].health?.state).toBe("missingSubmission");
    vi.spyOn(Date,"now").mockReturnValue(at+14_400_001);
    expect((await menuReport(root,home)).rows[0].health).toBeUndefined();
    expect(await noteHookHealth(root,binding,key(next),at)).toBe(false);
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
