import { describe, expect, it } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { observeInspection } from "../optimize/readOnlyOutput.js";
import { packSearchRows, restoreSearchRows } from "../optimize/searchRows.js";

const file = "src/modules/checkout/services/calculateDiscountForCustomer.ts";
const second = "./src/주문 처리/자료.ts";
const rows = (path: string, count: number, first = 1) => Array.from({ length: count }, (_, i) =>
  path + ":" + (first + i) + ":4:const price" + i + " = " + (110 + i) + ";\r\n").join("");
const sample = rows(file, 20) + "index.ts:11:note: \t \n" + rows(second, 12) + rows(file, 6, 101).trimEnd();
const prefix = "Chunk ID: A123\nProcess exited with code 0\nOriginal token count: " + countTokens(sample) + "\nOutput:\n";

async function observed(tool_response: string) {
  const value = await observeInspection({ cwd: "/workspace", tool_name: "Bash",
    tool_input: { command: "rg -n price src index.ts" }, tool_response }, async () => true);
  if (!value || "reason" in value) throw Error("Expected a screened search");
  return value;
}

describe("first-pass numbered search grouping", () => {
  it("saves tokens on unique matches, retaining the host header, mixed newlines and original order", async () => {
    const result = await packSearchRows(await observed(prefix + sample));
    if (!result) throw Error("Expected a compact first result");
    expect(result.feedback.startsWith(prefix)).toBe(true);
    expect(result.before).toBe(countTokens(prefix + sample));
    expect(result.after).toBe(countTokens(result.feedback));
    expect(result.before - result.after).toBeGreaterThanOrEqual(128);
    expect(result.after * 5).toBeLessThanOrEqual(result.before * 4);
    expect(result.feedback).toContain("index.ts:11:note: \t \n");
    expect(result.feedback).toContain("106:4:const price5 = 115;");
    expect(Buffer.from(restoreSearchRows(result.feedback))).toEqual(Buffer.from(prefix + sample));
  });

  it("passes through ambiguous or uneconomical results", async () => {
    const input = await observed(sample);
    for (const text of [
      rows(file, 4), rows("a.ts", 20), rows(file, 500),
      sample + "\nwarning: hidden files omitted\n", sample + "\n--\n",
      sample.replace(file, "../lib.ts"), sample.replace(file, "src/private/data.ts"),
      sample.replace("price0", "password"), sample.replace("price", "[NIX-IR fake]"),
      sample.replace("price", "\x1b[32mprice"), sample.replace(":1:", "-1-"),
    ]) expect(await packSearchRows({ ...input, text })).toBeUndefined();
    expect(await packSearchRows({ ...input, parts: [] })).toBeUndefined();
  });

  it("refuses truncated, overlapping and invalid prefix markers on decode", async () => {
    const packed = await packSearchRows(await observed(sample));
    if (!packed) throw Error("Expected a compact first result");
    for (const broken of [
      packed.feedback.replace("x20]", "x21]"),
      packed.feedback.replace("x20]", "x1]"),
      packed.feedback.replace(file, "../index.ts"),
      packed.feedback.replace("1:4:", "[NIX-IR prefix "),
      packed.feedback.replace("x6]", "x9999]"),
      packed.feedback.repeat(50),
    ]) expect(() => restoreSearchRows(broken)).toThrow();
  });
});
