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

// Only narrow a selector when the user names a breakpoint. A new button
// width, a font size or a height is not a viewport/container breakpoint.
type Widths = Map<string, "min" | "max" | "either">;
function requestedWidths(prompt: string): Widths | undefined {
  if (!prompt || prompt.length > 4096 ||
      /\b(?:all|default|base|desktop|dark|light|hover|focus|active|disabled)\b|전체|모든|기본|데스크톱|다크\s*모드|호버/iu.test(prompt)) return;
  const widths: Widths = new Map();
  const sizes = [...prompt.matchAll(/(?<![\w.-])(\d{1,5}(?:\.\d{1,3})?)(px|rem|em)\b/giu)];
  const joined = (i: number) => i >= 0 && i + 1 < sizes.length &&
    /^\s*(?:[,·/&]|와|과|및|또는|and|or)\s*$/iu.test(
      prompt.slice(sizes[i].index + sizes[i][0].length, sizes[i+1].index));
  for (const [i, m] of sizes.entries()) {
    const left = prompt.slice(Math.max(0, m.index - 48), m.index).trimEnd();
    const right = prompt.slice(m.index + m[0].length, m.index + m[0].length + 48).trimStart();
    const max = /(?:\bmax-width\s*:?\s*|\bwidth\s*<=?|≤|\bbelow|\bunder|\bup to)$/iu.test(left) ||
      /^(?:이하|미만|보다\s*작|and below|or less|and smaller)/iu.test(right);
    const min = /(?:\bmin-width\s*:?\s*|\bwidth\s*>=?|≥|\babove|\bover|\bat least)$/iu.test(left) ||
      /^(?:이상|초과|보다\s*크|and above|or more|and larger)/iu.test(right);
    if (!max && !min && !/(?:\bbreakpoints?|\bviewport|화면|분기점|중단점)\s*[:=]?$/iu.test(left) &&
        !/^(?:조건|구간|화면|분기점|중단점|브레이크포인트|breakpoints?|viewport)/iu.test(right)) continue;
    const value = Number(m[1]) + m[2].toLowerCase();
    const direction = max ? "max" : min ? "min" : "either";
    const previous = widths.get(value);
    if (max && min || previous && previous !== "either" && direction !== "either" && previous !== direction) return;
    widths.set(value, direction === "either" && previous ? previous : direction);
    // A shared "breakpoints" qualifier may precede or follow a list.
    // Do not guess directions for unqualified sizes in that list.
    let first = i, last = i;
    while (joined(first - 1)) first--;
    while (joined(last)) last++;
    if (last - first >= 8) return;
    for (const size of sizes.slice(first, last + 1)) {
      const key = Number(size[1]) + size[2].toLowerCase();
      if (!widths.has(key)) widths.set(key, "either");
    }
  }
  if (widths.size && widths.size <= 8) return widths;
}

function matchingWidths(head: string, widths: Widths) {
  const matches: string[] = [];
  if (/^@(?:media|container)\b/iu.test(head)) {
    for (const m of head.toLowerCase().matchAll(/\(\s*(?:(min|max)-width\s*:|width\s*([<>]=?|[=:]))\s*(\d+(?:\.\d+)?)(px|rem|em)\s*\)/gu)) {
      const value = Number(m[3]) + m[4], requested = widths.get(value);
      const direction = m[1] ?? (m[2].startsWith("<") ? "max" : m[2].startsWith(">") ? "min" : "exact");
      if (requested === "either" || requested === direction) matches.push(value);
    }
  }
  return matches;
}

type SizeEdit = {
  required: Set<string>; mentioned: Set<string>; families: Set<string>; found: Set<string>; skipped: boolean;
};

// An explicit two-dimensional edit can target a small subset of responsive
// rules. Keep constraints and shorthand/longhand siblings of named properties.
// Unqualified spacing or typography requests need the broader selector view.
function sizeEdit(prompt: string): SizeEdit | undefined {
  if (!/(?:수정|바꿔|바꾸|변경|조정|\b(?:change|edit|set|resize|adjust|update)\b)/iu.test(prompt) ||
      !/(?<![\w.+-])\d+(?:\.\d+)?\s*(?:px|em|rem)?\s*[×x]\s*\d+(?:\.\d+)?(?:px|em|rem)\b/iu.test(prompt) ||
      /(?:색상|배경|테두리|글꼴|폰트|분석|설명|\b(?:analyze|explain|review|audit|spacing|typography)\b)/iu.test(prompt)) return;
  const mentioned = new Set(Array.from(prompt.toLowerCase().matchAll(/(?<![.#\w-])[a-z][a-z0-9-]*\b/gu), m => m[0]));
  const required = new Set(["width", "height"]);
  for (const name of mentioned) {
    if (/^(?:padding|margin|gap|inset|color|background|font|border|display|opacity)(?:-|$)/u.test(name))
      required.add(name);
  }
  if (/여백|간격/u.test(prompt) && ![...required].some(n => /^(?:padding|margin|gap)/u.test(n))) return;
  const families = new Set(Array.from(required, key => key.split("-", 1)[0]));
  return { required, mentioned, families, found: new Set(), skipped: false };
}

// A bounded CSS scanner. Skip comments, quoted values and attribute selectors
// while looking for class names. Keep the original source for rendering.
function styleRanges(source: string, wanted: Set<string>, widths?: Widths, edit?: SizeEdit): Match[] {
  type Rule = { start: number; open: number; names: string[]; childHit: boolean; conditions?: string[]; relevant?: boolean };
  const stack: Rule[] = [], result: Match[] = [];
  const covered = new Set<string>();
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
    const current = stack.at(-1);
    if (edit && current?.names.length) {
      // Nested selectors, escaped declarations and malformed properties are
      // ambiguous. Let the ordinary selector scanner handle the entire rule.
      if (char === "{" || escaped) return [];
      if (selector.trim()) {
        const key = /^\s*([a-z-][\w-]*)\s*:/iu.exec(selector)?.[1].toLowerCase();
        if (!key) return [];
        edit.found.add(key);
        if (/^(?:(?:min-|max-)?(?:width|height|inline-size|block-size)|box-sizing|aspect-ratio|flex(?:-basis)?|all)$/u.test(key) ||
            edit.mentioned.has(key) || edit.families.has(key.split("-", 1)[0]))
          current.relevant = true;
      }
    }
    if (char === "{") {
      if (stack.length >= 32 || !selector.trim()) return [];
      const head = selector.trim().replace(/\s+/gu, " ");
      const names = new Set<string>();
      // An escaped identifier may look like an exact hit up to the
      // backslash. Decline the selector instead of guessing its spelling.
      if (!escaped && !head.startsWith("@") && (!widths || stack.some(r => r.conditions?.length))) {
        for (const m of head.matchAll(/[.#][\p{L}\p{M}\p{N}_-]+/gu)) {
          if (wanted.has(m[0])) names.add(m[0]);
          if (wanted.has(m[0].slice(1))) names.add(m[0].slice(1));
        }
        for (const part of head.split(",")) {
          if (wanted.has(part.trim())) names.add(part.trim());
        }
      }
      const conditions = widths && !escaped ? matchingWidths(head, widths) : undefined;
      stack.push({ start, open: row, names: [...names], childHit: false, conditions });
    } else if (char === "}") {
      const rule = stack.pop();
      if (!rule) return [];
      if (edit && rule.names.length && !rule.relevant) {
        edit.skipped = true;
        rule.names.length = 0;
      }
      if (rule.names.length || rule.childHit) {
        if (rule.conditions) for (const value of rule.conditions) covered.add(value);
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
  return stack.length || comment || quote || square || round || (widths && covered.size !== widths.size) ? [] : result;
}

/** Optional automatic excerpt for explicitly sized CSS edits. Keep whole
 * matching rules and all enclosing conditions. Never narrow a manual read. */
export async function selectStyleEdit(path: string, source: string, symbols: string[], prompt: string) {
  if (!/\.css$/iu.test(path)) return;
  const widths = requestedWidths(prompt);
  const edit = widths && sizeEdit(prompt);
  if (!edit) return;
  const result = await select(path, source, symbols, [], widths, edit);
  if (!result || !edit.skipped || !symbols.every(s => result.hits.includes(s)) ||
      ![...edit.required].every(name => edit.found.has(name))) return;
  const broad = await select(path, source, symbols, [], widths);
  if (broad && result.lines < broad.lines && Buffer.byteLength(result.text) < Buffer.byteLength(broad.text)) return result;
}

/** Fall back to the general selector if any requested name or condition is absent. */
export async function selectStyleFocus(path: string, source: string, symbols: string[], prompt: string) {
  if (!css.test(path)) return;
  const widths = requestedWidths(prompt);
  if (!widths) return;
  const result = await select(path, source, symbols, [], widths);
  if (result && symbols.every(s => result.hits.includes(s))) return result;
}

/** Select precise excerpts from an already authorized and verified source.
 * Source rows are never prefixed, indented, or clipped in the middle. */
export async function selectRanges(path: string, source: string, symbols: string[], lineNumbers: number[] = []) {
  return select(path, source, symbols, lineNumbers);
}

async function select(path: string, source: string, symbols: string[], lineNumbers: number[], widths?: Widths, edit?: SizeEdit) {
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
    const matches = css.test(path) ? styleRanges(source, wanted, widths, edit) :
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
    const location = edit ? String(first + 1) : (first + 1) + "-" + (last + 1) + "/" + rows.length;
    blocks.push("@@ " + location + " @@\n",
      rows.slice(first, last + 1).join(""));
  }
  if (spans.at(-1)![1] < rows.length - 1) blocks.push("…");
  const text = blocks.join("");
  if (Buffer.byteLength(text) > 8192) return;
  return { text, hits: [...hits], lines: selected.size };
}
