import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { commandInput } from "../optimize/commandInput.js";
import { restoreRead } from "../optimize/fileReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { expandLog } from "../optimize/logCodec.js";
import { evaluateTool } from "../optimize/logs.js";
import { active, Project, projectDigest } from "../optimize/project.js";
import { traceRequests } from "../optimize/requestTrace.js";

describe("Codex command envelopes", () => {
  it("unwraps one literal shell invocation and requires all present aliases to agree", () => {
    const command = "git status --short";
    for (const name of ["sh", "/bin/bash", "/usr/bin/bash", "zsh", "/bin/zsh"]) {
      for (const mode of ["-c", "-lc"]) {
        const argv = Object.freeze([name, mode, command]);
        const inputs = [
          { command: argv }, { cmd: argv }, { argv }, { command, cmd: name + " " + mode + " '" + command + "'", argv },
          { cmd: name + " " + mode + ' "' + command + '"', shell: name, login: true },
        ];
        for (const input of inputs) expect(commandInput(Object.freeze(input))).toEqual({ command });
      }
    }
    expect(commandInput({ cmd: ["git", "status", "--short"] })).toEqual({ command });
    const quoted = 'cat "자료 이름.txt"';
    expect(commandInput({ command: ["sh", "-c", quoted] })).toEqual({ command: quoted });
  });

  it("never prefers a valid alias over a malformed or conflicting input", () => {
    const command = "cat sample.txt";
    for (const input of [undefined, null, command, [command], {}, { command: "" }, { command: 1 },
      { cmd: "\ud800" }, { cmd: "x".repeat(8193) }, { cmd: command + "\0" }, { command, cmd: "cat other.txt" },
      { command, cmd: command + " " }, { cmd: command, command: null }, { command, argv: [] },
      { command, argv: ["cat", "other.txt"] }, { command, argv: command }, { command, cmd: { command } },
      { command: ["sh", "-lc", command, "extra"] }, { cmd: ["zsh", "-ic", command] },
      { cmd: ["/project/bash", "-lc", command] }, { cmd: ["helper", "-lc", "pytest"] },
      { argv: ["cat", "x y"] }, { argv: ["cat", "", "y"] }, { argv: ["cat", "$HOME"] },
      { cmd: ["cat", "x", "&&", "git", "status"] }, { command: ["sh", "-c", ["cat", "x"]] },
      { cmd: ["cat", ...Array(64).fill("x")] }, { cmd: ["cat", 1] }])
      expect(commandInput(input), JSON.stringify(input)).toEqual({ reason: "command_input_mismatch" });
  });

  it("does not evaluate or recursively strip wrappers and environment changes", () => {
    for (const cmd of ["zsh -c \"cat $file\"", "sh -c 'cat x' extra", "env X=y git status",
      "X=foo git status", "sudo git status", "bash -lc \"sh -c 'git status'\"",
      ["bash", "-lc", "sh -c 'git status'"], ["env", "X=y", "cat", "x"]])
      expect(commandInput({ cmd })).toHaveProperty("reason");
    for (const extra of [{ shell: "/tmp/sh" }, { env: { X: "y" } }, { environment: "alternate" }])
      expect(commandInput({ command: "cat x", ...extra })).toEqual({ reason: "unsupported_command" });
  });

  it("discards only one unused, bounded, non-sensitive literal relative path assignment", () => {
    const command = "git status --short && git diff --stat";
    expect(commandInput({ cmd: ["/bin/zsh", "-lc", "d=.deploy/3265; " + command] })).toEqual({ command });
    expect(commandInput({ command: "x=reports/v1.0;cat test.txt" })).toEqual({ command: "cat test.txt" });
    for (const prefix of ["d=/tmp", "d=foo/../bar", "d=a/./b", "d=./foo", "d=foo//bar", "d=.env",
      "d=.ssh/key", "d=cert.pem", "d=secrets/x", "d=credentials", "d=$(pwd)", "d=foo; x=bar", "PATH=foo", "dir=foo"])
      expect(commandInput({ cmd: prefix + "; " + command })).toEqual({ reason: "unsupported_compound" });
    for (const body of ["cat $d", "cat ${d}/x", "cat $(pwd)/x", "cat \x60pwd\x60/x", "cat *", "cat !x",
      "cat x & sh", "cat x && eval d", "git status; env", "sudo git status", "sh -c 'git status'", "node -e 'eval d'",
      "cat x; export d", "cat x; d=y", "rg password src", "cat >file", "cat x || cat y"])
      expect(commandInput({ cmd: "d=.deploy/3265; " + body }), body).toEqual({ reason: "unsupported_compound" });
  });
});

describe("permitted PostToolUse routing", () => {
  const ids = { session_id: "wire-session", turn_id: "wire-turn" };
  const command = "cat inventory.txt";
  const output = Array.from({ length: 80 }, (_, i) => "inventory entry " + i + " complete\n").join("");
  let base: string, root: string, cwd: string, project: Project;
  const submit = (prompt = "Check inventory") =>
    submitted(root, { cwd, ...ids, hook_event_name: "UserPromptSubmit", prompt });
  const post = (tool_input: unknown, extra = {}) => lifecycle(root, "result", {
    cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input, tool_response: output, ...extra,
  });

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "nix-wire-")));
    cwd = join(base, "work");
    root = join(base, "state");
    vi.stubEnv("CODEX_HOME", join(base, "codex"));
    await mkdir(cwd);
    await writeFile(join(cwd, "inventory.txt"), output);
    for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
    project = new Project(root, (await active(root, cwd))!);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  it("retains scope and token limits, counts one outcome and stores no original command", async () => {
    const cmd = ["/bin/zsh", "-lc", "d=.deploy/3265; " + command];
    expect(await post({ cmd })).toBeUndefined();
    expect(await submit("NIX-IR 통계")).toContain("대상 0건 · 대상 중 축약 해당 없음");
    await submit();
    for (const extra of [{ tool_name: "exec_command" }, { permission_mode: "plan" }, { agent_id: "other" }])
      expect(await post({ cmd }, extra)).toBeUndefined();
    expect(await post({ command, cmd: "cat other.txt" })).toBeUndefined();
    expect(await post({ cmd: "d=.deploy/3265; cat $d" })).toBeUndefined();
    expect(await post({ cmd, workdir: base })).toBeUndefined();
    expect(await post({ cmd, max_output_tokens: 8 })).toBeUndefined();
    expect(await post(Object.freeze({ cmd, workdir: cwd }))).toBeUndefined();
    const copy = await post({ argv: ["cat", "inventory.txt"] });
    expect(copy?.decision).toBe("block");
    expect(restoreRead(output, copy!.reason!)).toBe(output);
    expect((await project.stats()).auto).toMatchObject({ commands: 6, folds: 1, reasons: {
      command_input_mismatch: 1, unsupported_compound: 1, read_unverified: 1, truncated: 1, read_baseline: 1,
    } });
    expect(await submit("NIX-IR 통계")).toContain("대상 2/6건 · 대상 중 축약 1/2건");
    const state = await readFile(join(root, ".v2", projectDigest((await active(root, cwd))!) + ".json"), "utf8");
    expect(state).not.toMatch(/inventory|\.deploy|other\.txt|wire-session|wire-turn/u);
    await submit("Show raw output");
    expect(await post({ cmd })).toBeUndefined();
    expect((await project.stats()).auto.reasons.raw_requested).toBe(1);
  });

  it("compares complete inspections after normalization without unwrapping a dynamic script", async () => {
    await submit();
    const query = "rg -n 'inventory|entry' . | sort | uniq -c";
    expect(await post({ cmd: "d=.deploy/3265; " + query + "; cat $d" })).toBeUndefined();
    expect(await post({ cmd: "d=.deploy/3265; " + query })).toBeUndefined();
    const copy = await post({ command: ["sh", "-lc", query] });
    expect(copy?.reason).toContain("NIX-IR identical output");
    expect(restoreRead(output, copy!.reason!)).toBe(output);
    expect((await project.stats()).auto).toMatchObject({
      commands: 3, folds: 1, reasons: { unsupported_compound: 1, read_baseline: 1 },
    });
  });

  it("checks every alias before the log evaluator can replace a result", async () => {
    await submit();
    const cmd = "d=.deploy/3265; cat report.log";
    const argv = ["/bin/sh", "-c", cmd];
    const stdout = "ERROR failed to retrieve product from the local catalog\n".repeat(50);
    const tool_response = { stdout, exit_code: 0 };
    const event = { tool_name: "Bash", tool_response, tool_input: Object.freeze({ cmd, argv }) };
    const packed = await evaluateTool(event);
    if ("reason" in packed) throw Error(packed.reason);
    expect(expandLog(packed.body)).toBe(stdout);
    expect(await post(event.tool_input, { tool_response })).toEqual({ decision: "block", reason: packed.feedback });
    expect(await evaluateTool({ ...event, tool_input: { cmd, argv, command: "cat report.log" } }))
      .toEqual({ reason: "command_input_mismatch" });
    expect(await post({ cmd }, { tool_response: { ...tool_response, output: "" } })).toBeUndefined();
    expect((await project.stats()).auto.reasons).toEqual({ conflicting_output_fields: 1 });
  });
});

it("uses the same command envelopes for offline request labels and never exposes arguments", () => {
  const turn_id = "turn", thread_id = "thread";
  const event = (type: string) => ({ type: "event_msg", payload: { type, turn_id } });
  const row = (type: string, i: number, extra: object) =>
    ({ type: "response_item", payload: { type, call_id: String(i), ...extra } });
  const tokens = (n: number) => ({ input_tokens: 10 * n, cached_input_tokens: 2 * n, output_tokens: n });
  const usage = (n: number) => ({ type: "token_usage_record", payload: { turn_id, thread_id, session_id: thread_id,
    response_id: String(n), usage: tokens(1), thread_token_usage: tokens(n), turn_token_usage: tokens(n) } });
  const args = [{ cmd: ["bash", "-c", "cat inventory.txt"] }, { command: "sh -lc 'head -n 3 inventory.txt'" },
    { cmd: "d=.deploy/3265; git status --short && git diff --stat" }, { argv: ["pnpm", "test"] },
    { command: "cat inventory.txt", cmd: "rg inventory" }, { cmd: ["/tmp/zsh", "-lc", "cat inventory.txt"] },
    { cmd: "d=.deploy/3265; cat $d" }, { cmd: "cat inventory.txt | head -n 12 | tail -n 5" }];
  const report = traceRequests([event("task_started"),
    ...args.map((input, i) => row("function_call", i,
      { name: "exec_command", arguments: i % 2 ? input : JSON.stringify(input) })), usage(1),
    ...args.map((_, i) => row("function_call_output", i, { output: "inventory" })), usage(2),
    event("task_complete")], thread_id, turn_id);
  expect(report?.requests[1].outputs.map(o => o.tool)).toEqual([
    "full", "range", "search", "check", "shell", "shell", "shell", "range",
  ]);
  expect(JSON.stringify(report)).not.toMatch(/inventory|\.deploy|pnpm|git status|zsh/u);
});
