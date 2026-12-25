import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { coverage } from "../optimize/coverage.js";
import { lifecycle, submitted, syncModel } from "../optimize/hooks.js";
import { active, dashboard, initializeLive, pendingUsage, Project, projectDigest, turnKey } from "../optimize/project.js";
import { VERSION } from "../version.js";

const session = randomUUID();
const key = (turn_id: string) => turnKey({ session_id: session, turn_id })!;
const marker = "[NIX-IR verify]";
const output = Array.from({ length: 96 }, (_, i) => "Private example line number " + i + "\n").join("");
let root: string, cwd: string, profile: string, project: Project;
const submit = (turn_id: string, prompt = marker + " 확인", extra = {}) => submitted(root, {
  hook_event_name: "UserPromptSubmit", session_id: session, turn_id, cwd, prompt, ...extra,
});
const cat = (turn_id: string) => lifecycle(root, "result", {
  hook_event_name: "PostToolUse", session_id: session, turn_id, cwd, tool_name: "Bash",
  tool_input: { command: "cat example.txt" }, tool_response: output,
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-test-hooks-")));
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("CODEX_THREAD_ID", session);
  vi.stubEnv("NIX_IR_V3", "1");
  cwd = join(root, "workspace");
  await mkdir(cwd);
  await writeFile(join(cwd, "example.txt"), output);
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  await initializeLive(root);
  const binding = (await active(root, cwd))!;
  profile = join(root, ".live-v312", projectDigest(binding) + ".json");
  project = new Project(root, binding);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("isolates verification reads, assistance, hook stamps and daily counters from production", async () => {
  await submit("live", "Check changes");
  await cat("live");
  const paths = [profile, profile + ".submit", profile + ".post"];
  const snapshot = () => Promise.all(paths.map(p => readFile(p)));
  const before = await snapshot();
  await submit("probe");
  const ref = { session, fingerprint: "a".repeat(64), cost: 10 };
  expect(await project.supply(key("probe"), 1, 0, 100, ref)).toBe("full");
  expect(await cat("probe")).toBeUndefined();
  expect((await cat("probe"))?.decision).toBe("block");
  await project.rememberModel(key("probe"), { input: 90, cached: 20, uncached: 70, output: 10, total: 100, at: Date.now() });
  expect(await snapshot()).toEqual(before);
  const test = await readFile(profile + ".verify", "utf8");
  expect((await stat(profile + ".verify")).mode & 0o777).toBe(0o600);
  for (const raw of [cwd, session, "probe", "example.txt", marker, "Private example"]) expect(test).not.toContain(raw);
  expect(await dashboard(root)).toMatchObject({ projects: 1, folds: 0, saved: 0 });
  const stats = await project.stats();
  expect(stats).toMatchObject({ commands: 1, folds: 0, verificationHooks: {
    commands: 2, duplicate: { folds: 1 }, assistance: { requests: 1 }, matched: { turns: 1, total: 100 },
  } });
  expect(stats.assistance).toBeUndefined();
  expect(Object.values(stats.daily)[0].auto.commands).toBe(1);
  expect((await cat("live"))?.decision).toBe("block");
  await submit("next", "Next change");
  expect(await project.supply(key("next"), 1, 0, 100, ref)).toBe("full");
  expect(await cat("next")).toBeUndefined();
  expect(await submit("stats", "NIX-IR 통계")).toContain("검증 전용 (프로젝트 집계 제외) · 도구 2건");
});

it("keeps verification rereads out of live context limits, including after session compaction", async () => {
  for (const turn of ["one", "two", "three"]) {
    await submit(turn);
    await project.supply(key(turn), 1, 0, 100, { session, fingerprint: key(turn), cost: 10 },
      { group: "code", lookup: 800, targets: [join(cwd, "example.txt")] });
    await cat(turn);
    await project.rememberModel(key(turn), { input: 90, cached: 20, uncached: 70, output: 10, total: 100, at: Date.now() });
  }
  await submit("test-next");
  await submit("live", "Next change");
  expect(await project.supplementLimit("code", 800, key("test-next"))).toBe(128);
  expect(await project.supplementLimit("code", 800, key("live"))).toBe(256);
  await cat("test-next");
  await lifecycle(root, "session", { cwd, session_id: session, hook_event_name: "SessionStart", source: "compact" });
  expect(await cat("test-next")).toBeUndefined();
  expect(await project.supplementLimit("code", 800, key("test-next"))).toBe(256);
});

it("recognizes only a standalone marker at the absolute start and preserves denials across follow-ups", async () => {
  await submit("plan", marker, { permission_mode: "plan" });
  await submit("child", marker, { agent_id: "other" });
  expect((await pendingUsage(root)).size).toBe(0);
  for (const prompt of [" " + marker, marker + "suffix", "Explain " + marker]) {
    await submit(prompt, prompt);
    await cat(prompt);
  }
  expect(await project.stats()).not.toHaveProperty("verificationHooks");
  await submit("probe", marker + "\nCheck this.");
  await submit("probe", "Show raw output");
  await submit("probe", marker);
  expect(await cat("probe")).toBeUndefined();
  expect(await coverage(root, cwd)).toMatchObject({
    production: { auto: { commands: 3 } },
    verificationHooks: { hooks: { denied: 1, submitted: 1 }, auto: { reasons: { raw_requested: 1 } } },
  });
});

it("settles only verified model usage once and excludes it from current thread coverage", async () => {
  const turn_id = "probe";
  await submit(turn_id);
  await cat(turn_id);
  expect((await pendingUsage(root)).has(key(turn_id))).toBe(true);
  const timestamp = new Date().toISOString(), day = timestamp.slice(0, 10);
  const dir = join(root, "sessions", ...day.split("-"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const row = (type: string, payload: object) => JSON.stringify({ timestamp, type, payload }) + "\n";
  const unit = { input_tokens: 90, cached_input_tokens: 70, output_tokens: 10, total_tokens: 100 };
  await writeFile(join(dir, "rollout-" + day + "T00-00-00-" + session + ".jsonl"),
    row("session_meta", { id: session, session_id: session, thread_source: "user", cwd }) +
    row("event_msg", { type: "task_started", turn_id }) + row("turn_context", { cwd, turn_id }) +
    row("token_usage_record", { session_id: session, thread_id: session, turn_id, response_id: "r",
      usage: unit, turn_token_usage: unit, thread_token_usage: unit }) +
    row("event_msg", { type: "task_complete", turn_id }), { mode: 0o600 });
  await Promise.all([syncModel(root, cwd, session), syncModel(root, cwd, session)]);
  expect((await pendingUsage(root)).size).toBe(0);
  expect(await dashboard(root)).toMatchObject({ projects: 0 });
  expect(await coverage(root, cwd)).toMatchObject({
    production: null, hooks: null, observed: { submit: null, post: null },
    verificationHooks: { hooks: { settled: 1 }, matched: { total: 100, turns: 1, saved: 0 },
      observed: { submit: { version: VERSION }, post: { version: VERSION } } },
    currentThread: { latest: { receipt: "verification" }, completed: {
      measured: 0, primaryTokens: null, unconfirmed: 0, verificationTurns: 1,
    } },
  });
});
