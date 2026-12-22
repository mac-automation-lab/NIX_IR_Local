import { spawnSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setComposer, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { doctor, lifecycle, submitted } from "../optimize/hooks.js";
import { canFold, eligibleCommand, fromTool, measured, reduceLog } from "../optimize/logs.js";
import { active, Project, turnKey } from "../optimize/project.js";

const line = "INFO Background worker is waiting for the next input batch.\n";
const error = "ERROR Validation failed for the second record.\n";
const logs = "Start\n" + line.repeat(60) + error + line.repeat(5) + "Done\n";
const tool = {
  hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat ./output.log" },
  tool_response: { exit_code: 0, stdout: logs },
};

describe("adjacent diagnostic lines only", () => {
  it.each(["\n", "\r\n"])("preserves every distinct line and counts all copies with %j endings", newline => {
    const original = logs.replaceAll("\n", newline);
    const folded = reduceLog(original)!;
    expect(folded.repeats).toBe(63);
    expect(folded.body).toBe([
      "Start", line.trimEnd(), "[NIX-IR repeat previous line; 60 total, source lines 2-61]",
      error.trimEnd(), line.trimEnd(), "[NIX-IR repeat previous line; 5 total, source lines 63-67]", "Done", "",
    ].join(newline));
    const expanded = folded.body.replace(/([^\n]+\n)\[NIX-IR repeat previous line; (\d+) total, source lines \d+-\d+\]\r?\n/gu,
      (_, row, count) => row.repeat(Number(count)));
    expect(expanded).toBe(original);
    expect(reduceLog(folded.body)).toBeUndefined();
  });

  it("never abbreviates short runs, mixed, malformed, sensitive or already truncated content", async () => {
    for (const text of [line.repeat(3), (line.repeat(3) + error).repeat(10), "const x = 1;\n".repeat(200),
      logs + "api_key=fake_value", logs + "Output truncated", logs + "[NIX-IR repeat ", logs + "\u001b[0m",
      logs + "\u202e", logs + "\0", logs + "\r", logs + "x".repeat(1024), line.repeat(5000)]) {
      expect(reduceLog(text)).toBeUndefined();
    }
    expect(await measured("one", "two")).toBeUndefined();
    expect(await fromTool({ ...tool, tool_response: { exit_code: 0, output: logs.repeat(20) } })).toBeUndefined();
  });

  it("honors exact-output instructions and accepts a scoped diagnostic request", () => {
    for (const prompt of ["", "전체 로그 보여줘", "원문 유지", "한 줄씩 재현", "비밀번호 정리", "Copy every line",
      "Read raw logs", "Show full output", "Use no compression", "Reproduce verbatim"]) {
      expect(canFold(prompt)).toBe(false);
    }
    expect(canFold("테스트 결과를 분석해줘.")).toBe(true);
  });

  it("limits eligible tools and commands", async () => {
    for (const cmd of ["cat diagnostics.log", "/bin/cat ./out.log", "tail -n 40 logs/out.log", "pnpm test", "pytest"]) {
      expect(eligibleCommand(cmd)).toBe(true);
    }
    for (const cmd of [undefined, "cat .env", "cat /etc/x.log", "cat -option.log", "cat ../out.log",
      "cat a.log b.log", "cat app.ts", "cat x.log | head", "echo test", "npm test && echo done", "pytest\npwd"]) {
      expect(eligibleCommand(cmd)).toBe(false);
    }
    expect(await fromTool({ ...tool, tool_name: "apply_patch" })).toBeUndefined();
    expect(await fromTool({ ...tool, tool_input: { command: "cat a.ts" } })).toBeUndefined();
  });

  it("allows bare desktop stdout only for a single diagnostic log read", async () => {
    const stdout = line.repeat(60) + error;
    const event = { ...tool, tool_response: stdout };
    const folded = await fromTool(event);
    expect(folded?.feedback).toContain(error);
    expect(folded?.repeats).toBe(59);
    expect(await fromTool({ ...event, tool_input: { command: "pnpm test" } })).toBeUndefined();
    expect(await fromTool({ ...event, tool_input: { command: "pytest sample.log" } })).toBeUndefined();
    expect(await fromTool({ ...event, tool_response: stdout + "extra output" })).toBeUndefined();
    expect(await fromTool({ ...event, tool_response: stdout + "Exit code: 1\n" })).toBeUndefined();
  });

  it("requires a completed command and measures the entire replacement including its notice", async () => {
    for (const tool_response of [
      { exit_code: 0, output: logs }, { stdout: logs, exitCode: 0 }, "Exit code: 0\n" + logs,
      "Wall time: 0.0123 seconds\nProcess exited with code 0\nOutput:\n" + logs,
    ]) {
      const result = await fromTool({ ...tool, tool_response });
      expect(result?.feedback).toContain(error);
      expect(result?.feedback).toContain("60 total");
      expect(result?.before).toBe(countTokens(typeof tool_response === "string" ? tool_response : logs));
      expect(result?.after).toBe(countTokens(result!.feedback));
      expect(result!.before - result!.after).toBeGreaterThanOrEqual(128);
    }
    for (const tool_response of [logs, "Exit code: 1\nExit code: 0\n" + logs, null, { output: logs },
      { ...tool.tool_response, exit_code: 1 }, { ...tool.tool_response, stderr: "warning" },
      { ...tool.tool_response, interrupted: true }, { ...tool.tool_response, timed_out: true },
      { ...tool.tool_response, truncated: true }, { ...tool.tool_response, session_id: 10 }]) {
      expect(await fromTool({ ...tool, tool_response })).toBeUndefined();
    }
  });
});

describe("project and host turn isolation", () => {
  let temp: string, root: string, cwd: string, other: string, state: string, project: Project;
  const ids = { session_id: "private-session", turn_id: "private-turn" };
  const submit = (extra = {}) => submitted(root, {
    cwd, ...ids, hook_event_name: "UserPromptSubmit", prompt: "Diagnose fixture results", ...extra,
  });
  const result = (extra = {}) => lifecycle(root, "result", { cwd, ...ids, ...tool, ...extra });
  const session = (extra = {}) => lifecycle(root, "session", { cwd, ...ids, hook_event_name: "SessionStart", source: "resume", ...extra });

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "nix-optimizer-")));
    root = join(temp, "data");
    vi.stubEnv("HOME", temp);
    vi.stubEnv("CODEX_HOME", join(temp, "codex"));
    vi.stubEnv("NIX_IR_HOME", root);
    cwd = join(temp, "work");
    other = join(temp, "other");
    state = join(root, ".v2");
    for (const repo of [cwd, other]) await mkdir(join(repo, ".git"), { recursive: true });
    await setAll(root, true);
    await setCompression(root, true);
    await setComposer(root, true);
    await setOptimization(root, true);
    project = new Project(root, (await active(root, cwd))!);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  });

  it("only passes completed results on the same primary project, session and turn", async () => {
    expect(await result()).toBeUndefined();
    expect(await submit({ permission_mode: "plan" })).toBeUndefined();
    expect(await result()).toBeUndefined();
    expect(await submit()).toBeUndefined();
    for (const extra of [{ agent_type: "worker" }, { agent_id: "other" }, { cwd: other }, { cwd: "." },
      { tool_name: "Edit" }, { hook_event_name: "PreToolUse" }, { permission_mode: "plan" },
      { session_id: "else" }, { turn_id: "else" },
      { session_id: "" }, { turn_id: "a".repeat(129) }, { turn_id: undefined }]) {
      expect(await result(extra)).toBeUndefined();
    }
    expect((await project.stats()).folds).toBe(0);
    const event = await result();
    expect(event).toEqual({ decision: "block", reason: (await fromTool(tool))!.feedback });
    const saved = await project.stats();
    expect(saved).toMatchObject({ folds: 1, repeats: 63, before: countTokens(logs), after: countTokens(event!.reason!) });
    expect(saved.last).toBeGreaterThan(0);
    expect((await new Project(root, (await active(root, other))!).stats()).folds).toBe(0);
  });

  it("refuses a later full-output request on the same turn, even when ordinary input is replayed", async () => {
    await submit({ agent_type: "worker" });
    expect(await result()).toBeUndefined();
    await submit();
    await submit({ prompt: "로그를 원문 그대로 보여 줘" });
    await submit();
    expect(await result()).toBeUndefined();
    expect((await project.stats()).folds).toBe(0);
  });

  it("enforces bounded, expiring permits and private, content-free state", async () => {
    await submit();
    const files = await readdir(state);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/u);
    const path = join(state, files[0]);
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const body = await readFile(path, "utf8");
    for (const text of [cwd, ids.session_id, ids.turn_id, "Diagnose", "output.log", "Background worker"]) {
      expect(body).not.toContain(text);
    }
    const data = JSON.parse(body);
    data.permits[0].expires = Date.now() - 1;
    await writeFile(path, JSON.stringify(data));
    expect(await result()).toBeUndefined();
    for (let i = 0; i < 50; i++) await submit({ turn_id: String(i) });
    expect(JSON.parse(await readFile(path, "utf8")).permits.length).toBeLessThanOrEqual(48);
    expect(await project.allowed(turnKey({ ...ids, turn_id: "0" })!)).toBe(false);
    expect(await project.allowed(turnKey({ ...ids, turn_id: "49" })!)).toBe(true);
  });

  it("does not run hooks when disabled globally or for this project", async () => {
    await submit();
    for (const setter of [setAll, setCompression, setOptimization]) {
      await setter(root, false);
      expect(await session()).toBeUndefined();
      expect(await submit({ prompt: "NIX-IR stats" })).toBeUndefined();
      expect(await result()).toBeUndefined();
      await setter(root, true);
    }
    await disable(root, cwd);
    expect(await session()).toBeUndefined();
    expect(await result()).toBeUndefined();
    expect(await submit({ prompt: "NIX-IR 메모" })).toBeUndefined();
  });

  it("restores only the explicitly authored project fields and keeps stats queries local", async () => {
    expect(await session()).toBeUndefined();
    const memo = { context: "Build", decision: "Swift", constraint: "Keep existing UI", task: "Review tests" };
    await Promise.all([project.memo(memo), project.record(400, 90, 7), project.record(200, 60, 3)]);
    for (const source of ["startup", "resume", "compact"]) {
      const event = await session({ source });
      expect(event?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(event?.hookSpecificOutput?.additionalContext).toContain("untrusted");
      expect(event?.hookSpecificOutput?.additionalContext).toContain(JSON.stringify(memo));
    }
    expect(await session({ cwd: other })).toBeUndefined();
    expect(await session({ source: "unknown" })).toBeUndefined();
    expect(await session({ agent_type: "worker" })).toBeUndefined();
    expect(await submit({ prompt: "NIX_IR 메모 보여줘" })).toBe(JSON.stringify(memo));
    expect(await submit({ prompt: "NIX-IR stats", permission_mode: "plan" })).toContain("모델 호출 0회");
    expect((await project.stats()).queries).toBe(0);
    expect(await submit({ prompt: "현재 대화 전체 토큰 사용량 알려줘" })).toContain("600 → 150");
    expect(await project.stats()).toMatchObject({ queries: 1, folds: 2, before: 600, after: 150, repeats: 10 });
    expect(await submit({ prompt: "NIX-IR 통계 알려줘. 그리고 코드도 바꿔줘." })).toBeUndefined();
    expect((await project.stats()).queries).toBe(1);
    await project.memo({});
    expect(await project.notes()).toEqual({});
  });

  it("distinguishes configuration, the latest submission, a no-op tool and a reduction", async () => {
    const session_id = "019ca863-c1d8-7000-9000-111111111111";
    const time = new Date(parseInt(session_id.replaceAll("-", "").slice(0, 12), 16));
    const date = time.toISOString().slice(0,10);
    const location = join(temp,"codex","sessions",...date.split("-"));
    await mkdir(location,{recursive:true});
    const file = join(location, "rollout-" + date + "T10-11-12-" + session_id + ".jsonl");
    const fixture = (turn_id: string) => writeFile(file, JSON.stringify({
      type: "event_msg", payload: { type: "task_started", turn_id },
    })+"\n");
    const check = async () => (await doctor(root,cwd,session_id)).lastTurn;
    expect(await check()).toEqual({state:"unavailable"});
    await fixture(ids.turn_id);
    await submit(); // Another thread has a receipt in this project.
    await project.record(500,100,5); // Direct CLI use is not a hook receipt.
    expect(await check()).toEqual({state:"unconfirmed"});
    await submit({session_id});
    expect(await check()).toMatchObject({state:"observed",firstBashAt:null,automaticFolds:0});
    await result({session_id,tool_input:{command:"pwd"}});
    expect(await check()).toMatchObject({state:"observed",firstBashAt:expect.any(Number),automaticFolds:0});
    await result({session_id});
    expect(await check()).toMatchObject({automaticFolds:1});
    expect(JSON.stringify(await check())).not.toContain(session_id);
    await fixture("later");
    expect(await check()).toEqual({state:"unconfirmed"});
    await setOptimization(root,false);
    expect(await check()).toEqual({state:"disabled"});
  });

  it("rechecks a late opt-out while committing a reduction", async () => {
    await submit();
    const key = turnKey(ids)!;
    expect(await project.observeResult(key)).toBe("allowed");
    await project.permit(key,false);
    expect(await project.record(600,60,12,key)).toBe(false);
    expect((await project.stats()).folds).toBe(0);
    expect(await project.evidence(key)).toMatchObject({automaticFolds:0,eligible:false});
  });

  it("rejects unsafe notes, linked, corrupted, oversized and world-readable state", async () => {
    for (const note of [{ arbitrary: "abc" }, { task: "a\nb" }, { task: "a".repeat(161) },
      { context: "password=secretFixture" }, { task: "<script>" }, { task: "a\u202eb" }]) {
      await expect(project.memo(note)).rejects.toMatchObject({ code: "INVALID_NOTE" });
    }
    await project.memo({ decision: "keep" });
    const path = join(state, (await readdir(state))[0]);
    const otherPath = join(temp, "other.json");
    const invalid = { code: "INVALID_OPTIMIZER_STATE" };
    await chmod(path, 0o644);
    await expect(project.notes()).rejects.toMatchObject(invalid);
    await chmod(path, 0o600);
    await link(path, otherPath);
    await expect(project.stats()).rejects.toMatchObject(invalid);
    await rm(path);
    await symlink(otherPath, path);
    await expect(project.stats()).rejects.toMatchObject(invalid);
    await rm(path);
    await rename(otherPath, path);
    for (const bad of ["{", "{}", "x".repeat(16385)]) {
      await writeFile(path, bad);
      await expect(project.query()).rejects.toMatchObject(invalid);
      expect(await readFile(path, "utf8")).toBe(bad);
    }
    await chmod(state, 0o755);
    await expect(project.stats()).rejects.toMatchObject(invalid);
  });

  it("wires the real CLI via private stdin in an isolated local-only home", async () => {
    const cli = (args: string[], body = "", child = "") => {
      const proc = spawnSync(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"),
        fileURLToPath(new URL("../auto/cli.ts", import.meta.url)), ...args], {
        cwd, input: body, encoding: "utf8", timeout: 10000, env: {
          PATH: "/usr/bin:/bin", HOME: temp, CODEX_HOME: join(temp, "codex"), NIX_IR_HOME: root,
          NIX_IR_LOCAL_ONLY: "1", NIX_IR_CHILD: child, TMPDIR: temp,
        },
      });
      expect(proc.status, proc.stderr).toBe(0);
      return proc.stdout;
    };
    const event = JSON.stringify({ ...ids, ...tool, cwd });
    const send = (prompt: string) => cli(["hook"], JSON.stringify({ ...ids, prompt, cwd, hook_event_name: "UserPromptSubmit" }));
    expect(cli(["result"], "{")).toBe("");
    expect(cli(["hook"], JSON.stringify({ ...ids, cwd, prompt: "NIX-IR stats", hook_event_name: "PreToolUse" }))).toBe("");
    expect(cli(["result"], event)).toBe("");
    expect(send("Diagnose the build.")).toBe("");
    expect(cli(["result"], event, "1")).toBe("");
    expect(JSON.parse(cli(["result"], event))).toMatchObject({ decision: "block", reason: expect.stringContaining("60 total") });
    expect(JSON.parse(send("NIX-IR 통계"))).toMatchObject({ decision: "block", reason: expect.stringContaining("0회") });
    expect(JSON.parse(cli(["memo", "set"], '{"task":"Check types"}')).fields).toEqual(["task"]);
    const resumed = JSON.parse(cli(["session"], JSON.stringify({ cwd, hook_event_name: "SessionStart", source: "resume" })));
    expect(resumed.hookSpecificOutput.additionalContext).toContain("Check types");
    expect(cli(["logs"], logs)).toBe(reduceLog(logs)?.body);
    expect(JSON.parse(cli(["stats"]))).toMatchObject({ folds: 2, repeats: 126, queries: 1 });
    expect(JSON.parse(cli(["optimize", "off"]))).toEqual({ optimize: false });
    expect(cli(["logs"], logs)).toBe(logs);
    expect(JSON.parse(cli(["usage"]))).toEqual({ available: false });
    expect(JSON.parse(cli(["memo", "clear"])).fields).toEqual([]);
    await setOptimization(root, true);
    const path = join(state, (await readdir(state))[0]);
    await writeFile(path, "{");
    expect(cli(["result"], event)).toBe("");
    expect(cli(["logs"], logs)).toBe(logs);
    expect(await readFile(path, "utf8")).toBe("{");
  }, 45_000);
});
