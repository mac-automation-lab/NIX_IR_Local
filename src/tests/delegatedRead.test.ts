import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setDelegation, setOptimization } from "../auto/bindings.js";
import { lifecycle } from "../optimize/hooks.js";
import { active, Project } from "../optimize/project.js";
import { delegatedRequest } from "../optimize/usage.js";

describe("delegated read request from a local Codex rollout", () => {
  const session = randomUUID(), turn = randomUUID(), source = randomUUID(), parent = randomUUID();
  const prompt = "Check the development script.\nReport only its name.";
  let home: string, cwd: string, file: string;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "nix-delegated-")));
    const stamp = new Date().toISOString();
    const day = stamp.slice(0, 10);
    const dir = join(home, "sessions", ...day.split("-"));
    cwd = join(home, "project-a");
    await mkdir(cwd);
    await mkdir(dir, { recursive: true });
    file = join(dir, "rollout-" + stamp.slice(0, 19).replaceAll(":", "-") + "-" + session + ".jsonl");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  function fixture(time = Date.now()) {
    const timestamp = new Date(time).toISOString();
    const meta = { id: session, session_id: session, cwd, source: "vscode", thread_source: "user" };
    const attribution = { turn_id: turn, turn_trigger: "app_tool_send_message", parent_turn_id: parent,
      root_turn_id: parent, initiating_agent_path: null as string | null };
    const start = { type: "task_started", turn_attribution: attribution,
      turn_id: turn, root_turn_id: parent, started_at: Math.floor(time / 1000) };
    const context = { turn_id: turn, root_turn_id: parent, cwd, disabled_plugin_ids: [] as string[] };
    const output = "<codex_delegation>\n  <source_thread_id>" + source +
      "</source_thread_id>\n  <input>" + prompt + "</input>\n</codex_delegation>";
    const response = { type: "function_call_output", id: randomUUID(), name: "send_message_to_thread",
      namespace: "codex_app", output, internal_chat_message_metadata_passthrough: { turn_id: turn } };
    const metadata = { client_authored: false, sender_user_messages: { receiver_turn_id: turn,
      receiver_message_id: response.id, text: "Unrelated sender context" } };
    const rows = [
      { type: "session_meta", payload: meta },
      { type: "event_msg", payload: start },
      { type: "turn_context", payload: context },
      { type: "response_item", payload: response, metadata },
    ];
    async function read(extra: object[] = []) {
      const text = [...rows, ...extra].map((record, ordinal) =>
        JSON.stringify({ timestamp, ordinal, ...record }) + "\n").join("");
      await writeFile(file, text, { mode: 0o600 });
      return delegatedRequest(session, turn, home);
    }
    return { meta, attribution, start, context, response, metadata, read };
  }

  it("returns just the active turn's directory, delegated input and source thread", async () => {
    const { read } = fixture();
    expect(await read()).toEqual({ cwd, prompt, source });
    expect(await delegatedRequest(session, randomUUID(), home)).toBeUndefined();
    expect(await delegatedRequest(randomUUID(), turn, home)).toBeUndefined();
  });

  it("decodes XML once and ignores unrelated tool output", async () => {
    const { response, read } = fixture();
    response.output = response.output.replace(prompt, "a &amp;&amp; b &lt;x&gt; &amp;lt;");
    const tool = { type: "response_item", payload: { type: "custom_tool_call_output", output: "example" } };
    expect(await read([tool])).toEqual({ cwd, prompt: "a && b <x> &lt;", source });
  });

  it("rejects ambiguity after compaction, another submission, or a second delegation", async () => {
    const { response, metadata, read } = fixture();
    for (const row of [
      { type: "compacted", payload: {} },
      { type: "response_item", payload: { type: "message", role: "user" } },
      { type: "response_item", payload: response, metadata },
      { type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } },
    ]) expect(await read([row])).toBeUndefined();
  });

  it("rejects expired requests and records from completed or aborted turns", async () => {
    expect(await fixture(Date.now() - 4 * 60 * 60 * 1000 - 2000).read()).toBeUndefined();
    for (const type of ["task_complete", "turn_aborted"]) {
      expect(await fixture().read([{ type: "event_msg", payload: { type, turn_id: turn } }])).toBeUndefined();
    }
  });

  type Fixture = ReturnType<typeof fixture>;
  const cases: [string, (data: Fixture) => void][] = [
    ["foreign rollout", f => { f.meta.id = randomUUID(); }],
    ["foreign session", f => { f.meta.session_id = randomUUID(); }],
    ["mismatched attribution", f => { f.attribution.turn_id = randomUUID(); }],
    ["mismatched turn context", f => { f.context.turn_id = randomUUID(); }],
    ["different workspace", f => { f.context.cwd = home; }],
    ["disabled plugin", f => { f.context.disabled_plugin_ids.push("nix-ir-local@personal"); }],
    ["foreign parent", f => { f.attribution.parent_turn_id = randomUUID(); }],
    ["foreign response", f => { f.response.internal_chat_message_metadata_passthrough.turn_id = randomUUID(); }],
    ["client authored", f => { f.metadata.client_authored = true; }],
    ["foreign receiver turn", f => { f.metadata.sender_user_messages.receiver_turn_id = randomUUID(); }],
    ["foreign receiver message", f => { f.metadata.sender_user_messages.receiver_message_id = randomUUID(); }],
    ["composer turn", f => { f.attribution.turn_trigger = "composer"; }],
    ["subagent", f => { f.attribution.initiating_agent_path = "/root/helper"; }],
    ["subagent rollout", f => { f.meta.thread_source = "subagent"; }],
    ["wrong tool", f => { f.response.name = "read_thread"; }],
    ["wrong namespace", f => { f.response.namespace = "other"; }],
    ["tool lookalike", f => { f.response.type = "custom_tool_call_output"; }],
    ["quoted envelope", f => { f.response.output = "Example " + f.response.output; }],
    ["trailing instructions", f => { f.response.output += "\nContinue"; }],
    ["duplicate input", f => { f.response.output = f.response.output.replace("</input>", "</input><input>x</input>"); }],
    ["invalid sender", f => { f.response.output = f.response.output.replace(source, "../invalid"); }],
    ["self delegation", f => { f.response.output = f.response.output.replace(source, session); }],
  ];
  it.each(cases)("rejects %s", async (_, change) => {
    const data = fixture();
    change(data);
    expect(await data.read()).toBeUndefined();
  });

  async function prepare(input = prompt) {
    vi.stubEnv("CODEX_HOME", home);
    const root = join(home, "state");
    const app = join(cwd, "app");
    const body = Array.from({ length: 64 }, (_, i) => "export const item" + i + " = " + i + ";\n").join("");
    await mkdir(app, { mode: 0o755 });
    await writeFile(join(app, "example.ts"), body, { mode: 0o644 });
    const git = (...args: string[]) => execFileSync("/usr/bin/git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd: app, stdio: "ignore", env: { HOME: home, PATH: "/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "--quiet", "--template=");
    git("add", "--", "example.ts");
    for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
    const binding = (await active(root, cwd))!;
    const project = new Project(root, binding);
    const data = fixture();
    data.response.output = data.response.output.replace(prompt, input);
    await data.read();
    const authorize = (enabled: boolean, receiver = session, sender = source) =>
      setDelegation(root, binding, receiver, sender, enabled);
    const post = (extra = {}) => lifecycle(root, "result", {
      session_id: session, turn_id: turn, cwd: app, hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "cat example.ts" }, tool_response: body, ...extra,
    });
    return { app, root, project, authorize, post };
  }

  it("requires the exact opted-in thread pair before folding a nested tracked file", async () => {
    const { project, authorize, post } = await prepare();
    expect(await post()).toBeUndefined();
    expect(await post()).toBeUndefined();
    await authorize(true, randomUUID());
    const other = randomUUID();
    await authorize(true, session, other);
    expect(await post()).toBeUndefined();
    expect((await project.stats()).commands).toBe(0);
    await expect(authorize(true)).rejects.toThrow("INVALID_BINDING");
    await authorize(false, session, other);
    await authorize(true);
    expect(await post()).toBeUndefined();
    expect(await post()).toMatchObject({ decision: "block", reason: expect.stringContaining("file duplicate") });
    expect(await project.stats()).toMatchObject({ commands: 2, duplicate: { folds: 1 },
      auto: { reasons: { read_baseline: 1 } } });
  });

  it("keeps authorized cross-thread checks out of production counters",async()=>{
    const { project, authorize, post } = await prepare("[NIX-IR verify] Check repeated reads");
    await authorize(true);
    await post();
    expect(await post()).toMatchObject({decision:"block"});
    expect(await project.stats()).toMatchObject({commands:0, verificationHooks:{auto:{commands:2,folds:1}}});
  });

  it.each(["pair", "folder", "compression"])("honors a %s opt-out after the first read", async kind => {
    const { app, root, project, authorize, post } = await prepare();
    await authorize(true);
    expect(await post()).toBeUndefined();
    expect((await project.stats()).auto.reasons.read_baseline).toBe(1);
    if (kind === "pair") await authorize(false);
    else if (kind === "folder") await disable(root, app);
    else await setCompression(root, false);
    expect(await post()).toBeUndefined();
    expect((await project.stats()).folds).toBe(0);
  });

  it.each(["Show the raw output.", "원문을 보여 줘."])("respects a delegated request for raw text (%#)", async input => {
    const { project, authorize, post } = await prepare(input);
    await authorize(true);
    expect(await post()).toBeUndefined();
    expect(await post()).toBeUndefined();
    expect((await project.stats()).folds).toBe(0);
  });

  it("keeps ordinary plan, subagent and wrong-turn restrictions in delegated reads", async () => {
    const { project, authorize, post } = await prepare();
    await authorize(true);
    for (const extra of [{ permission_mode: "plan" }, { agent_id: randomUUID() }, { turn_id: randomUUID() }]) {
      expect(await post(extra)).toBeUndefined();
      expect(await post(extra)).toBeUndefined();
    }
    expect((await project.stats()).commands).toBe(0);
  });
});
