import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runChecks } from "../optimize/runChecks.js";

let cwd: string;
const path = (name: string) => join(cwd, name);
const put = (name: string, content: string) => writeFileSync(path(name), content);
const run = (checks: string[], files?: string[]) => runChecks(cwd, { checks, ...(files && { files }) });
const selected = "src/example.test.ts";
const scripts = { typecheck: "tsc --noEmit", build: "tsc", test: "vitest run --dir src", "plugin:verify": "node verify.js" };
const report = [
  " RUN  v3.2.7 project", "", " ✓ src/example.test.ts (2 tests) 42ms", "",
  " Test Files  1 passed (1)", "      Tests  2 passed (2)", "   Start at  01:01:01",
  "   Duration  927ms (transform 10ms, setup 0ms, collect 100ms, tests 42ms, environment 0ms, prepare 10ms)",
].join("\n");

// Fixture executable records the actual arguments and can simulate runner
// failures without touching a real installation or invoking package scripts.
function runner(source: string) {
  writeFileSync(path("pnpm"), "#!" + process.execPath + "\n" +
    'const fs=require("node:fs"), args=process.argv.slice(2);\n' +
    'fs.appendFileSync("calls.log", JSON.stringify(args)+"\\n");\n' + source, { mode: 0o700 });
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "nix-checks-")));
  mkdirSync(path("src"));
  put(".gitignore", "*.log\n");
  put("package.json", JSON.stringify({ scripts }));
  put("src/code.ts", "const n = 1;\n");
  put(selected, "test();\n");
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd, stdio: "ignore", env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "--quiet", "--template=");
  git("add", "--", "src/code.ts", "package.json"); // The new test file is still untracked.
  vi.stubEnv("PATH", cwd);
  runner('if (args[2] === "test") console.log(' + JSON.stringify(report) + '); else console.log("private success log");');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

it("runs the fixed commands in order and only sends filters to the test script", async () => {
  const batch = await run(["diff", "types", "test", "build"], [selected]);
  expect(batch.ok).toBe(true);
  expect(batch.results.map(r => r.id)).toEqual(["diff", "types", "test", "build"]);
  for (const row of batch.results) {
    expect(row).toMatchObject({ ok: true, exit: 0, bytes: expect.any(Number), ms: expect.any(Number) });
    expect(row.digest).toMatch(/^[a-f0-9]{16}$/u);
  }
  expect(batch.results[2]).toMatchObject({ files: 1, passed: 2 });
  expect(JSON.stringify(batch)).not.toMatch(/private success log|src\/example|RUN  v/);
  expect((await run(["test", "verify"])).ok).toBe(true);
  expect(readFileSync(path("calls.log"), "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["-s", "run", "typecheck"], ["-s", "run", "test", selected], ["-s", "run", "build"],
    ["-s", "run", "test"], ["-s", "run", "plugin:verify"],
  ]);
});

it("rejects invalid batches, unexpected options and unsafe test arguments before running any command", async () => {
  for (const request of [
    null, {}, { checks: "test" }, { checks: [] }, { checks: ["test", "test"] },
    { checks: ["diff", "types", "test", "verify", "build"] }, { checks: ["run", "test"] },
    { checks: ["test"], args: ["--watch"] }, { checks: ["types"], files: [selected] },
    { checks: ["test"], files: [] }, { checks: ["test"], files: [selected, selected] },
    ...["--help.test.ts", "../x.test.ts", "/x.test.ts", "x.ts", "*.test.ts", "a;id.test.ts",
      "src/.env.test.ts", "src/secret.test.ts", "a\nb.test.ts"].map(file => ({ checks: ["test"], files: [file] })),
  ]) expect(await runChecks(cwd, request)).toEqual({ ok: false, error: "invalid_request", results: [] });
  expect(existsSync(path("calls.log"))).toBe(false);
});

it("requires a real checkout root, regular local tests and all requested package scripts", async () => {
  expect((await runChecks(path("src"), { checks: ["diff"] })).ok).toBe(false);
  expect((await run(["test"], ["missing.test.ts"])).ok).toBe(false);
  symlinkSync(path(selected), path("link.test.ts"));
  expect((await run(["test"], ["link.test.ts"])).ok).toBe(false);
  put("package.json", JSON.stringify({ scripts: { test: "vitest run || true" } }));
  expect(await run(["test", "build"])).toMatchObject({ ok: false, error: "missing_script", results: [] });
  expect(await run(["test"], [selected])).toMatchObject({ ok: false, error: "unsupported_filter" });
  expect(existsSync(path("calls.log"))).toBe(false);
});

it("does not accept a zero exit from a partial, inconsistent or unrelated Vitest report", async () => {
  for (const body of ["", report.replace("2 passed", "3 passed"), report.replace(selected, "other.test.ts")]) {
    runner("console.log(" + JSON.stringify(body) + ");");
    expect(await run(["test"], [selected])).toMatchObject({
      ok: false, results: [{ ok: false, exit: 0, error: "unverified_tests" }],
    });
  }
});

it("preserves git's actual failure and distinct bounded TS errors while continuing independent checks", async () => {
  put("src/code.ts", "const changed = 1;   \n");
  runner('if (args[2] === "typecheck") { for(let i=0; i<24; i++) console.error("code.ts(1,1): error TS2322: "+(i%12)); process.exitCode=2; }');
  const batch = await run(["diff", "types", "build"]);
  expect(batch.ok).toBe(false);
  expect(batch.results[0]).toMatchObject({ ok: false, details: ["src/code.ts:1: trailing whitespace."] });
  expect(batch.results[1]).toMatchObject({ ok: false, exit: 2, truncated: true });
  expect(batch.results[1].details).toHaveLength(8);
  expect(new Set(batch.results[1].details).size).toBe(8);
  expect(batch.results[2].ok).toBe(true);
  expect(JSON.stringify(batch)).not.toContain("const changed");
});

it("withholds unsafe output in either stream and fails closed on overflow", async () => {
  runner('console.error("Error: failed"); console.log("password=example"); process.exitCode=7;');
  const failed = await run(["verify"]);
  expect(failed).toMatchObject({ ok: false, results: [{ exit: 7, withheld: true }] });
  expect(JSON.stringify(failed)).not.toMatch(/password|example|Error: failed/);
  runner('console.log("large".repeat(50000));');
  expect(await run(["build", "types"])).toMatchObject({
    ok: false, error: "output_limit", results: [{ ok: false, truncated: true }],
  });
});

it("invalidates the batch when a previously existing input changes, even after an exit of zero", async () => {
  for (const name of ["src/code.ts", selected, "package.json"]) {
    runner('fs.appendFileSync(' + JSON.stringify(name) + ', " ");');
    expect(await run(["types", "build"])).toMatchObject({
      ok: false, error: "inputs_changed", results: [{ id: "types", exit: 0 }],
    });
  }
});

it("reports a missing executable without returning process paths", async () => {
  rmSync(path("pnpm"));
  const failed = await run(["types"]);
  expect(failed).toMatchObject({ ok: false, results: [{ error: "spawn_failed", exit: null }] });
  expect(JSON.stringify(failed)).not.toContain(cwd);
});

it("cancels the process group on interrupt or timeout and always removes signal handlers", async () => {
  runner("setTimeout(() => {}, 30000);");
  const original = process.listeners("SIGINT");
  const kill = vi.spyOn(process, "kill");
  const running = run(["types", "build"]);
  process.listeners("SIGINT").find(fn => !original.includes(fn))!("SIGINT");
  expect(await running).toMatchObject({ ok: false, error: "cancelled", results: [{ ok: false, error: "cancelled" }] });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const hung = run(["types", "build"]);
  vi.advanceTimersByTime(120000);
  expect(await hung).toMatchObject({ ok: false, error: "timeout", results: [{ ok: false, error: "timeout" }] });
  expect(process.listeners("SIGINT")).toEqual(original);
  expect(kill.mock.calls.filter(([pid, sig]) => pid < 0 && sig === "SIGKILL")).toHaveLength(2);
});
