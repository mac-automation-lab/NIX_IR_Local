import { performance } from "node:perf_hooks";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { checkBatch } from "../optimize/checkBatch.js";

const input = (path: string, source: string, diff = "") => ({ path, source, diff });

describe("in-memory batch diagnostics", () => {
  it("checks calls across explicitly supplied TS files and uses the latest source on each invocation", async () => {
    const api = input("src/shared.ts", "export function pair(a: number, b: string) { return a + b; }");
    const consumer = input("src/ui/main.ts", 'import { pair } from "../shared.js";\npair(1);\npair(2, 3);');
    const result = await checkBatch([api, consumer]);
    expect(result.partial).toBe(true);
    expect(result.scope).toContain("without project config, libraries or external types");
    expect(result.files[0]).toMatchObject({ syntax: "ok", semantic: "ok", errors: 0 });
    expect(result.files[1]).toMatchObject({
      syntax: "ok", semantic: "error", errors: 2,
      diagnostics: [{ line: 2, column: 1, code: 2554 }, { line: 3, column: 9, code: 2345 }],
    });
    api.source = "export function pair(a: number, b = 0) { return a + b; }";
    expect((await checkBatch([consumer, api])).files[0]).toMatchObject({ semantic: "ok", errors: 0 });
  });

  it("never consults the compiler system for imports, references or libraries and retains unresolved errors", async () => {
    const source = [
      '/// <reference path="./src/optimize/focus.ts" />',
      '/// <reference types="node" />',
      '/// <reference lib="es2022" />',
      'import "./src/optimize/focus.js";',
      'import "typescript";',
      'import "https://example.invalid/module.ts";',
      'const value: number = "sensitive excerpt";',
      'throw "source must never execute";',
    ].join("\n");
    const methods = ["fileExists", "directoryExists", "readFile", "readDirectory", "getDirectories", "writeFile"] as const;
    const spies = methods.map(method => vi.spyOn(ts.sys, method).mockImplementation(() => { throw Error(method); }));
    try {
      const result = await checkBatch([input("main.ts", source)]);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(result.files[0]).toMatchObject({
        semantic: "error", errors: 4,
        diagnostics: [{ code: 2307 }, { code: 2307 }, { code: 2307 }, { code: 2322 }],
      });
      expect(JSON.stringify(result)).not.toMatch(/sensitive excerpt|focus|typescript|example.invalid|never execute/u);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("never treats a path outside the virtual root as an in-batch import", async () => {
    const { files } = await checkBatch([
      input("main.ts", 'import "../api.js";'), input("api.ts", "export const n = 1;"),
    ]);
    expect(files[0]).toMatchObject({ semantic: "error", diagnostics: [{ code: 2307 }] });
  });

  it("counts additions and deletions only in hunks and reports unsupported or skipped checks", async () => {
    const diff = [
      "--- index", "+++ worktree", "@@ -1,2 +1,3 @@", "--- old", "+++ new", "+new again", " unchanged",
      "@@ -7 +8 @@", "-last", "+next", "\\ No newline at end of file", "",
    ].join("\n");
    const { files } = await checkBatch([
      input("app.css", "body {}", diff), input("bad.js", "const x = ;"),
      input("bad.ts", "const x = ;"), input("disabled.ts", "// @ts-nocheck\nconst x: number = false;"),
    ]);
    expect(files[0]).toEqual({ path: "app.css", added: 3, removed: 2, hunks: 2, syntax: "unsupported", semantic: "unsupported" });
    expect(files[1]).toMatchObject({ syntax: "error", semantic: "unsupported", diagnostics: [{ line: 1, column: 11, code: 1109 }] });
    expect(files[2]).toMatchObject({ syntax: "error", semantic: "skipped", skip: "syntax", errors: 1 });
    expect(files[3]).toMatchObject({ syntax: "ok", semantic: "skipped", skip: "ts-nocheck" });
    expect(JSON.stringify(files)).not.toContain("new again");
  });

  it("caps locations with a count of all omitted errors and never marks a size-limited check clean", async () => {
    const source = Array.from({ length: 30 }, (_, i) => `const value${i}: number = false;`).join("\n");
    const { files } = await checkBatch([input("many.ts", source)]);
    expect(files[0]).toMatchObject({ semantic: "error", errors: 30, omitted: 18 });
    expect("diagnostics" in files[0] && files[0].diagnostics).toHaveLength(12);
    const large = [input("a.ts", " ".repeat(100_000)), input("b.ts", " ".repeat(100_000))];
    for (const file of (await checkBatch(large)).files)
      expect(file).toMatchObject({ syntax: "ok", semantic: "skipped", skip: "size" });
  });

  it("marks a cancelled semantic check as skipped while retaining independent syntax results", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now += 2000);
    try {
      const { files } = await checkBatch([input("a.ts", "const x: string = false;"), input("b.ts", "const y = ;")]);
      expect(files[0]).toMatchObject({ syntax: "ok", semantic: "skipped", skip: "timeout" });
      expect(files[1]).toMatchObject({ syntax: "error", errors: 1 });
    } finally {
      clock.mockRestore();
    }
  });
});

it("resolves explicitly supplied JavaScript imports from typed callers", async () => {
  const caller = input("src/api.ts", 'import { scale } from "./math.js"; scale(2);');
  const js = input("src/math.js", "export function scale(n) { return n * 2; }");
  expect((await checkBatch([caller,js])).files[0]).toMatchObject({semantic:"ok", errors:0});
});
