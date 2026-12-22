import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { menuReport } from "../menu/report.js";
import { submitted, syncModel } from "../optimize/hooks.js";
import { active, dashboard, Project, turnKey } from "../optimize/project.js";
import { modelSnapshot, usage } from "../optimize/usage.js";

const session = randomUUID(), child = randomUUID(), sibling = randomUUID(), rootTurn = randomUUID();
let home: string, dir: string, cwd: string, timestamp: string;
const file = (id: string) => join(dir, "rollout-" + timestamp.slice(0, 10) + "T01-02-03-" + id + ".jsonl");
const row = (type: string, payload: object) => JSON.stringify({ timestamp, ordinal: 12, type, payload }) + "\n";
const meta = (id: string, extra: object = {}) => row("session_meta", {
  session_id: session, id, parent_thread_id: session, agent_path: "/root/private_agent",
  thread_source: "subagent", base_instructions: "synthetic".repeat(2000), ...extra,
});
const event = (type: string, turn: string, extra: object = {}) => row("event_msg", {
  type, root_turn_id: rootTurn, turn_id: turn, ...extra,
});
const start = (turn: string) => event("task_started", turn, { turn_attribution: {
  turn_id: turn, parent_turn_id: rootTurn, root_turn_id: rootTurn,
} });
const done = (turn: string) => event("task_complete", turn, { last_agent_message: "hidden_message" });
const tokens = (n: number) => ({ input_tokens: 90*n, cached_input_tokens: 70*n,
  output_tokens: 10*n, total_tokens: 100*n, reasoning_output_tokens: 5*n });
const record = (id: string, turn: string, response: string, extra: object = {}) => row("token_usage_record", {
  session_id: session, thread_id: id, turn_id: turn, root_turn_id: rootTurn, response_id: response,
  usage: tokens(1), turn_token_usage: tokens(1), thread_token_usage: tokens(10), ...extra,
});
const task = (id: string, turn = "private_turn", extra: object = {}) =>
  start(turn) + record(id, turn, "private_response_" + turn, extra) + done(turn);
const parent = () => task(session, rootTurn);
const inspect = async () => (await modelSnapshot(session, home))?.model;
const expected = (n: number) => ({ input: 90*n, cached: 70*n, uncached: 20*n, output: 10*n, total: 100*n });

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nix-child-")));
  cwd = join(home, "workspace");
  await mkdir(cwd);
  timestamp = new Date().toISOString();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(timestamp));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("NIX_IR_V3", "1");
  dir = join(home, "sessions", ...timestamp.slice(0, 10).split("-"));
  await mkdir(dir, { recursive: true });
  await writeFile(file(session), parent() + start("next"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("completed direct children of one verified parent turn", () => {
  it("sums native completed turns only, including followups, once on the next hook and both menu scopes", async () => {
    for (const enable of [setAll, setCompression, setOptimization]) await enable(home, true);
    const project = new Project(home, (await active(home, cwd))!);
    const key = turnKey({ session_id: session, turn_id: rootTurn })!;
    await project.permit(key);
    await project.record(50, 30, 3, key);
    const b = record(child, "private_first", "b", { thread_token_usage: tokens(11), turn_token_usage: tokens(2) });
    const inherited = row("session_meta", { id: session }) + parent();
    await writeFile(file(child), meta(child, { forked_from_id: session,
      source: { subagent: { thread_spawn: { parent_thread_id: session, agent_path: "/root/private_agent" } } },
    }) + inherited + start("private_first") +
      record(child, "private_first", "a") + b + b + done("private_first") +
      task(child, "private_next", { thread_token_usage: tokens(12) }) +
      start("unfinished") + record(child, "unfinished", "z", { thread_token_usage: tokens(13) }));
    await writeFile(file(sibling), meta(sibling) + task(sibling));
    const text = await submitted(home, { cwd, session_id: session, turn_id: "next", prompt: "NIX-IR 통계" });
    expect(text).toContain("대화 누적 1000토큰");
    expect(text).toContain("직전 완료 작업 (하위 포함) 500토큰");
    expect(text).toContain("하위 에이전트 2개 · 완료 3턴 · 400토큰 · 비캐시 80");
    await syncModel(home, cwd, session);
    const summary = await menuReport(home, home);
    const fields = { matched: { turns: 1, saved: 20, total: 500 }, lastModel: {
      ...expected(5), at: Date.parse(timestamp), responses: 5,
      children: { ...expected(4), threads: 2, turns: 3, responses: 4 },
    } };
    expect(summary).toMatchObject(fields);
    expect(summary.rows[0].metrics).toMatchObject(fields);
    expect(await usage(session, home)).toEqual({ ...expected(10), source: "thread_token_usage", lastCompleted: expected(1) });
    const state = join(home, ".v2");
    const data = await readFile(join(state, (await readdir(state)).find(f => f.endsWith(".json"))!), "utf8");
    for (const secret of [session, rootTurn, child, sibling, "private_", "hidden_message", "synthetic", cwd]) {
      expect(data + JSON.stringify(summary)).not.toContain(secret);
    }
  });

  it("retains reliable native totals without inventing missing response counts", async () => {
    await writeFile(file(child), meta(child) + task(child, "partial", { turn_token_usage: tokens(3) }));
    expect(await inspect()).toEqual({ ...expected(4), at: Date.parse(timestamp),
      children: { ...expected(3), threads: 1, turns: 1 } });
  });

  it("rejects inherited history, mismatched ancestry, unpaired turns and ambiguous counters", async () => {
    const t = "private_turn";
    const at = (dt: number) => new Date(Date.now() + dt).toISOString();
    for (const data of [
      meta(sibling) + task(child), meta(child, { session_id: sibling }) + task(child),
      meta(child, { parent_thread_id: sibling }) + task(child), meta(child, { agent_path: "/root" }) + task(child),
      meta(child, { thread_source: "user" }) + task(child), meta(child, { forked_from_id: sibling }) + task(child),
      meta(child, { source: { subagent: { thread_spawn: { parent_thread_id: sibling } } } }) + task(child),
      meta(sibling) + meta(child) + task(child), meta(child) + parent(), meta(child) + task(session),
      meta(child) + task(child, t, { session_id: child }), meta(child) + task(child, t, { root_turn_id: sibling }),
      meta(child) + task(child, t, { response_id: "private_response_" + rootTurn }),
      meta(child) + task(child).replaceAll(timestamp, at(-500)),
      meta(child) + task(child).replaceAll(timestamp, at(500)),
      meta(child) + start(t) + record(child, t, "a") + record(child, t, "b", { root_turn_id: sibling }) + done(t),
      meta(child) + start(t) + record(child, t, "a") + event("turn_aborted", t) + done(t),
      meta(child) + start(t) + record(child, t, "a") + done("other"),
      meta(child) + start(t) + record(child, t, "a") + event("task_complete", t, { root_turn_id: sibling }),
      meta(child) + start(t) + record(child, t, "a") + done(t).slice(0, -1),
      meta(child) + task(child, t, { usage: tokens(2) }), meta(child) + event("user_message", t, { message: task(child) }),
    ]) {
      await writeFile(file(child), data);
      expect(await inspect()).toEqual({ ...expected(1), at: Date.parse(timestamp), responses: 1 });
    }
  });

  it("does not follow symlinks or read hardlinked, writable or duplicate candidates", async () => {
    const other = join(home, "outside");
    const data = meta(child) + task(child);
    await writeFile(other, data);
    await symlink(other, file(child));
    expect(await inspect()).not.toHaveProperty("children");
    await rm(file(child));
    await link(other, file(child));
    expect(await inspect()).not.toHaveProperty("children");
    await rm(other);
    await chmod(file(child), 0o666);
    expect(await inspect()).not.toHaveProperty("children");
    await chmod(file(child), 0o600);
    await writeFile(file(child).replace("T01-", "T02-"), data);
    expect(await inspect()).not.toHaveProperty("children");
  });

  it("does not settle a receipt with an invalid subset of the inclusive counters", async () => {
    const p = new Project(home, { directory: cwd, project: "test" });
    const key = turnKey({ session_id: session, turn_id: rootTurn })!;
    await p.permit(key);
    const children = { ...expected(1), responses: 1, threads: 1, turns: 1 };
    const item = { ...expected(2), responses: 2, at: Date.now() };
    for (const extra of [{ threads: 2 }, { turns: 2 }, { responses: 2 }, { ...expected(2) },
      { cached: 0, uncached: 90 }, { input: 0 }, { agent_path: "/root/private_agent" }]) {
      await p.rememberModel(key, { ...item, children: { ...children, ...extra } });
    }
    expect(await dashboard(home)).not.toHaveProperty("matched");
    await p.rememberModel(key, { ...item, children });
    expect((await dashboard(home)).matched).toEqual({ total: 200, turns: 1, saved: 0 });
  });
});
