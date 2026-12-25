import { describe, expect, it, vi } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import * as codec from "../optimize/logCodec.js";
import { packStatusStat } from "../optimize/compoundGit.js";
import { eligibleCommand, evaluateTool } from "../optimize/logs.js";

const event = (command: string, tool_response: unknown) => ({
  tool_name: "Bash", tool_input: { command }, tool_response,
});
const rows = (fn: (n: number) => string, count = 45) => Array.from({ length: count }, (_, i) => fn(i + 10)).join("");
const folder = "src/frontend/features/cart/components/items/item-";
const status = rows(n => " M " + folder + n + ".ts\n");
const stats = rows(n => " " + folder + n + ".ts | " + n + " +++-\n");
const suite = "retains all case names and durations in the result";
const tests = rows(n => " ✓ src/tests/subject-" + n + ".test.ts (" + n + " tests) " + (n * 2) + "ms\r\n" +
  (n % 15 ? "" : "   ✓ " + suite + " > first  527ms\n   ✓ " + suite + " > second  711ms\n")) +
  " ✓ src/tests/one.test.ts (1 test) 1ms\n";
const command = "pnpm -s typecheck && pnpm -s test";
const loop = 'set -e; for d in . public; do git -C "$d" status --short; git -C "$d" diff --stat; done';

async function check(cmd: string, text: string, response: unknown = { exit_code: 0, output: text }) {
  const result = await evaluateTool(event(cmd, response));
  if ("reason" in result) throw Error(cmd + " " + result.reason);
  expect(Buffer.from(codec.expandLog(result.body))).toEqual(Buffer.from(text));
  expect(result.after).toBe(countTokens(result.feedback));
  expect(result.before - result.after).toBeGreaterThanOrEqual(128);
  expect(result.after).toBeLessThanOrEqual(result.before * 0.8);
  return result;
}

describe("V3.7 completed command output", () => {
  it("preserves search hits, listing rows, Git status and diagnostic summaries in mixed commands", async () => {
    const hits = rows(n => folder + n + ".ts:21:9:const marker = 'a shared search result with punctuation';\r\n");
    const listing = rows(n => folder + n + ".ts\n");
    const unique = "src/special.ts:31:9:one different result\n";
    for (const [cmd, body] of [
      ["rg -n 'marker|different' src && ls -1 src", hits + unique + listing],
      ["grep -rn marker src;ls -la src", hits + unique + "total 4\n-rw-r--r-- 1 user group 22 item.ts"],
      ["git status -sb\nrg -n marker src", status + hits + unique],
      ["git status --short && ls -1 src", status + listing],
      ["pnpm test && rg -n marker src", tests + hits + unique],
    ]) {
      const result = await check(cmd, body, body);
      if (body.includes(unique)) expect(result.body).toContain(unique);
    }
    const cmd = "git -C app status --short && rg -n marker features && ls -1 excluded";
    const accepts = vi.fn(async (path: string) => path !== "excluded");
    expect(await evaluateTool(event(cmd, hits), accepts)).toEqual({ reason: "read_unverified" });
    expect(accepts.mock.calls).toEqual([["app"], ["features"], ["excluded"]]);
    expect(await evaluateTool(event(cmd, { exit_code: 1, stdout: hits }))).toEqual({ reason: "non_zero_exit" });
    expect(await evaluateTool(event(cmd, { exit_code: 0, stdout: hits, truncated: true }))).toEqual({ reason: "truncated" });
    for (const bad of ["rg foo src ; rm file", "rg -n marker src && ls ../other", "ls && rg --pre script foo src",
      "git status && rg foo .env", "git push && ls -l", "ls && git add . && git commit -m update",
      "rg foo src || ls", "ls && grep -n marker $DIR", "rg -n marker src; cat file.ts"]) {
      expect(eligibleCommand(bad), bad).toBe(false);
    }
  });

  it("keeps success details, slow descriptions, headers, git status and an unterminated footer", async () => {
    const footer = "\n Test Files  46 passed (46)\n Tests  1441 passed (1441)\n Duration  1.23s";
    const text = " RUN  v3.2.7 /work\n" + tests + footer;
    const packed = await check(command, text);
    expect(packed.body).toContain("src/tests/*.test.ts x46 file tests ms");
    expect(packed.body).toContain("✓one 1 1\n");
    expect(packed.body).toContain("second  711ms");
    expect(packed.body.endsWith(footer)).toBe(true);
    const mixed = text + "\n" + status;
    expect((await check("pnpm test && git status --short", mixed, mixed)).feedback).toContain("Exit not reported.");
    const header = "Exit code: 0\n" + text;
    await check("pnpm -s test", header, header);
  });

  it("preserves test failures, TypeScript errors and nonzero status", async () => {
    const failure = " FAIL src/tests/single.test.ts\nAssertionError: unexpected value\n Test Files  1 failed";
    const result = await check(command, tests + failure, { exitCode: 1, stdout: tests + failure });
    expect(result.feedback).toContain("Exit 1.");
    expect(result.body.endsWith(failure)).toBe(true);
    const errors = rows(n => "main.ts(" + n + ",7): error TS2322: Type 'string' is not assignable to type 'number'.\n");
    await check(command, errors, { exitCode: 2, stderr: errors });
    expect(await evaluateTool(event(command, { exitCode: 1, stdout: tests }))).toEqual({ reason: "non_zero_exit" });
  });

  it("recognizes Git sequences, loops and only exact unchanged patch context", async () => {
    const patch = rows(n => "@@ -" + n + ",4 +" + n + ",4 @@\n" +
      " const shared = originalContextWithAnUnambiguousLongName();\n anotherSharedLine();\n" +
      " const elements = shared.items.map((item, index) => renderListEntry(item, index, language));\n" +
      "-old" + n + "\n+new" + n + "\n", 18);
    const joined = status + "?? new.txt\n" + stats + "--- a/index.ts\n+++ b/index.ts\n" + patch;
    const packed = await check("git status --short;git diff --stat\ngit diff -- index.ts", joined);
    for (const literal of ["?? new.txt", "@@ -27,4 +27,4 @@", "-old22\n+new22"]) expect(packed.body).toContain(literal);
    await check("git diff", patch);
    await check("git diff --name-only", rows(n => folder + n + ".ts\n"));
    await check(loop, status + stats);
    const accepts = vi.fn(async (dir: string) => dir !== "public");
    expect(await evaluateTool(event(loop, { exit_code: 0, stdout: status }), accepts)).toEqual({ reason: "read_unverified" });
    expect(accepts.mock.calls).toEqual([["."], ["public"]]);
    expect(await evaluateTool(event("git status; git diff -- public", { exit_code: 0, stdout: status }), accepts))
      .toEqual({ reason: "read_unverified" });
  });

  it("pairs only matching, ordered status and full stat graphs", async () => {
    const names = ["README.md", "package.json", "assets/fixture-1.tsv", "src/app/cart.ts", "src/shared/adapter.ts",
      "app/feature/modules/entry.ts", "frontend/components/drawing/Button.ts", "app/feature/main.ts",
      "scripts/generate-fixture.sh", "scripts/validate-catalog.sh", "src/tests/orders/cart.test.ts",
      "src/tests/orders/final.test.ts", "src/tests/shared/format.test.ts", "src/tests/shared/refresh.test.ts"];
    const before = names.map(path => " M " + path + "\r\n").join("");
    const stat = names.map(path => " " + path.padEnd(39) + "|  3 ++-\r\n").join("");
    const text = before + stat + " 14 files changed, 28 insertions(+), 14 deletions(-)\n";
    const result = await check("git status --short; git diff --stat", text);
    expect(result.body).toContain('[NIX-IR status " M " + stat 39,3 x14]');
    for (const changed of [stat.replace("++-", "+-"), stat.replace("README", "CHANGE"), stat.replace(" 3 ", " 7 ")])
      expect(packStatusStat(before + changed)).toBeUndefined();
    expect(() => codec.expandLog(result.body.replace("x14", "x100"))).toThrow();
  });

  it("keeps commit subjects, modes, push refs and stream boundaries", async () => {
    const output = "[main abc1234] Update paths\n" + rows(n => " create mode 100644 " + folder + n + ".ts\n");
    const stderr = rows(n => "remote: Resolving deltas: " + n + "% (" + n + "/100)\n") +
      "To origin\n   4312acd..abc1234  main -> main\n";
    const cmd = 'git add . && git commit -m "Update paths" && git push origin main';
    const result = await check(cmd, output + "\n[stderr follows]\n" + stderr, { exit_code: 0, output, stderr });
    expect(result.feedback).toContain("[main abc1234] Update paths");
    expect(result.feedback).toContain("main -> main");
    expect(result.before).toBe(countTokens(output + stderr));
    await check("git push", stderr, { exit_code: 0, stderr });
    expect(await evaluateTool(event(cmd, { exit_code: 0, output, stderr: "unknown" }))).toEqual({ reason: "unsafe_output" });
  });

  it("packs varying build paths, sizes, gzip sizes and package timings", async () => {
    const paths = rows(n => "dist/assets/features/payment/compiled-chunk-" + n + ".js  " + n + ".11 kB │ gzip: " + n + ".22 kB\n");
    const packages = rows(n => "packages/features/payment/checkout-" + n + " build: Done in " + n + "ms\n");
    await check("pnpm -s build && pnpm -r build", paths + packages + "✓ built in 6.17s");
  });

  it("rejects ambiguous output, raw forms, unrecognized stages, expansion and invalid markers", async () => {
    for (const cmd of ["pnpm test; rm file", "git status; cat file.ts", "git diff --raw; git status",
      "git status || git diff", "git diff | head", "git status &&", "pnpm test --raw", "pnpm test > out", "pnpm test; python3 tool.py",
      "git status; git -C ../outside diff", 'git -C "$HOME" status', 'git commit -m "$(pwd)"', "git push --token x",
      "for d in . src; do git -C $x status; done", "set -e; git diff; eval tool", "git add . && git push"]) {
      expect(eligibleCommand(cmd), cmd).toBe(false);
    }
    const ok = { exit_code: 0, output: tests };
    expect(await evaluateTool({ ...event(command, ok), tool_input: { command, max_output_tokens: 12 } }))
      .toEqual({ reason: "truncated" });
    for (const [r, reason] of [[{ ...ok, stdout: tests + "extra" }, "conflicting_output_fields"],
      [{ ...ok, truncated: true }, "truncated"], [{ ...ok, session_id: 123 }, "unsafe_output"],
      [{ ...ok, output: tests + "api_key=example" }, "sensitive_detected"], [tests + "Exit code: 0", "parse_error"],
      [{ ...ok, output: tests + "Output truncated" }, "truncated"], [{ ...ok, output: tests + "[NIX-IR ✓ " }, "unsafe_output"],
    ] as const) expect(await evaluateTool(event(command, r))).toEqual({ reason });
    expect(() => codec.expandLog("[NIX-IR Vitest ✓ src/*.test.ts x4 file tests ms]\n✓one 1 1\n")).toThrow();
    expect(() => codec.expandLog('[NIX-IR ✓ "bad" x9]\n')).toThrow();
    const spy = vi.spyOn(codec, "expandLog").mockReturnValue(tests.slice(1));
    try { expect(await evaluateTool(event(command, ok))).toEqual({ reason: "roundtrip_mismatch" }); }
    finally { spy.mockRestore(); }
  });
});
