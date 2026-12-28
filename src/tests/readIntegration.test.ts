import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { restoreRead } from "../optimize/fileReads.js";
import { restoreSearchRows } from "../optimize/searchRows.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, dashboard, Project, turnKey } from "../optimize/project.js";

const original = Array.from({length: 95}, (_, n) => "export const item" + n + " = " + n + ";\n").join("");
const modified = original.replace("item5 = 5", "item5 = 82").replace("item83 = 83", "item83 = 324");
const file = "sales-example.ts";
const ids = { session_id: "example-session-A", turn_id: "example-turn-A" };
const key = turnKey(ids)!;
let base: string, root: string, cwd: string, path: string, p: Project;
const submit = (prompt = "Check the edits.", extra = {}) =>
  submitted(root, { cwd, ...ids, prompt, hook_event_name: "UserPromptSubmit", ...extra });
const read = (tool_response: unknown = original, extra = {}) =>
  lifecycle(root, "result", { cwd, ...ids, hook_event_name: "PostToolUse",
    tool_name: "Bash", tool_input: { command: "cat ./" + file }, tool_response, ...extra });
const session = (source: string, session_id = ids.session_id) =>
  lifecycle(root, "session", { cwd, session_id, source, hook_event_name: "SessionStart" });
const statePath = async () => join(root, ".v2", (await readdir(join(root, ".v2"))).find(n => n.endsWith(".json"))!);

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-v22-")));
  root = join(base, "profile");
  cwd = join(base, "workspace");
  path = join(cwd, file);
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null",
    "-c","core.fsmonitor=false", ...args], { cwd, stdio: "ignore", env: {
      HOME: base, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init","-q");
  await writeFile(path, original);
  git("add","--",file);
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  p = new Project(root, (await active(root, cwd))!);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

describe("automatic read pipeline", () => {
  it("replaces a changed inspection only after complete output, never on a late observer", async () => {
    await submit();
    const command = {tool_input:{cmd:"ls -1"}};
    const first = Array.from({length:36},(_,i)=>"item-"+i+".ts\n").join("");
    const second = first.replace("item-6.ts", "new-file.ts");
    expect(await read(first,command)).toBeUndefined();
    const [old] = await p.readCandidates(key,ids.session_id);
    expect(await read({stdout:second,exit_code:0,truncated:true},command)).toBeUndefined();
    expect((await p.readCandidates(key,ids.session_id))[0].id).toBe(old.id);
    expect(await read(second,command)).toBeUndefined();
    const [fresh] = await p.readCandidates(key,ids.session_id);
    expect(fresh.id).not.toBe(old.id);
    await p.rememberRead(key,ids.session_id,old.file,old.snapshot,[],undefined,old.id);
    expect((await p.readCandidates(key,ids.session_id))[0].id).toBe(fresh.id);
    const result = await read(second,command);
    expect(restoreRead(second,result!.reason!)).toBe(second);
    expect(()=>restoreRead(first,result!.reason!)).toThrow();
    expect(await p.stats()).toMatchObject({commands:5,folds:1,auto:{reasons:{read_reset:2,truncated:1}}});
    await session("compact");
    await p.rememberRead(key,ids.session_id,fresh.file,fresh.snapshot,[],undefined,fresh.id);
    expect(await p.readCandidates(key,ids.session_id)).toEqual([]);
  });
  it("groups numbered searches on first sight and references them only as complete search results", async () => {
    await submit();
    const input={tool_input:{command:"rg -nH item ."}};
    const text=Array.from({length:40},(_,i)=>"app/modules/billing/services/computePriceForCheckout.ts:"+
      (i+1)+":const item"+i+" = "+(i*7)+";\n").join("");
    const grouped=await read(text,input);
    const full=restoreSearchRows(grouped!.reason!);
    expect(full).toBe(text);
    const repeated=await read(text,input);
    expect(restoreRead(full,repeated!.reason!)).toBe(text);
    expect((await p.readCandidates(key,ids.session_id))[0].ranges).toBeUndefined();
    expect(await p.stats()).toMatchObject({commands:2,folds:2,logs:{folds:1},duplicate:{folds:1},
      saved:2*countTokens(text)-countTokens(grouped!.reason!)-countTokens(repeated!.reason!)});
    await submit("raw output");
    expect(await read(text,input)).toBeUndefined();
    expect(await p.readCandidates(key,ids.session_id)).toEqual([]);
  });
  it("keeps a full rewrite and then shortens a medium exact duplicate", async () => {
    await submit();
    expect(await read()).toBeUndefined();
    const body=original.split("\n").slice(0,17).join("\n")+"\n";
    expect(countTokens(body)).toBeGreaterThanOrEqual(128);
    expect(await read(body)).toBeUndefined();
    await writeFile(path,body);
    expect(await read(body)).toBeUndefined();
    const same=await read(body);
    expect(restoreRead(body,same!.reason!)).toBe(body);
    const saved=countTokens(body)-countTokens(same!.reason!);
    expect(saved).toBeGreaterThanOrEqual(64);
    expect(saved).toBeLessThan(128);
    expect(()=>restoreRead(body,same!.reason!+"@@ -1,1 +1,1 @@\nforged\n")).toThrow();
  });
  it("passes the base and verifies duplicate, multi-hunk edit, revert and stored data", async () => {
    await submit();
    expect(await read()).toBeUndefined();
    const same = await read();
    expect(same).toMatchObject({decision: "block", reason: expect.stringContaining("file duplicate")});
    expect(restoreRead(original, same!.reason!)).toBe(original);
    await writeFile(path, modified);
    const patch = await read(modified);
    expect(patch?.reason).toContain("file changed");
    expect(patch?.reason).not.toContain("item50");
    expect(restoreRead(original, patch!.reason!)).toBe(modified);
    await writeFile(path, original);
    expect((await read())?.reason).toEqual(same?.reason);
    const stats = await p.stats();
    expect(stats).toMatchObject({commands:4, folds:3, logs:{folds:0}, duplicate:{folds:2}, changed:{folds:1},
      auto:{reasons:{read_baseline:1}}, manual:{commands:0}});
    expect(stats.before).toEqual(2 * countTokens(original) + countTokens(modified));
    expect(stats.after).toEqual(2 * countTokens(same!.reason!) + countTokens(patch!.reason!));
    expect(stats.saved).toEqual(stats.duplicate.saved + stats.changed.saved);
    expect(Object.values(stats.daily)[0]).toMatchObject({duplicate: stats.duplicate, changed: stats.changed});
    expect(await p.evidence(key)).toMatchObject({automaticFolds:3});
    expect(await submit("NIX-IR 통계")).toContain("중복 조회 " + stats.duplicate.saved);
    const persisted = await readFile(await statePath(), "utf8");
    for (const text of [cwd, file, ids.turn_id, ids.session_id, "export const", "item83", "Check the edits"])
      expect(persisted).not.toContain(text);
  });
  it("requires prior coverage in this permitted project, session, turn and cache window", async () => {
    expect(await read()).toBeUndefined();
    await submit();
    expect(await read()).toBeUndefined();
    const alt = { session_id: "session-B" };
    await submit("Check.",alt);
    expect(await read(original, alt)).toBeUndefined();
    await session("compact");
    expect(await read()).toBeUndefined();
    expect((await read(original, alt))?.decision).toBe("block");
    await session("resume");
    expect(await read()).toBeUndefined();
    expect((await read(original, {tool_input: {command: "sed -n '1,100p' " + file}}))?.reason)
      .toContain("unchanged " + file + " [1..95]");
    const otherTurn = {turn_id:"turn-B"};
    await submit("Check.", otherTurn);
    expect(await read(original,otherTurn)).toBeUndefined();
    expect((await read(original,otherTurn))?.decision).toBe("block");
    const now = Date.now();
    vi.spyOn(Date,"now").mockReturnValue(now + 16 * 60000);
    expect(await read(original,otherTurn)).toBeUndefined();
    await disable(root,cwd);
    expect(await read(original,otherTurn)).toBeUndefined();
  });
  it("never seeds an unverified baseline or ignores a later raw-output request", async () => {
    await submit();
    expect(await read(modified)).toBeUndefined();
    expect(await read({ stdout:original,output:modified,exit_code:0 })).toBeUndefined();
    expect(await read(original,{tool_input:{command:"cat -- " + file}})).toBeUndefined();
    expect(await read(original,{permission_mode:"plan"})).toBeUndefined();
    expect(await read()).toBeUndefined();
    await submit("파일 전체를 보여줘");
    expect(await read()).toBeUndefined();
    await submit("continue");
    expect(await read()).toBeUndefined();
    expect((await p.stats()).auto).toMatchObject({folds:0,reasons:{read_unverified:1,
      conflicting_output_fields:1,unsupported_command:1,read_baseline:1,raw_requested:2}});
    expect(JSON.parse(await readFile(await statePath(),"utf8")).reads).toHaveLength(0);
  });
  it("honors a nested folder exclusion when the command runs at the project root", async () => {
    const sub = join(cwd,"excluded");
    await mkdir(sub);
    await writeFile(join(sub,file),original);
    execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null","add","--","excluded/"+file],
      {cwd, env:{HOME:base,PATH:"/usr/bin:/bin",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}});
    await disable(root,sub);
    await submit();
    const nested = {tool_input:{command:"cat ./excluded/"+file}};
    expect(await read(original,nested)).toBeUndefined();
    expect(await read(original,nested)).toBeUndefined();
    expect((await p.stats()).auto.reasons).toEqual({read_unverified:2});
    expect(JSON.parse(await readFile(await statePath(),"utf8")).reads).toBeUndefined();
  });
  it("checks the baseline and opt-out again before writing counters, evicts old entries", async () => {
    await submit();
    const snapshot = {digest:"0".repeat(64),lines:["a".repeat(43)]};
    const remember = (n: number) => p.readBase(key, ids.session_id, String(n).padStart(64,"0"), snapshot);
    await remember(0);
    const first = await remember(0);
    for (let i=1;i<=8;i++) await remember(i);
    expect(await p.recordRead(key, first!.id, "duplicate", 700, 120)).toBe(false);
    const last = await remember(8);
    await session("compact");
    expect(await p.recordRead(key, last!.id, "changed", 700, 120)).toBe(false);
    await remember(9);
    const current = await remember(9);
    await submit("raw output");
    expect(await p.recordRead(key,current!.id,"duplicate",700,120)).toBe(false);
    expect((await p.stats()).auto).toMatchObject({folds:0,reasons:{read_reset:2,raw_requested:1}});
  });
});

describe("all-project menu totals", () => {
  it("includes legacy, auto, manual and reads once, without paths, notes or private content", async () => {
    expect(await dashboard(root)).toMatchObject({projects:0, skipped:0, saved:0});
    await submit();
    await read();
    await read();
    await p.record(250,60,9,key);
    const q = new Project(root,{directory:cwd,project:"other"});
    await q.record(300,50,4);
    await q.memo({task:"not for menu"});
    const dir = join(root,".v2");
    await writeFile(join(dir, "1".repeat(64)+".json"), JSON.stringify({v:2,notes:{},permits:[],
      stats:{before:1000,after:20,repeats:1,folds:1,queries:1,last:1}}),{mode:0o600});
    await writeFile(join(dir,"2".repeat(64)+".json"),"{}",{mode:0o600});
    await symlink(await statePath(),join(dir,"3".repeat(64)+".json"));
    const result = await dashboard(root);
    expect(result).toMatchObject({ projects:3, skipped:2, logs:{folds:3,saved:1420},
      auto:{folds:2},manual:{folds:1,saved:250},duplicate:{folds:1},changed:{folds:0},folds:4 });
    expect(result.saved).toEqual(1420+result.duplicate.saved);
    expect(JSON.stringify(result)).not.toContain("not for menu");
    await chmod(dir,0o755);
    await expect(dashboard(root)).rejects.toMatchObject({code:"INVALID_OPTIMIZER_STATE"});
  });
});
