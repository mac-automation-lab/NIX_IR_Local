import { randomUUID } from "node:crypto";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization, setV3 } from "../auto/bindings.js";
import { menuReport } from "../menu/report.js";
import { UsageSync, watchUsage } from "../menu/usageSync.js";
import { syncModel } from "../optimize/hooks.js";
import { active, dashboard, Project, projectId, turnKey } from "../optimize/project.js";

let root: string, home: string, dir: string, day: string, service: UsageSync;
const row = (type: string, payload: object) =>
  JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
const sessionFile = (id: string) => join(dir, "rollout-" + day + "T01-02-03-" + id + ".jsonl");
const tokens = (n: number) => ({ input_tokens: 80*n, cached_input_tokens: 50*n, output_tokens: 20*n, total_tokens: 100*n });
async function setup(name = "project-a", id = randomUUID(), turn = randomUUID(), saved = 25) {
  const path = sessionFile(id), cwd = join(root, name);
  await mkdir(cwd, { recursive: true });
  const binding = (await active(root, cwd))!;
  const project = new Project(root, binding);
  const key = turnKey({session_id:id,turn_id:turn})!;
  await project.permit(key);
  if (saved) await project.record(100, 100-saved, 4, key);
  const meta = row("session_meta", { id, session_id: id, thread_source: "user", cwd });
  const event = (type: string) => row("event_msg", {type, turn_id:turn});
  const begin = event("task_started") + row("turn_context", {turn_id:turn,cwd});
  const usage = row("token_usage_record", {session_id:id,thread_id:id,turn_id:turn,response_id:"r"+turn,
    turn_token_usage:tokens(1),thread_token_usage:tokens(10),usage:tokens(1)});
  const end = event("task_complete");
  const write = (text: string) => writeFile(path, text, {mode:0o600});
  return {id,turn,path,cwd,profile:projectId(binding),meta,begin,usage,end,event,write};
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(),"nix-sync-")));
  home = join(root, "codex");
  day = new Date().toISOString().slice(0,10);
  dir = join(home, "sessions", ...day.split("-"));
  await mkdir(dir, { recursive:true, mode:0o700 });
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root,true);
  vi.stubEnv("CODEX_HOME",home);
  vi.stubEnv("NIX_IR_V3","1");
  service = new UsageSync(root,home+"/");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root,{recursive:true,force:true});
});

describe("Composer completion sync", () => {
  it("matches two projects with no new submission, includes a measured zero and ignores partial writes", async () => {
    const a = await setup(), b = await setup("project-b",randomUUID(),randomUUID(),0);
    await a.write(a.meta+a.begin+a.usage+a.usage+a.end.trimEnd());
    await b.write(b.meta+b.begin+b.usage);
    expect(await service.reconcile()).toBe(false);
    expect((await dashboard(root)).matched).toBeUndefined();
    await appendFile(a.path,"\n");
    await appendFile(b.path,b.end);
    expect(await service.reconcile()).toBe(true);
    const d = await menuReport(root,home);
    expect(d.matched).toEqual({turns:2,total:200,saved:25});
    for (const [id,saved] of [[a.profile,25],[b.profile,0]])
      expect(d.rows.find(r=>r.id===id)?.metrics.matched).toEqual({turns:1,total:100,saved});
    expect(await new UsageSync(root,home).reconcile()).toBe(false);
    const paths = await readdir(join(root,".v2"));
    for (const file of paths) {
      const bytes = await readFile(join(root,".v2",file),"utf8");
      for (const secret of [a.cwd,a.id,b.id,b.turn,a.turn]) expect(bytes).not.toContain(secret);
    }
  });

  it("catches up multiple turns on launch even with a later turn in progress",async () => {
    const a=await setup(), b=await setup("project-a",a.id), c=await setup("project-a",a.id);
    await a.write(a.meta+a.begin+a.usage+a.end+b.begin+b.usage+b.end+c.begin+c.usage);
    await Promise.all([service.reconcile(),syncModel(root,a.cwd,a.id),new UsageSync(root,home).reconcile()]);
    expect((await dashboard(root)).matched).toEqual({turns:2,total:200,saved:50});
    await appendFile(a.path,c.end);
    await service.reconcile();
    expect((await dashboard(root)).matched).toEqual({turns:3,total:300,saved:75});
  });

  it("recovers an existing session after a same-turn context refresh and includes direct children once",async () => {
    const a=await setup(), child=randomUUID(), turn=randomUUID();
    const old="2024-04-01";
    const archived=join(home,"sessions",...old.split("-"));
    await mkdir(archived,{recursive:true,mode:0o700});
    await writeFile(sessionFile(child),
      row("session_meta",{id:child,session_id:a.id,parent_thread_id:a.id,agent_path:"/root/test",thread_source:"subagent"})+
      row("event_msg",{type:"task_started",turn_id:turn,root_turn_id:a.turn})+
      row("token_usage_record",{session_id:a.id,thread_id:child,turn_id:turn,root_turn_id:a.turn,response_id:"child",
        turn_token_usage:tokens(2),thread_token_usage:tokens(2),usage:tokens(2)})+
      row("event_msg",{type:"task_complete",turn_id:turn,root_turn_id:a.turn}),{mode:0o600});
    await writeFile(join(archived,"rollout-"+old+"T11-22-33-"+a.id+".jsonl"),
      a.meta+a.begin+a.usage+row("turn_context",{turn_id:a.turn,cwd:a.cwd})+a.event("task_complete"),{mode:0o600});
    expect(await service.reconcile()).toBe(true);
    expect(await dashboard(root)).toMatchObject({lastModel:{children:{total:200}},matched:{turns:1,total:300,saved:25}});
  });

  it.each(["disabled","v3","wrong folder","symlink","writable","duplicate","aborted","foreign","fake","no context","bad meta","not final","torn end","torn start","environment"] as const)
    ("leaves %s sessions uncounted", async kind => {
      const a=await setup();
      let bytes=a.meta+a.begin+a.usage+a.end;
      if (kind==="wrong folder") bytes=bytes.replaceAll(a.cwd,root);
      if (kind==="aborted") bytes=a.meta+a.begin+a.usage+a.event("turn_aborted")+a.end;
      if (kind==="foreign") bytes=bytes.replace(a.usage,a.usage.replaceAll(a.id,randomUUID()));
      if (kind==="fake") bytes=a.meta+a.begin+a.usage+row("response_item",{text:a.end});
      if (kind==="no context") bytes=a.meta+a.event("task_started")+a.usage+a.end;
      if (kind==="bad meta") bytes=bytes.replace(a.meta,row("session_meta",{id:a.id,session_id:randomUUID()}));
      if (kind==="torn end") bytes=bytes.slice(0,-3)+"\n";
      if (kind==="torn start") {
        // Reuse the original timestamp. Regenerating the event a millisecond
        // later can make replace() silently leave a fully valid start record.
        const start = a.begin.slice(0, a.begin.indexOf("\n") + 1);
        bytes = bytes.replace(start, start.slice(0,-3)+"\n");
      }
      if (kind==="environment") vi.stubEnv("NIX_IR_V3","0");
      if (kind==="not final") bytes=bytes.slice(0,-4);
      await a.write(bytes);
      if (kind==="disabled") await disable(root,a.cwd);
      if (kind==="v3") await setV3(root,false);
      if (kind==="writable") await chmod(a.path,0o666);
      if (kind==="duplicate") await copyFile(a.path,a.path.replace("T01-","T02-"));
      if (kind==="symlink") {
        await rm(a.path);
        await writeFile(join(root,"other"),bytes);
        await symlink(join(root,"other"),a.path);
      }
      expect(await service.reconcile()).toBe(false);
      expect((await dashboard(root)).matched).toBeUndefined();
    });

  it("retries a temporarily unavailable workspace without another event in the session", async () => {
    const a=await setup();
    await a.write(a.meta+a.begin+a.usage+a.end);
    await rename(a.cwd,a.cwd+"-offline");
    expect(await service.reconcile()).toBe(false);
    await rename(a.cwd+"-offline",a.cwd);
    expect(await service.reconcile()).toBe(true);
  });

  it("credits a verified legacy zero and does not guess missing savings", async () => {
    const a=await setup("project-a",randomUUID(),randomUUID(),0), b=await setup();
    await a.write(a.meta+a.begin+a.usage+a.end);
    await b.write(b.meta+b.begin+b.usage+b.end);
    const profiles=join(root,".v2");
    const path=join(profiles,(await readdir(profiles)).find(n=>n.endsWith(".json"))!);
    const state=JSON.parse(await readFile(path,"utf8"));
    for (const permit of state.permits) {
      delete permit.autoSaved;
      permit.postAt=permit.submittedAt;
    }
    await writeFile(path,JSON.stringify(state));
    expect(await service.reconcile()).toBe(true);
    expect((await dashboard(root)).matched).toEqual({turns:1,total:100,saved:0});
  });

  it("settles through a file notification without polling the menu or calling another hook", async () => {
    const a=await setup();
    await a.write(a.meta+a.begin+a.usage);
    const changed=vi.fn();
    const stop=watchUsage(root,home,changed);
    try {
      await new Promise(resolve=>setTimeout(resolve,150));
      await appendFile(a.path,a.end);
      await vi.waitFor(()=>expect(changed).toHaveBeenCalledTimes(1),{timeout:6000});
      expect((await dashboard(root)).matched).toEqual({turns:1,total:100,saved:25});
    } finally { stop(); }
  },10000);
});
