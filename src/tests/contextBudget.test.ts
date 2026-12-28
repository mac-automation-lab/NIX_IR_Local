import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, Project, turnKey, type ContextBudget } from "../optimize/project.js";
import { workingSet } from "../optimize/workingSet.js";
import { excerptBase } from "../optimize/excerptReads.js";

const session = "budget-session-example";
const key = (turn_id: string) => turnKey({ session_id: session, turn_id })!;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let temp: string, root: string, cwd: string, project: Project;
const target = () => join(cwd, "client", "fees.ts");

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "nix-budget-")));
  root = join(temp, "profile");
  cwd = join(temp, "workspace");
  await mkdir(join(cwd, "client"), { recursive: true });
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  project = new Project(root, (await active(root, cwd))!);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(temp, { recursive: true, force: true });
});

function supply(turn: string, lookup = 200, cost = 80, group: ContextBudget["group"] = "code", fingerprint = turn) {
  return project.supply(key(turn), 1, 0, cost, { session, fingerprint: hash(fingerprint), cost: 15 },
    { group, targets: [target()], lookup });
}
async function settle(turn: string) {
  await project.rememberModel(key(turn), { at: Date.now(), input: 90, cached: 50, uncached: 40, output: 10, total: 100 });
}

const snapshot = { digest: hash("snapshot"), lines: ["a".repeat(43)] };
async function sample(turn: string, readAgain: boolean) {
  await project.permit(key(turn));
  expect(await supply(turn, 300)).toBe("full");
  if (readAgain) await project.readBase(key(turn), session, hash("file"), snapshot, target());
  await settle(turn);
}

describe("project prefetch budget", () => {
  it("allows equality, withholds beyond either limit and never counts avoided inputs as savings", async () => {
    for (const turn of ["equal", "too-large", "max", "over"]) await project.permit(key(turn));
    expect(await supply("equal", 168)).toBe("full");
    expect(await supply("too-large", 167)).toBeUndefined();
    expect(await supply("max", 2000, 256)).toBe("full");
    expect(await supply("over", 2000, 257)).toBeUndefined();
    expect(await project.evidence(key("too-large"))).toMatchObject({ contextWithheld: true, eligible: true });
    expect(await project.evidence(key("too-large"))).not.toHaveProperty("suppliedFiles");
    expect(await project.stats()).toMatchObject({
      saved: 0, commands: 0, assistance: { requests: 2, files: 2, addedTokens: 336, withheld: 2 },
    });
  });

  it("does not evaluate missing, denied, delegated, settled or expired submission receipts", async () => {
    await project.permit(key("denied"), false);
    await project.permit(key("delegated"), true, "raw_requested", session, true);
    await project.permit(key("settled"));
    await settle("settled");
    for (const turn of ["missing", "denied", "delegated", "settled"]) expect(await supply(turn, 1)).toBeUndefined();
    await project.permit(key("expired"));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60 * 60 * 1000);
    expect(await supply("expired")).toBeUndefined();
    expect(await project.stats()).not.toHaveProperty("assistance");
  });

  it("makes just one decision under competing callbacks, including withheld submissions", async () => {
    await project.permit(key("yes"));
    const accepted = await Promise.all(Array.from({ length: 4 }, () => supply("yes")));
    expect(accepted.filter(Boolean)).toEqual(["full"]);
    await project.permit(key("no"));
    const denied = await Promise.all(Array.from({ length: 4 }, () => supply("no", 100)));
    expect(denied.every(value => value === undefined)).toBe(true);
    expect(await supply("no", 300)).toBeUndefined();
    expect(await project.stats()).toMatchObject({ assistance: { requests: 1, files: 1, addedTokens: 80, withheld: 1 } });
  });

  it("tightens only after three completed samples in the same group and resets on compaction", async () => {
    await sample("one", true);
    await sample("two", true);
    await project.permit(key("three"));
    expect(await supply("three")).toBe("full");
    await project.permit(key("pending"));
    expect(await supply("pending")).toBe("full");
    await settle("three");
    for (const turn of ["blocked", "style", "boundary", "cleared"]) await project.permit(key(turn));
    expect(await supply("blocked")).toBeUndefined();
    expect(await supply("style", 200, 80, "style")).toBe("full");
    expect(await supply("boundary", 252)).toBe("full");
    await project.clearReads(session);
    expect(await supply("cleared")).toBe("full");
    expect(await project.stats()).toMatchObject({ assistance: { withheld: 1, readAgain: 2 } });
  });

  it("limits new input for frequent rereads but still allows a cheap reference", async () => {
    await sample("one", true);
    await sample("two", true);
    await sample("three", false);
    for (const id of ["at-cap","past-cap","other-group","reuse"]) await project.permit(key(id));
    expect(await supply("at-cap", 2000, 128)).toBe("full");
    expect(await supply("past-cap", 2000, 129)).toBeUndefined();
    expect(await supply("other-group", 2000, 129, "line")).toBe("full");
    expect(await supply("reuse", 2000, 129, "code", "one")).toBe("reference");
    expect(await project.stats()).toMatchObject({ saved: 0, assistance: { withheld: 1, reused: 1 } });
  });

  it("uses only the latest eight samples and counts an even split as costly", async () => {
    for (let i = 0; i < 8; i++) await sample("trial-" + i, i < 4);
    await project.permit(key("tie"));
    expect(await supply("tie")).toBeUndefined();
    await sample("ninth", false);
    await project.permit(key("cheaper"));
    expect(await supply("cheaper")).toBe("full");
  });

  it("reuses confirmed context before testing the full cost but never a changed or cleared context", async () => {
    await sample("first", false);
    for (const turn of ["same", "changed", "cleared"]) await project.permit(key(turn));
    expect(await supply("same", 100, 80, "code", "first")).toBe("reference");
    expect(await supply("changed", 100)).toBeUndefined();
    await project.clearReads(session);
    expect(await supply("cleared", 100, 80, "code", "first")).toBeUndefined();
    expect(await project.stats()).toMatchObject({ saved: 0, assistance: {
      requests: 2, files: 1, reused: 1, omittedTokens: 65, addedTokens: 95, withheld: 2,
    } });
  });

  it("counts a supplied target once under concurrent reads and ignores other paths and late reads", async () => {
    await project.permit(key("observe"));
    expect(await supply("observe")).toBe("full");
    const observe = (name: string, path?: string) => project.readBase(key("observe"), session, hash(name), snapshot, path);
    await observe("inspection");
    await observe("unrelated", join(cwd, "fees.ts"));
    expect((await project.stats()).assistance?.readAgain).toBeUndefined();
    await Promise.all(["a", "b", "c"].map(id => observe(id, target())));
    await settle("observe");
    await observe("late", target());
    expect((await project.stats()).assistance?.readAgain).toBe(1);
  });
});

const css = [
  ...Array.from({ length: 72 }, (_, i) => ".tile[data-tone='" + i + "'] { margin: " + i + "px; }"),
  "@media (max-width: 520px) {", "  .tile { padding: 5px; }", "}", "",
].join("\n");
const source = [
  "export function calculateQuote(input: number) {", "  let total = input;",
  ...Array.from({ length: 35 }, (_, i) => "  total += input * " + i + ";"), "  return total;", "}", "",
].join("\n");

describe("budgeted nested checkout hooks", () => {
  beforeEach(async () => {
    const dir = join(cwd, "client");
    const git = (...args: string[]) => execFileSync("/usr/bin/git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args,
    ], { cwd: dir, stdio: "ignore", env: {
      HOME: temp, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    } });
    git("init", "-q", "--template=");
    await writeFile(target(), source);
    await writeFile(join(dir, "tiles.css"), css);
    git("add", "--", "fees.ts", "tiles.css");
  });

  const request = async (turn_id: string, prompt: string) => {
    const e = { cwd, session_id: session, turn_id, prompt, hook_event_name: "UserPromptSubmit" };
    await submitted(root, e);
    return (await workingSet(root, e))?.hookSpecificOutput.additionalContext;
  };
  const read = (turn_id: string, command: string, tool_response: string) => lifecycle(root, "result", {
    cwd: join(cwd, "client"), session_id: session, turn_id, hook_event_name: "PostToolUse",
    tool_name: "Bash", tool_input: { command }, tool_response,
  });

  it("withholds a large declaration but keeps the ordinary verified read pipeline active", async () => {
    expect(await request("large", "Update calculateQuote in client/fees.ts")).toBeUndefined();
    expect(await project.evidence(key("large"))).toMatchObject({ contextWithheld: true });
    expect(await read("large", "cat fees.ts", source)).toBeUndefined();
    expect(await read("large", "cat fees.ts", source)).toMatchObject({ decision: "block" });
    expect(await project.stats()).toMatchObject({ folds: 1, assistance: { requests: 0, files: 0, addedTokens: 0, withheld: 1 } });
    expect((await project.stats()).assistance?.readAgain).toBeUndefined();
  });

  it("pauses unproductive prefetch through the actual submission and result callbacks", async()=>{
    const prompt="client/fees.ts의 calculateQuote() 수정해줘";
    const current=(n:number)=>"export function calculateQuote(a:number) { return a+"+n+"; }\n"+source.slice(source.indexOf("  let total")).replace("  let total = input;","function other(input:number){ let total=input;");
    for(const n of [1,2]) {
      const turn="read-again-"+n;
      await writeFile(target(),current(n));
      expect(await request(turn,prompt)).toContain("return a+"+n);
      expect(await read(turn,"cat fees.ts",current(n))).toBeUndefined();
      await settle(turn);
    }
    expect(await project.stats()).toMatchObject({saved:0,assistance:{readAgain:2}});
    await writeFile(target(),current(3));
    expect(await request("backoff",prompt)).toBeUndefined();
    expect(await project.evidence(key("backoff"))).toMatchObject({eligible:true,contextWithheld:true});
    expect(await read("backoff","cat fees.ts",current(3))).toBeUndefined();
    expect(await read("backoff","cat fees.ts",current(3))).toMatchObject({decision:"block"});
  });

  it("applies a focused CSS excerpt and learns only from verified matching reads, with no plaintext persisted", async () => {
    const turn = "style-budget-turn";
    const prompt = "Update .tile in client/tiles.css at max-width: 520px";
    const excerpt = await request(turn, prompt);
    expect(excerpt).toContain("max-width: 520px");
    expect(excerpt).toContain("padding: 5px");
    expect(excerpt).not.toContain("data-tone");
    await read(turn, "cat tiles.css", css.replace("5px", "7px"));
    await read(turn, "cat fees.ts", source);
    expect((await project.stats()).assistance?.readAgain).toBeUndefined();
    await read(turn, "cat ./tiles.css", css);
    await read(turn, "head -n 20 tiles.css", css.split("\n").slice(0, 20).join("\n") + "\n");
    expect(await project.stats()).toMatchObject({ assistance: { requests: 1, files: 1, readAgain: 1 } });
    const dir = join(root, ".v2");
    const files = (await readdir(dir)).filter(name => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    const stored = await readFile(join(dir, files[0]), "utf8");
    for (const value of [cwd, session, turn, "fees.ts", "tiles.css", "calculateQuote", "data-tone", "padding", prompt])
      expect(stored).not.toContain(value);
  });
});

it("does not extend an omitted section's ten-minute window through a partial response", async()=>{
  const clock = vi.spyOn(Date,"now");
  const start = Date.now();
  clock.mockReturnValue(start);
  const a=hash("section-a"),b=hash("section-b"),c=hash("section-c");
  const budget={group:"multiple" as const,lookup:500,targets:[target(),join(cwd,"total.ts")]};
  await project.permit(key("original"));
  expect(await project.supply(key("original"),2,0,110,
    {session,fingerprint:hash("original"),cost:10,pieces:[a,b]},budget)).toBe("full");
  await settle("original");
  clock.mockReturnValue(start+5*60_000);
  await project.permit(key("partial"));
  const partial={session,fingerprint:hash("partial"),cost:10,pieces:[a,c]};
  expect(await project.supply(key("partial"),2,0,110,{...partial,narrow:seen=>{
    expect(seen).toEqual(new Set([a,b]));
    return {text:"changed",cost:60,hits:0,targets:[budget.targets[1]],pieces:[c]};
  }},budget)).toEqual({additionalContext:"changed"});
  await settle("partial");
  clock.mockReturnValue(start+10*60_000);
  await project.permit(key("again"));
  const inspect=vi.fn((seen:ReadonlySet<string>)=>{expect(seen).toEqual(new Set([c]));return undefined;});
  expect(await project.supply(key("again"),2,0,110,{...partial,narrow:inspect},budget)).toBe("full");
  expect(inspect).toHaveBeenCalledOnce();
});

describe("single-file prefetch cooldown", () => {
  const deliver = async (id: string, name = id, path = target(), thread = session) => {
    await project.permit(key(id));
    return project.supply(key(id), 1, 0, 72,
      { session: thread, fingerprint: hash(name), pieces: [hash("part-" + name)], cost: 15 },
      { group: "code", targets: [path], lookup: 500 });
  };
  const observed = async (id: string, saved = false) => {
    expect(await deliver(id)).toBe("full");
    await project.readBase(key(id), session, hash("file"), snapshot, target());
    if (saved) await project.record(200,100,4,key(id));
    await settle(id);
  };
  it("pauses only fresh attachments after two repeated reads and leaves edits, references and other targets available",async()=>{
    await observed("first");
    await observed("second");
    expect(await deliver("pause")).toBeUndefined();
    expect(await project.evidence(key("pause"))).toMatchObject({contextWithheld:true,eligible:true});
    expect(await project.observeResult(key("pause"))).toBe("allowed");
    expect(await deliver("cheap","first")).toBe("reference");
    expect(await deliver("other","other",join(cwd,"other.ts"))).toBe("full");
    expect(await deliver("thread","thread",target(),"another")).toBe("full");
    expect(await project.stats()).toMatchObject({saved:0,assistance:{readAgain:2,withheld:1,reused:1}});
    await project.clearReads(session);
    expect(await deliver("reset")).toBe("full");
  });
  it("does not let a separate log fold subsidize unproductive source deliveries",async()=>{
    await observed("saved",true);
    await observed("again");
    expect(await deliver("next")).toBeUndefined();
    expect(await project.stats()).toMatchObject({saved:100,assistance:{withheld:1}});
  });
  it.each([71,72])("credits only verified reuse of the actual excerpt (%i tokens)",async recovered=>{
    const text="export const sample = 12;\n";
    const excerpt=excerptBase(cwd,JSON.stringify(["fees.ts",1,text.trimEnd()]),new Map([["fees.ts",text]]))!;
    await project.permit(key("focused"));
    expect(await project.supply(key("focused"),1,0,72,
      {session,fingerprint:hash("focused"),pieces:[hash("part")],cost:15,excerpt},
      {group:"code",targets:[target()],lookup:500})).toBe("full");
    const [base]=await project.readCandidates(key("focused"),session);
    expect(await project.recordRead(key("focused"),base.id,"duplicate",200,200-recovered)).toBe(true);
    await settle("focused");
    await observed("again");
    expect(await deliver("next")).toBe(recovered>=72 ? "full" : undefined);
    const dir=join(root,".v2");
    const files=await readdir(dir);
    const raw=await readFile(join(dir,files.find(f=>f.endsWith(".json"))!),"utf8");
    expect(raw).not.toMatch(/"cost"|"recovered"/);
    const budget=await readFile(join(dir,files.find(f=>f.endsWith(".budget"))!),"utf8");
    expect(budget).not.toMatch(/fees\.ts|sample|focused|budget-session/);
  });
  it("never extends the ten-minute window from a withheld turn",async()=>{
    const now=Date.now();
    const clock=vi.spyOn(Date,"now").mockReturnValue(now);
    await observed("one"); await observed("two");
    clock.mockReturnValue(now+599999);
    expect(await deliver("pause")).toBeUndefined();
    await settle("pause");
    clock.mockReturnValue(now+600000);
    expect(await deliver("retry")).toBe("full");
  });
});
