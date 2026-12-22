import { describe, expect, it } from "vitest";
import { selectRanges } from "../optimize/ranges.js";

const style = "src/card.module.css";
const rules = [
  "/* .pager { due: unrelated; } */",
  ".pager-item { visibility: hidden; }",
  ".pager button {",
  "  width: 36px;",
  "  content: \"{;}\";",
  "}",
  ".other { color: gray; }",
  "@media screen {",
  "  .heading-other { padding: 20px; }",
  "  @container card (max-width: 520px) {",
  "    .unrelated { width: 90%; }",
  "    .heading:has(+ .layout .pager) { padding-inline-end: 80px; }",
  "    .pager button { width: 30px; }",
  "    .footer { color: black; }",
  "  }",
  "}",
  ".later { color: green; }",
].join("\n");

describe("working-set source ranges", () => {
  it("keeps matching rule bodies and enclosing conditions without unrelated siblings", async () => {
    const result = await selectRanges(style, rules, [".pager button", "heading"]);
    expect(result?.hits).toEqual([".pager button", "heading"]);
    expect(result?.lines).toBe(10);
    expect(result?.text).toContain("@@ 3-6/17 @@\n.pager button {\n  width: 36px;\n  content: \"{;}\";\n}");
    expect(result?.text).toContain("@media screen {");
    expect(result?.text).toContain("  @container card (max-width: 520px) {");
    expect(result?.text).toContain("    .heading:has(+ .layout .pager) { padding-inline-end: 80px; }");
    expect(result?.text).toContain("    .pager button { width: 30px; }");
    expect(result?.text).toContain("  }\n}\n…");
    expect(result?.text).not.toMatch(/unrelated|pager-item|heading-other|footer|later|other/u);
    expect((await selectRanges(style, rules, ["pager"]))?.text).toBe(result?.text);
    expect((await selectRanges(style, rules, [".pager"]))?.text).toBe(result?.text);
  });

  it("does not match CSS strings, comments, attributes, partial names or selectors inside at-rules", async () => {
    const unrelated = [
      "/* .pager {} */",
      ".other { content: '.pager'; background: url(foo.pager); }",
      ".pager_item, .pager-x, .pager2 { display: block; }",
      ".pager\\:active { color: blue; }",
      ".link[data-icon='.pager'] { display: block; }",
      "@supports selector(.pager) { .other { width: 100%; } }",
    ].join("\n");
    expect(await selectRanges(style, unrelated, [".pager", "pager"])).toBeUndefined();
    expect(await selectRanges(style, rules, [".*"])).toBeUndefined();
    expect(await selectRanges(style, rules, [".pager link"])).toBeUndefined();
    expect(await selectRanges(style, ".bar,\n#pager { color: red; }", ["#pager"]))
      .toMatchObject({ hits: ["#pager"], lines: 2 });
  });

  it.each([".pager {", ".pager { color: red; } }", ".pager { color: red; } /*",
    ".pager { color: red; } .other { content: '}", ".pager { width: calc(2em + 1px; }",
    "@media screen {".repeat(34) + ".pager { color: red; }" + "}".repeat(34)])(
    "does not select from malformed or excessively nested CSS %#", async text => {
      expect(await selectRanges(style, text, [".pager"])).toBeUndefined();
    });

  it("uses exact TypeScript declarations, preserving unnumbered CRLF and ignoring prose", async () => {
    const lines = [
      "// function compute() {}",
      "export const computeOther = () => 'compute';",
      "export function compute(n: number) {",
      "  return n + 1;",
      "}",
      "export const value = compute(3);",
    ];
    const result = await selectRanges("src/sample.ts", lines.join("\r\n"), ["compute", "compute", "absent"]);
    expect(result).toEqual({ hits: ["compute"], lines: 3,
      text: "…\n@@ 3-5/6 @@\n" + lines.slice(2, 5).join("\r\n") + "\r\n…" });
    expect(await selectRanges("src/sample.ts", lines.slice(0, 2).join("\n"), ["compute"])).toBeUndefined();
    expect(await selectRanges("src/sample.ts", "export function compute( {", ["compute"])).toBeUndefined();
  });

  it("supports JS module arrows, TSX references, and names in Korean", async () => {
    const arrow = "export const roundTotal = n =>\n  Math.round(n);";
    expect((await selectRanges("src/total.mjs", arrow, ["roundTotal"]))?.text).toContain(arrow);
    const view = "export const View = () => <span className={styles.pager} />;";
    expect((await selectRanges("src/card.tsx", view, ["pager"]))?.text).toContain(view);
    const method = "  합계() {\n    return 42;\n  }";
    const source = ["class ClassName {", method, "  다른함수() { return 0; }", "}"].join("\n");
    const result = await selectRanges("src/Korean.ts", source, ["합계"]);
    expect(result?.text).toContain(method);
    expect(result?.text).not.toContain("다른함수");
  });

  it("coalesces nearby one-based line requests, including files that cannot be parsed", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => "row " + (i + 1));
    const result = await selectRanges("src/example.ts", rows.join("\n"), [], [8, 7, 8, 20]);
    expect(result).toEqual({ hits: [], lines: 12,
      text: "…\n@@ 4-11/20 @@\n" + rows.slice(3, 11).join("\n") + "\n…\n@@ 17-20/20 @@\n" + rows.slice(16).join("\n") });
    for (const invalid of [-1, 0, 2.5, NaN, 21, Infinity])
      expect(await selectRanges("src/sample.py", rows.join("\n") + "\n", [], [invalid])).toBeUndefined();
  });

  it("bounds excerpts and declines private, corrupt, oversized and ambiguous input", async () => {
    for (const path of ["../src/card.css", "/src/card.css", "src/private/card.css", "src/.env.css"])
      expect(await selectRanges(path, rules, ["pager"])).toBeUndefined();
    for (const suffix of ["\0", "\rX", "\u202e", "password = 0", " ".repeat(192 * 1024)])
      expect(await selectRanges(style, rules + suffix, ["pager"])).toBeUndefined();
    expect(await selectRanges(style, ".pager { width: 100%; }\n".repeat(97), ["pager"])).toBeUndefined();
    expect(await selectRanges(style, ".pager { color:" + " ".repeat(9000) + "red; }", ["pager"])).toBeUndefined();
    expect(await selectRanges(style, rules, Array(25).fill("pager"))).toBeUndefined();
    expect(await selectRanges(style, rules, [], Array(13).fill(2))).toBeUndefined();
  });
});
