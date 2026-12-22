import { describe, expect, it } from "vitest";
import { expandLog, isDiagnosticLine, packLog } from "../optimize/logCodec.js";

function roundTrip(text: string) {
  const result = packLog(text)!;
  expect(result).toBeDefined();
  expect(result.repeats).toBeGreaterThan(0);
  expect(result.body.length).toBeLessThan(text.length);
  expect(Buffer.from(expandLog(result.body)).equals(Buffer.from(text))).toBe(true);
  expect(packLog(result.body)).toBeUndefined();
  return result.body;
}

const samples = [
  "2026-01-15T08:20:XX.010Z ERROR checkout failed",
  "[12:20:XX] ERROR checkout failed",
  "ERROR clock 12:20:XX.123 checkout failed",
  "ERROR src/cart.ts:XX checkout failed",
  "ERROR src/checkout.ts:1XX:8 checkout failed",
  "ERROR /tmp/test-XX/build.js checkout failed",
  "ERROR /private/var/folders/ab/cache/T/job-XX/build.js checkout failed",
  "ERROR requestId=order-XX checkout failed",
  "WARN req_id: 'server-XX' checkout failed",
  "ERROR a20ebfc8-cfad-4bec-8fab-fca21473d3XX checkout failed",
  "ERROR hash=00ab34cd010203XX checkout failed",
  "TRACE 00ab34cd010203XX checkout failed",
  "main.ts(XX,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  "src/🍎.ts:XX:3 - error TS2304: Cannot find name '총액'.",
  "# ERROR 12:20:XX 검증 실패 🍎 /tmp/dirXX/cart.ts:XX:3 request_id=order-XX",
];

describe("portable diagnostic blocks", () => {
  it.each(samples)("keeps ordered endpoints and recovers all variation in %s", sample => {
    const rows = Array.from({ length: 50 }, (_, i) => sample.replaceAll("XX", String(i).padStart(2, "0")) + "\r\n");
    expect(isDiagnosticLine(rows[0])).toBe(true);
    const body = roundTrip(rows.join(""));
    expect(body.startsWith(rows[0])).toBe(true);
    expect(body.endsWith(rows[49])).toBe(true);
  });

  it("preserves every distinct compiler error, mixed endings and a final unterminated line", () => {
    const line = (n: number) => "main.ts(" + n + ",8): error TS2322: Type 'string' is not assignable to type 'number'.\n";
    const unique = "main.ts(26,8): error TS2304: Cannot find name 'invoiceTotal'.\r\n";
    const text = Array.from({ length: 50 }, (_, i) => i === 25 ? unique : line(i + 1)).join("") + "build failed";
    const body = roundTrip(text);
    expect(body).toContain(unique);
    expect(body).toContain("copy lines 27-27");
    expect(body.endsWith("build failed")).toBe(true);
  });

  it("groups stack occurrences and preserves distinct errors and endpoint locations", () => {
    const stack = (i: number) => "TypeError: Cart item is missing\n" +
      "    at checkout (/work/src/index.ts:" + i + ":6)\r\n" +
      "    at process (/work/node_modules/checkout/index.js:88:4)\n" +
      "    at run (node:internal/modules/cjs/loader:821:3)\n";
    const unique = "RangeError: Quantity 923 not allowed\n    at parse (/work/src/input.ts:94:6)\n";
    const series = Array.from({ length: 10 }, (_, i) => stack(i)).join("");
    const body = roundTrip(series + unique + stack(11).repeat(20));
    for (const item of [stack(0), stack(9), unique, stack(11)]) expect(body).toContain(item);
    expect(body).toContain("copy lines 1-4 x8");
    expect(body).toContain("copy lines 43-46 x19");
  });

  it("shares exact dependency frames across different application errors without hiding users' frames", () => {
    const dep = "    at parse (/node_modules/parse/index.js:44:7)\n    at run (node:internal/modules/cjs/loader:821:3)\n";
    const stacks = Array.from({ length: 14 }, (_, i) =>
      "Error: failure " + i + "\n    at checkout (/src/step" + i + ".ts:34:2)\n");
    const body = roundTrip(stacks.map(entry => entry + dep).join(""));
    for (const stack of stacks) expect(body).toContain(stack);
    expect(body).toContain(dep);
    roundTrip(dep.repeat(12));
  });

  it("does not reinterpret arbitrary text, different statuses, changing TS codes, or embedded marker syntax", () => {
    for (const input of ["Exit code: 1", "extra output", "const x = 3;", "at home"]) {
      expect(isDiagnosticLine(input)).toBe(false);
      expect(packLog((input + "\n").repeat(20))).toBeUndefined();
    }
    const log = (name: string) => Array.from({ length: 20 }, (_, n) => "ERROR " + name + n + " invalid status\n").join("");
    for (const name of ["ERR:", "HTTP:", "TS", "invoice "]) expect(packLog(log(name))).toBeUndefined();
    for (const marker of ["[NIX-IR repeat ", "[NIX-IR copy ", "\0"]) {
      expect(packLog(marker + "\n" + samples[0].repeat(20))).toBeUndefined();
    }
  });

  it("rejects forged or out-of-bounds references and expansion bombs", () => {
    const prefix = "ERROR operation failed while applying field\n";
    for (const syntax of [
      "repeat previous line; 999999 total, source lines 1-999999",
      "repeat previous line; 4 total, source lines 1-40",
      "copy lines 2-2 x3", "copy lines 2-1 x10", "copy lines 1-1 x0", "copy lines 1-1 x9999",
      "copy lines 1-1 x2 | @0 ERROR -> one", "copy lines 1-1 x1 | @0 wrong -> new",
      "copy lines 1-1 x1 | @0 ERROR -> INFO | @2 R -> x", "copy lines 1-1 x1 | @999999 R -> x",
      "unknown",
    ]) expect(() => expandLog(prefix + "[NIX-IR " + syntax + "]\n")).toThrow();
    expect(() => expandLog("[NIX-IR copy lines 1-1 x1]\n")).toThrow();
    expect(() => expandLog("x".repeat(196609))).toThrow();
  });
});
