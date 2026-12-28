import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization, setV3 } from "../auto/bindings.js";
import { recordDevelopment312 } from "../optimize/comparison.js";
import { coverage } from "../optimize/coverage.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { active, initializeLive, Project, projectDigest, turnKey } from "../optimize/project.js";
import { VERSION } from "../version.js";

let root: string, cwd: string, path: string, project: Project;
const session = randomUUID();
const key = (turn: string) => turnKey({ session_id: session, turn_id: turn })!;
const model = () => ({ input: 90, cached: 70, uncached: 20, output: 10, total: 100, at: Date.now() });
const audit = () => coverage(root, cwd);
async function live() {
  await initializeLive(root);
  path = join(root, ".live-v312", projectDigest((await active(root, cwd))!) + ".json");
}
const submit = (turn: string) => submitted(root, {
  hook_event_name: "UserPromptSubmit", session_id: session, turn_id: turn, cwd, prompt: "private prompt",
});
const bash = (turn: string) => lifecycle(root, "result", {
  hook_event_name: "PostToolUse", session_id: session, turn_id: turn, cwd, tool_name: "Bash",
  tool_input: { command: "print-private-command" }, tool_response: { exit_code: 0, stdout: "private stdout" },
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-coverage-")));
  cwd = join(root, "private-project");
  await mkdir(cwd);
  for (const configure of [setAll, setCompression, setOptimization]) await configure(root, true);
  vi.stubEnv("NIX_IR_V3", "1");
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("CODEX_THREAD_ID", session);
  project = new Project(root, (await active(root, cwd))!);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("local usage coverage", () => {
  it("does not initialize a profile, assume measured zeros or bypass switches", async () => {
    const files = await readdir(root);
    expect(await audit()).toMatchObject({ status: "unavailable", reason: "no_profile", production: null,
      hooks: null, currentThread: null, observed: { submit: null, post: null } });
    expect(await readdir(root)).toEqual(files);
    await live();
    await project.permit(key("older"));
    expect(await audit()).toMatchObject({ status: "incomplete", runningVersion: VERSION,
      production: { matched: null, lastModel: null }, observed: { submit: null, post: null },
      hooks: { submitted: 1, pending: 1, withBash: 0, withoutBash: 1 } });
    await setV3(root, false);
    expect(await audit()).toMatchObject({ switches: { v3: false }, status: "incomplete" });
    await setOptimization(root, false);
    expect(await audit()).toMatchObject({ status: "disabled", currentThread: null });
    await disable(root, cwd);
    expect(await audit()).toMatchObject({ status: "unavailable", reason: "unbound" });
    expect(await audit()).not.toHaveProperty("production");
  });

  it("keeps old combined totals unattributed even after activating live profiles", async () => {
    await project.record(100, 40, 2);
    const file = join(root,".v2",projectDigest((await active(root,cwd))!) + ".json");
    const original = JSON.parse(await readFile(file,"utf8"));
    original.stats = {folds:1,before:100,after:40,repeats:2,queries:0,last:Date.now()};
    await writeFile(file,JSON.stringify(original));
    await live();
    expect(await audit()).toMatchObject({unclassified:{legacy:{saved:60},auto:{saved:0},manual:{saved:0}}});
  });

  it("keeps pre-split, production, manual and global comparison counters distinct", async () => {
    const sample = { pairs: 3, before: { uncached: 77, cached: 5, output: 9 },
      after: { uncached: 55, cached: 3, output: 6 } };
    await recordDevelopment312(root, sample);
    await project.record(500, 20, 2);
    expect(await audit()).toMatchObject({ status: "incomplete", production: null,
      unclassified: { manual: { saved: 480 } }, verification: { scope: "global", development312: sample } });
    await live();
    await project.memo({ task: "private memo" });
    const a = key("task-a"), b = key("task-b"), c = key("task-c");
    await project.permit(a);
    await project.permit(a);
    await project.permit(b, true, "raw_requested", session, true);
    await project.permit(c, false);
    await project.record(200, 100, 5, a);
    await project.record(100, 40, 3, b);
    await project.record(100, 30, 2);
    await project.rememberModel(a, model());
    await project.rememberModel(a, model());
    await project.rememberModel(c, model());
    const other = join(root, "private-other");
    await mkdir(other);
    await new Project(root, (await active(root, other))!).record(900, 10, 3);
    const bytes = await readFile(path);
    const result = await audit();
    expect(result).toMatchObject({
      status: "incomplete", unclassified: { manual: { saved: 480 } }, verification: { development312: sample },
      hooks: { retained: 3, submitted: 2, delegated: 1, denied: 1, withBash: 2, settled: 2, pending: 1 },
      production: { matched: { turns: 2, total: 200, saved: 100 }, unmatchedAutoSaved: 60,
        auto: { commands: 2, saved: 160 }, manual: { commands: 1, saved: 70 } },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-|private memo|[0-9a-f]{64}/u);
    expect(await readFile(path)).toEqual(bytes);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 3600_000);
    expect(await audit()).toMatchObject({ hooks: { settled: 2, pending: 0, expired: 1 } });
  });

  it("reports a version only for a matched hook event and keeps sidecars private and optional", async () => {
    await live();
    await submit("task-a");
    await bash("missing");
    expect(await audit()).toMatchObject({ observed: { submit: { version: VERSION }, post: null } });
    await bash("task-a");
    expect(await audit()).toMatchObject({ observed: { submit: { version: VERSION }, post: { version: VERSION } },
      hooks: { submitted: 1, withBash: 1 } });
    for (const file of [path, path + ".submit", path + ".post"]) {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const text = await readFile(file, "utf8");
      for (const value of [session, "task-a", cwd, "private prompt", "private-command", "private stdout"])
        expect(text).not.toContain(value);
    }
    const post = JSON.parse(await readFile(path + ".post", "utf8"));
    await writeFile(path + ".post", JSON.stringify({ ...post, profile: "0".repeat(64) }));
    await rm(path + ".submit");
    await symlink(path, path + ".submit");
    expect(await audit()).toMatchObject({ observed: { submit: null, post: null } });
    await rm(path + ".post");
    await mkdir(path + ".post");
    await bash("task-a");
    expect(await audit()).toMatchObject({ production: { auto: { commands: 2 } }, observed: { post: null } });
  });

  it("avoids inventing matches for old, duplicate or unreadable receipts", async () => {
    await live();
    await project.permit(key("one"));
    await project.permit(key("two"));
    await project.observeResult(key("two"));
    const raw = JSON.parse(await readFile(path, "utf8"));
    for (const p of raw.permits) delete p.autoSaved;
    await writeFile(path, JSON.stringify(raw));
    expect(await audit()).toMatchObject({ hooks: { pending: 1, unmatchable: 1 } });
    raw.permits.push(raw.permits[0]);
    await writeFile(path, JSON.stringify(raw));
    expect(await audit()).toMatchObject({ reason: "invalid_profile", production: null, hooks: null });
    raw.permits.pop();
    await writeFile(path, JSON.stringify(raw));
    await chmod(path, 0o644);
    expect(await audit()).toMatchObject({ status: "unavailable", reason: "invalid_profile" });
  });
});

const row = (type: string, payload: object) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
const start = (turn: string, directory = cwd) =>
  row("event_msg", { type: "task_started", turn_id: turn }) + row("turn_context", { turn_id: turn, cwd: directory });
const end = (turn: string) => row("event_msg", { type: "task_complete", turn_id: turn });
const amount = (n: number) => ({ input_tokens: 90*n, cached_input_tokens: 70*n, output_tokens: 10*n, total_tokens: 100*n });
const usage = (turn: string, n: number) => row("token_usage_record", { thread_id: session, session_id: session,
  response_id: "response-" + turn, turn_id: turn, usage: amount(1), turn_token_usage: amount(1),
  thread_token_usage: amount(n) });

async function rollout(body: string, meta = {}) {
  const day = new Date().toISOString().slice(0, 10);
  const dir = join(root, "sessions", ...day.split("-"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "rollout-" + day + "T00-00-00-" + session + ".jsonl");
  await writeFile(file, row("session_meta", { id: session, session_id: session, thread_source: "user", cwd, ...meta })
    + body, { mode: 0o600 });
  return file;
}

describe("current thread reconciliation", () => {
  it("separates missing receipts, unavailable usage and pending settlement without changing any records", async () => {
    await live();
    await submit("done");
    await bash("done");
    await project.rememberModel(key("done"), model());
    await submit("pending");
    const one = usage("done", 11);
    const file = await rollout(start("done") + one + one + end("done") +
      start("pending") + usage("pending", 12) + end("pending") +
      start("elsewhere", root) + usage("elsewhere", 13) + end("elsewhere") +
      start("aborted") + usage("aborted", 14) + row("event_msg", { type: "turn_aborted", turn_id: "aborted" }) +
      start("missing") + usage("missing", 15) + end("missing") +
      start("no-usage") + end("no-usage") + start("active") + usage("active", 16));
    const profile = await readFile(path), transcript = await readFile(file);
    const result = await audit();
    expect(result).toMatchObject({ status: "incomplete", currentThread: {
      latest: { receipt: "unconfirmed", bashObserved: null, submitVersion: null, postVersion: null },
      completed: { measured: 3, settled: 1, pending: 1, unconfirmed: 1, unavailable: 1, primaryTokens: 300,
        pendingPrimaryTokens: 100, unconfirmedPrimaryTokens: 100 },
    }, production: { matched: { turns: 1, total: 100 } } });
    for (const value of [cwd, session, "no-usage", "response-", "elsewhere", "aborted"])
      expect(JSON.stringify(result)).not.toContain(value);
    expect(await readFile(path)).toEqual(profile);
    expect(await readFile(file)).toEqual(transcript);
  });

  it("identifies the latest hook versions without attributing a different turn or a child thread", async () => {
    await live();
    await submit("current");
    await bash("current");
    const body = start("current") + usage("current", 9);
    await rollout(body);
    expect(await audit()).toMatchObject({ currentThread: { latest: { receipt: "pending", bashObserved: true,
      submitVersion: VERSION, postVersion: VERSION }, completed: { measured: 0, primaryTokens: null } } });
    await rollout(body, { parent_thread_id: randomUUID(), thread_source: "subagent" });
    expect(await audit()).toMatchObject({ currentThread: null });
    const wrong = await rollout(start("current", root) + usage("current", 9));
    expect(await audit()).toMatchObject({ currentThread: null });
    await rollout(body);
    await chmod(wrong, 0o666);
    expect(await audit()).toMatchObject({ currentThread: null });
  });

  it("omits unrelated latest evidence and never reuses a receipt for an earlier completion", async () => {
    await live();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const earlier = start("reissued") + usage("reissued", 10) + end("reissued");
    clock.mockReturnValue(Date.now() + 30_000);
    await submit("reissued");
    await rollout(earlier + start("other", root));
    expect(await audit()).toMatchObject({ currentThread: { latest: null,
      completed: { measured: 1, unconfirmed: 1, pending: 0, unconfirmedPrimaryTokens: 100 } } });
  });

  it("keeps native turn totals when response records are partial, with an explicit warning", async () => {
    await live();
    await project.permit(key("partial"));
    await project.rememberModel(key("partial"), model());
    const partial = JSON.parse(usage("partial", 12));
    partial.payload.turn_token_usage = amount(2);
    await rollout(start("partial") + JSON.stringify(partial) + "\n" + end("partial"));
    expect(await audit()).toMatchObject({ status: "incomplete", currentThread: {
      completed: { measured: 1, incompleteResponses: 1, primaryTokens: 200 } } });
  });
});

describe("V3.18 per-request local report", () => {
  const calls = async (turn:string, directory = cwd, meta = {}) => {
    const out = row("response_item",{type:"function_call",name:"exec_command",call_id:"private-id",
      arguments:JSON.stringify({cmd:"cat private.ts"})});
    const result = row("response_item",{type:"function_call_output",call_id:"private-id",output:"private result"});
    const next = row("token_usage_record",{thread_id:session, session_id:session, turn_id:turn,
      response_id:"second",usage:amount(1),turn_token_usage:amount(2),thread_token_usage:amount(2)});
    return rollout(start(turn,directory)+out+usage(turn,1)+result+next+end(turn),meta);
  };

  it("reports output on the next request in this project without publishing identifiers",async()=>{
    const {lastRequests}=await import("../optimize/requests.js");
    await live();
    await submit("completed");
    await calls("completed");
    const report = await lastRequests(root,cwd,session);
    // The protected filename in calls() must not be reported as an eligible full read.
    expect(report).toMatchObject({partial:false, requests:[
      {index:1, outputs:[]}, {index:2,usage:{uncached:20},outputs:[{tool:"shell",matched:true}]}
    ]});
    expect(JSON.stringify(report)).not.toMatch(/private|completed|cat |\.ts|response-/u);
    const answer=await submitted(root,{hook_event_name:"UserPromptSubmit",session_id:session,turn_id:"inspect",cwd,prompt:"NIX-IR 요청별 통계"});
    expect(answer).toContain("#2 / 20 / shell ");
    expect(answer).toContain("모델 호출 0회");
    await project.permit(key("completed"),false);
    expect(await lastRequests(root,cwd,session)).toBeUndefined();
  });

  it("requires a local receipt, the same workspace and an enabled main thread",async()=>{
    const {lastRequests}=await import("../optimize/requests.js");
    await live();
    const get=()=>lastRequests(root,cwd,session);
    await calls("unknown");
    expect(await get()).toBeUndefined();
    await submit("known");
    await calls("known",root);
    expect(await get()).toBeUndefined();
    await calls("known",cwd,{parent_thread_id:randomUUID()});
    expect(await get()).toBeUndefined();
    await calls("known");
    await disable(root,cwd);
    expect(await get()).toBeUndefined();
  });
});
