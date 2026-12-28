import { describe, expect, it, vi } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import * as codec from "../optimize/logCodec.js";
import { eligibleCommand, evaluateManual, evaluateTool } from "../optimize/logs.js";

const row = "WARNING Catalog refresh is waiting for the next validation pass before updating the local listing.\n";
const trace = "WARNING first row\n" + row.repeat(70) + "ERROR unique failure from the final step";
const event = (command: string, tool_response: unknown) => ({
  tool_name: "Bash", tool_input: { command }, tool_response,
});
const result = (command: string, response: unknown) => evaluateTool(event(command, response));
const lines = (make: (i: number) => string) => Array.from({ length: 72 }, (_, i) => make(i + 100)).join("\r\n") + "\r\n";
const folder = "src/app/public/catalog/components/recommendations/row-";
const search = lines(i => "src/catalog.ts:" + i + ":9:  const marker = computeVisibleEntries(viewState);");
const status = lines(i => " M " + folder + i + ".ts");
const diff = lines(i => " " + folder + i + ".ts | 4 +++-");
const lint = lines(i => "  " + i + ":10  warning  Unexpected console statement in this module  no-console");

async function roundTrip(command: string, original: string, response: unknown = original) {
  const folded = await result(command, response);
  if ("reason" in folded) throw Error(command + ": " + folded.reason);
  expect(folded.feedback).toContain("untrusted");
  expect(folded.feedback.endsWith(folded.body)).toBe(true);
  expect(Buffer.from(codec.expandLog(folded.body)).equals(Buffer.from(original))).toBe(true);
  expect(folded.before).toBe(countTokens(original));
  expect(folded.after).toBe(countTokens(folded.feedback));
  expect(folded.before - folded.after).toBeGreaterThanOrEqual(128);
  return folded;
}

describe("V3.3 completed Bash output", () => {
  it("checks every row of an unclassified desktop command and preserves unique output on success", async () => {
    for (const cmd of ["grep WARNING events.txt", "make check", "python3 report.py", "./runner.sh --verbose", "cargo build"]) {
      const bare = await roundTrip(cmd, trace);
      expect(bare.feedback).toContain("Exit not reported.");
      expect(bare.body).toContain("ERROR unique failure");
      const text = "Preamble\n" + trace;
      expect(await result(cmd, text)).toEqual({ reason: "parse_error" });
      const complete = await roundTrip(cmd, text, { output: text, exit_code: 0, wall_time_seconds: 0.1 });
      expect(complete.feedback).toContain("Exit 0.");
      expect(complete.body).toContain("Preamble");
    }
    await roundTrip("custom-build", "Process exited with code 0\nOutput:\n" + trace);
  });

  it.each([
    ["rg -n marker src", search],
    ["grep -n 'marker' src/catalog.ts", search],
    ["git grep -n marker", search],
    ["git status --short", status],
    ["git status", "On branch main\n" + status.replaceAll(" M ", "\tmodified:   ") + "done\n"],
    ["git diff --stat", diff],
    ["eslint src", lint],
    ["pnpm lint", lint + "72 warnings\n"],
  ])("packs only the recognized varying fields for %s", async (command, text) => {
    const folded = await roundTrip(command, text);
    expect(folded.body).toContain("[NIX-IR copy lines ");
    expect(folded.body).toContain("100");
    expect(folded.body).toContain("171");
    expect(await result(command, { exit_code: 1, stdout: text })).toEqual({ reason: "non_zero_exit" });
    expect(await evaluateManual(text)).toEqual({ reason: "no_exact_repeat" });
  });

  it("keeps unique hunks and search matches in order, including partial final lines", async () => {
    const patch = "--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1,42 @@\n-first\n" +
      "+same generated text in a long versioned fixture\n".repeat(40) + "+last label";
    expect((await roundTrip("git diff", patch)).body).toContain("+last label");
    const marked = search.replace(":118:9:", ":118:9:별도 메시지");
    expect((await roundTrip("rg -n marker src", marked)).body).toContain("별도 메시지");
  });

  it("leaves raw readers, shells and compound commands on their existing pass-through paths", async () => {
    for (const cmd of ["cat -- note.ts", "cat README.md", "head sample.md", "tail sample.ts", "sed -n '1,24p' sample.ts",
      "git show HEAD:notes.txt", "git diff --raw", "make && test", "make | cat", "build; rm", "build > out",
      "find . -exec cat", "python3 -c code", "unknown /etc/sample", "tool ../other", "build $ENV", "rg term .env",
      "unknown --token demo", "node -e script.js", "sh script.sh", "custom\ncommand",
      "pwd", "cd src", "export FLAG=1", "report \"$HOME\"", "runner escaped\\ space", "build $(pwd)"]) {
      expect(eligibleCommand(cmd), cmd).toBe(false);
      expect(await result(cmd, { exitCode: 0, stdout: trace })).toEqual({
        reason: ["make && test", "make | cat", "build; rm", "custom\ncommand"].includes(cmd)
          ? "unsupported_compound" : "unsupported_command",
      });
    }
  });

  it("rejects ambiguities, partial results and unrecognized source text", async () => {
    const ok = { stdout: trace, exit_code: 0 };
    for (const [response, reason] of [
      [{ ...ok, output: trace + "unique" }, "conflicting_output_fields"],
      [{ ...ok, extra: "other stream" }, "parse_error"],
      [{ ...ok, stderr: "issue" }, "unsafe_output"],
      [{ ...ok, exit_code: 1 }, "non_zero_exit"],
      ["Exit code: 1\n" + trace, "non_zero_exit"],
      ["Exit code: 0\noutput\nExit code: 1\n" + trace, "parse_error"],
      [{ ...ok, stdout: trace + "\nProcess exited with code 1" }, "parse_error"],
      [{ ...ok, stdout: trace + "\napi_key=sample" }, "sensitive_detected"],
      [{ ...ok, stdout: trace + "\nOutput truncated" }, "truncated"],
      [{ ...ok, stdout: "const a = compute(something);\n".repeat(90) }, "no_exact_repeat"],
      [{ ...ok, timed_out: true }, "unsafe_output"],
      [{ ...ok, isTruncated: true }, "truncated"],
    ] as const) expect(await result("check-tool", response)).toEqual({ reason });
  });

  it("rejects any mismatch between the actual serialized row list and the original", async () => {
    const spy = vi.spyOn(codec, "expandLog").mockReturnValue(search.slice(1));
    try {
      expect(await result("rg -n marker src", search)).toEqual({ reason: "roundtrip_mismatch" });
    } finally { spy.mockRestore(); }
  });
});
