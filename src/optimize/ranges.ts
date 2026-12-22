import type TS from "typescript";
import { isSensitive } from "../compress/rules.js";
import { safePath } from "./focus.js";

type Range = [first: number, last: number]; // inclusive, zero based
type Match = { name: string; ranges: Range[] };
const identifier = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u;
const js = /\.[cm]?[jt]sx?$/iu;
const css = /\.s?css$/iu;

// Parse in memory. No tsconfig, import resolution, compiler plugins or execution.
// Definitions take priority over lexical uses. Retain use sites when searching
// a consumer, e.g. styles.pager in a component paired with a CSS module.
async function scriptRanges(path: string, source: string, wanted: Set<string>) {
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if ((file as TS.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return [];
  const line = (offset: number) => file.getLineAndCharacterOfPosition(offset).line;
  const declared = new Map<string, Range[]>(), references = new Map<string, Range[]>();
  function visit(node: TS.Node) {
    if (ts.isIdentifier(node)) {
      const name = source.slice(node.getStart(file), node.end);
      if (wanted.has(name)) {
        const p = node.parent;
        let declaration: TS.Node | undefined;
        if (ts.isVariableDeclaration(p) && p.name === node)
          declaration = ts.isVariableStatement(p.parent.parent) ? p.parent.parent : p;
        else if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) ||
          ts.isPropertyDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) ||
          ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) ||
          ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)) && p.name === node)
          declaration = p;
        if (declaration) {
          const from = line(declaration.getStart(file)), to = line(declaration.end - 1);
          const list = declared.get(name) ?? [];
          if (to - from < 64) list.push([from, to]);
          else {
            const at = line(node.getStart(file));
            list.push([from, from + 3], [at, at], [to, to]);
          }
          declared.set(name, list);
        } else {
          const at = line(node.getStart(file));
          const list = references.get(name) ?? [];
          if (list.length < 4) list.push([at - 2, at + 2]);
          references.set(name, list);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...wanted].map(name => ({ name, ranges: declared.get(name) ?? references.get(name) ?? [] }));
}

// A bounded CSS scanner. Skip comments, quoted values and attribute selectors
// while looking for class names. Keep the original source for rendering.
function styleRanges(source: string, wanted: Set<string>): Match[] {
  type Rule = { start: number; open: number; names: string[]; childHit: boolean };
  const stack: Rule[] = [], result: Match[] = [];
  let row = 0, start = -1, selector = "", quote = "", comment = false, square = 0, round = 0;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\n") row++;
    if (comment) {
      if (char === "*" && source[i + 1] === "/") { i++; comment = false; }
      continue;
    }
    if (char === "/" && source[i + 1] === "*" && !quote) { i++; comment = true; selector += " "; continue; }
    if (start < 0 && !/\s/u.test(char)) start = row;
    if (char === "\\") {
      if (!quote && !square) escaped = true;
      if (++i === source.length) return [];
      if (source[i] === "\n") row++;
      selector += "?";
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') { quote = char; selector += "?"; continue; }
    if (char === "[") square++;
    if (char === "]" && --square < 0) return [];
    if (square || char === "]") { selector += "?"; continue; }
    if (char === "(") round++;
    if (char === ")" && --round < 0) return [];
    if (round || !"{;}".includes(char)) {
      selector += char;
      continue;
    }
    if (char === "{") {
      if (stack.length >= 32 || !selector.trim()) return [];
      const head = selector.trim().replace(/\s+/gu, " ");
      const names = new Set<string>();
      // An escaped identifier may look like an exact hit up to the
      // backslash. Decline the selector instead of guessing its spelling.
      if (!escaped && !head.startsWith("@")) {
        for (const m of head.matchAll(/[.#][\p{L}\p{M}\p{N}_-]+/gu)) {
          if (wanted.has(m[0])) names.add(m[0]);
          if (wanted.has(m[0].slice(1))) names.add(m[0].slice(1));
        }
        for (const part of head.split(",")) {
          if (wanted.has(part.trim())) names.add(part.trim());
        }
      }
      stack.push({ start, open: row, names: [...names], childHit: false });
    } else if (char === "}") {
      const rule = stack.pop();
      if (!rule) return [];
      if (rule.names.length || rule.childHit) {
        const parent = stack.at(-1);
        if (parent) parent.childHit = true;
        // For enclosing at-rules, keep only the header and matching brace.
        if (rule.names.length) {
          for (const name of rule.names) result.push({ name, ranges: [[rule.start, row]] });
        } else result.push({ name: "", ranges: [[rule.start, rule.open], [row, row]] });
      }
    }
    selector = "";
    start = -1;
    escaped = false;
  }
  return stack.length || comment || quote || square || round ? [] : result;
}

/** Select precise excerpts from an already authorized and verified source.
 * Source rows are never prefixed, indented, or clipped in the middle. */
export async function selectRanges(path: string, source: string, symbols: string[], lineNumbers: number[] = []) {
  if (!safePath(path) || !source || Buffer.byteLength(source) > 192 * 1024 || isSensitive(source) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u.test(source) ||
      symbols.length > 24 || lineNumbers.length > 12) return;
  const rows = source.split(/(?<=\n)/u);
  const selected = new Set<number>();
  const include = ([first, last]: Range) => {
    for (let i = Math.max(first, 0); i <= Math.min(last, rows.length - 1); i++) {
      selected.add(i);
      if (selected.size > 96) return false;
    }
    return true;
  };
  for (const line of lineNumbers) {
    if (!Number.isSafeInteger(line) || line < 1 || line > rows.length || !include([line - 4, line + 2])) return;
  }
  const wanted = new Set(symbols.filter(name => name.length <= 128 && (identifier.test(name) ||
    (css.test(path) && /^[.#]?[\p{L}_-][\p{L}\p{M}\p{N}_.# :>-]*$/u.test(name)))));
  const hits = new Set<string>();
  if (wanted.size) {
    const matches = css.test(path) ? styleRanges(source, wanted) :
      js.test(path) ? await scriptRanges(path, source, wanted).catch(() => []) : [];
    for (const { name, ranges } of matches) {
      for (const range of ranges) if (!include(range)) return;
      if (name && ranges.length) hits.add(name);
    }
  }
  if (!selected.size) return;
  const spans: Range[] = [];
  for (const i of [...selected].sort((a, b) => a - b)) {
    const previous = spans.at(-1);
    if (previous && previous[1] + 1 === i) previous[1] = i;
    else spans.push([i, i]);
  }
  const blocks: string[] = [];
  for (const [first, last] of spans) {
    if (first > 0) blocks.push("…\n");
    blocks.push("@@ " + (first + 1) + "-" + (last + 1) + "/" + rows.length + " @@\n",
      rows.slice(first, last + 1).join(""));
  }
  if (spans.at(-1)![1] < rows.length - 1) blocks.push("…");
  const text = blocks.join("");
  if (Buffer.byteLength(text) > 8192) return;
  return { text, hits: [...hits], lines: selected.size };
}
