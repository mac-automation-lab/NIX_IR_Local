import { describe, expect, it } from "vitest";
import { selectRanges, selectStyleEdit, selectStyleFocus } from "../optimize/ranges.js";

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

describe("explicit CSS breakpoint requests", () => {
  const source = [
    ".tile { color: red; }",
    "@media (prefers-color-scheme: dark) { .tile { color: white; } }",
    "@media (hover: hover) { .tile:hover { color: lime; } }",
    "@media (max-height: 480px) { .tile { color: blue; } }",
    "@media (min-width: 480px) { .tile { padding: 20px; } }",
    "@media (orientation: landscape) {",
    "  @container panel (max-width: 480px) {",
    "    .other { padding: 1px; }",
    "    .tile { padding: 10px; }",
    "    .tile .label { margin: 2px; }",
    "  }",
    "}",
    "@media (width <= 25rem) {",
    "  .label { margin: 1px; }",
    "}",
  ].join("\r\n");

  it("retains all requested conditions, nesting and original bytes, ignoring unrelated states", async () => {
    const result = await selectStyleFocus(style, source, [".tile", ".label"],
      "480px 이하와 25rem 조건에서 .tile 과 .label 여백을 12px로 변경해 줘");
    expect(result?.hits).toEqual([".tile", ".label"]);
    expect(result?.text).toContain("@media (orientation: landscape) {\r\n  @container panel (max-width: 480px) {");
    expect(result?.text).toContain(".tile { padding: 10px; }\r\n    .tile .label { margin: 2px; }\r\n  }\r\n}");
    expect(result?.text).toContain("@media (width <= 25rem) {\r\n  .label { margin: 1px; }\r\n}");
    expect(result?.text).not.toMatch(/min-width|max-height|\.other|color|hover/);
  });

  it("respects min and max direction and keeps both when the qualifier is neutral", async () => {
    for (const prompt of ["min-width:480px", "480px 이상", "width >= 480px"]) {
      const result = await selectStyleFocus(style, source, [".tile"], prompt);
      expect(result?.text).toContain("min-width: 480px");
      expect(result?.text).not.toContain("max-width");
    }
    const both = await selectStyleFocus(style, source, [".tile"], "Change .tile at the 480px breakpoint");
    expect(both?.text).toContain("min-width: 480px");
    expect(both?.text).toContain("max-width: 480px");
  });

  it("applies a shared breakpoint qualifier to a list without dropping one condition", async () => {
    for (const prompt of ["480px와 25rem 조건", "breakpoints 480px and 25rem"]) {
      const result = await selectStyleFocus(style, source, [".label"], prompt);
      expect(result?.text).toContain("max-width: 480px");
      expect(result?.text).toContain("width <= 25rem");
    }
    expect(await selectStyleFocus(style, source, [".label"], "600px와 25rem 조건")).toBeUndefined();
  });

  it("declines value-only requests, inconsistent, unavailable or partially covered targets", async () => {
    for (const prompt of ["width: 480px", "set .tile to 480px", "max-height: 480px",
      "480px 이하와 320px 이하", "min-width:480px, max-width:480px", "480px 이하와 기본 상태",
      "max-width: 480px plus hover"]) {
      expect(await selectStyleFocus(style, source, [".tile"], prompt)).toBeUndefined();
    }
    expect(await selectStyleFocus(style, source, [".tile", ".missing"], "480px 이하")).toBeUndefined();
    expect(await selectStyleFocus(style, source, [".label"], "480px 이상")).toBeUndefined();
    expect(await selectStyleFocus("src/page.js", source, [".tile"], "480px 이하")).toBeUndefined();
    expect(await selectStyleFocus(style, source + "\u0000", [".tile"], "480px 이하")).toBeUndefined();
  });
});

describe("automatic CSS size edits", () => {
  const rows = [
    ".chip { width: 10px; height: 10px; }",
    "@media (orientation: portrait) {",
    "  @container panel (max-width: 480px) {",
    "    .chip { color: green; content: 'width: 1px'; }",
    "    .chip button {",
    "      width: 20px; /* retain the exact declarations */",
    "      height: 18px;",
    "      display: grid;",
    "    }",
    "    .chip button { min-width: 12px; }",
    "    .chip button { max-height: 36px; }",
    "    .chip button { min-inline-size: 10px; }",
    "    .toolbar { padding-inline-end: 40px; }",
    "    .toolbar { margin-bottom: 4px; }",
    "  }",
    "  @container panel (max-width: 22rem) {",
    "    .toolbar { padding-inline-end: 24px; }",
    "  }",
    "}",
  ];
  const source = rows.join("\r\n");
  const prompt = "480px 이하의 .chip 버튼을 28×28px로 변경하고 480px와 22rem 조건에서 .toolbar의 padding-inline-end도 수정";
  const symbols = [".chip", ".toolbar"];
  it("keeps whole editable rules, constraints and exact ancestors at every requested width", async () => {
    const result = await selectStyleEdit(style, source, symbols, prompt);
    const broad = await selectStyleFocus(style, source, symbols, prompt);
    expect(result?.hits).toEqual(symbols);
    expect(result?.text).toContain("@@ 2 @@\n" + rows.slice(1, 3).join("\r\n"));
    expect(result?.text).toContain("@@ 5 @@\n" + rows.slice(4, 13).join("\r\n"));
    expect(result?.text).toContain("@@ 15 @@\n" + rows.slice(14).join("\r\n"));
    expect(result?.text).not.toMatch(/green|margin-bottom/);
    expect(result!.text.length).toBeLessThan(broad!.text.length);
    expect(broad?.text).toContain("margin-bottom");
    expect((await selectRanges(style, source, symbols))?.text).toContain(rows[0]);
  });

  it("preserves named properties and competing size rules", async () => {
    const result = await selectStyleEdit(style, source.replace("min-width: 12px", "width: min(2em, 50%)"),
      [".chip"], "Change .chip color and size to 22px x 26px under 480px");
    expect(result).toBeUndefined(); // every matched rule would be needed
    const also = source.replace("min-width: 12px", "width: min(2em, 50%)");
    const bySize = await selectStyleEdit(style, also, [".chip"], "Set .chip to 22px x 26px under 480px");
    expect(bySize?.text).toContain("width: min(2em, 50%)");
    expect(bySize?.text).toContain(rows[5]);
  });

  it("falls back on uncertain, missing, malformed or unsupported inputs", async () => {
    for (const text of [source.replace("height: 18px;", "line-height: 16px;"),
      source.replaceAll("padding-inline-end", "margin-inline-end"),
      source.replace("width: 20px;", "content: 'width: 10px';"),
      source.replace("display: grid;", "&:hover { color: pink; }"),
      source.replace("display: grid;", "bad;"),
      source.replace(rows[16], "    .toolbar { color: green; }"),
      source + "\0", source + "}", source + "password = 0"]) {
      expect(await selectStyleEdit(style, text, symbols, prompt)).toBeUndefined();
    }
    for (const phrase of [prompt.replace("28×28px", "28px"), prompt + " 전체", prompt + " 배경 색상",
      "Change .chip to 20x20px", "Explain .chip 20x20px below 480px", prompt + " min-width:480px"]) {
      expect(await selectStyleEdit(style, source, symbols, phrase)).toBeUndefined();
    }
    expect(await selectStyleEdit("src/chip.scss", source, symbols, prompt)).toBeUndefined();
    expect(await selectStyleEdit(style, source, [...symbols, ".absent"], prompt)).toBeUndefined();
  });
});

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
