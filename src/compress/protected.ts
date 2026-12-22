import { isSensitive } from "./rules.js";

// All offsets reference the untouched UTF-16 source. Never normalize, trim or
// decode a URL, path, code sample, quote, etc. Ambiguous constructs reject the
// whole transformation instead of leaving fragments available to prose rules.
const invalid = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028-\u202e\u2066-\u2069\ufffc\p{Cs}]|\r(?!\n)/u;
const extraSecret = /[\p{L}\p{M}\d._%+-]@[\p{L}\p{M}\d.-]{1,255}\.[\p{L}\p{M}]{2,}|\b(?:access[-_]?key|auth[-_]?key|credential|session[-_]?key)\s*[:=]|인증키\s*[:=]/iu;
const cli = /(?:pnpm|npx|npm|bun|yarn|node|deno|git|gh|cargo|go|make|cmake|gradle|mvn|docker|kubectl|brew|pip\d*|python\d*|tsc|swift|xcodebuild|curl|wget|ssh|sudo|sh|bash|zsh|ls|rg|grep|rm|mv|cp|cd|chmod|sed|awk|cat|echo|printf|export|env|find|xargs|rsync|tar|unzip|sort|jq|head|tail|less|touch|mkdir|rmdir|perl|ruby|java|psql|sqlite3|ffmpeg|[./~][^\s]*\/[^\s]+(?=\s+-))(?=[ \t])/iyu;
const sql = /(?:SELECT|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET|CREATE\s+(?:TABLE|INDEX)|ALTER\s+TABLE|DROP\s+TABLE|WITH\s+\w+\s+AS)(?=\s)/iyu;
const yaml = /(?:- +)?[\p{L}\d_.-]+:(?=\s|$)/uy;
const link = /(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)[^\s<>"\x60]+/iyu;
const autoLink = /<(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|localhost:|[\w-]+\.)[^\s<>"\x60]+>/iyu;
const fence = /(?:\x60+|~{3,})/uy;
const quotes = new Map([['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"]]);
const pairs = new Map([["{", "}"], ["[", "]"], ["(", ")"]]);
const word = /(?:\\[ \t]|[^\s\x60"'“”‘’「」『』<>{}()[\]~])+|~[^\s\x60"'“”‘’「」『』<>{}()[\]~]*/uy;
// Freeze an entire lexical unit, including adjacent Korean postpositions. This
// covers paths with line/column suffixes, mentions, references, globs, flags,
// environment variables, domains, hashes, units, dates, versions and IDs.
const exact = /[\p{N}\p{Sc}@#§$_/\\:*^=~%]|\.[\p{L}\p{M}_]|\b[a-f0-9]{7,40}\b|^--?[\p{L}]|^[a-z]+-[a-z]/iu;
const upper = /^[A-Z]{3,}$/u;

function at(re: RegExp, text: string, start: number) {
  re.lastIndex = start;
  return re.exec(text)?.[0];
}

function lineEnd(text: string, i: number): number {
  const j = text.indexOf("\n", i);
  return j < 0 ? text.length : j - Number(text[j - 1] === "\r");
}

function quoted(text: string, start: number, close: string): number {
  for (let i = start + 1; i < text.length; ++i) {
    if (text[i] === "\\") ++i;
    else if (text[i] === close) return i + 1;
  }
  return -1;
}

// Bracket nesting handles JSON, expressions, Markdown labels and destinations
// containing escaped delimiters, parentheses and quoted titles.
function balanced(text: string, start: number): number {
  const stack: string[] = [];
  for (let i = start; i < text.length; ++i) {
    const c = text[i];
    const end = pairs.get(c);
    const quote = quotes.get(c);
    if (c === "\\") ++i;
    else if (quote) {
      const next = quoted(text, i, quote);
      if (next < 0) return -1;
      i = next - 1;
    } else if (end) stack.push(end);
    else if (c === "}" || c === "]" || c === ")") {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

function code(text: string, start: number, run: string): number {
  const from = start + run.length;
  // A block closes only on a line of its own, with the same fence character
  // and at least the opening width. Shorter runs inside the block are data.
  if (run.length >= 3 && /(?:^|\n) {0,3}$/u.test(text.slice(Math.max(0, start - 4), start))) {
    const firstLine = lineEnd(text, from);
    if (!text.slice(from, firstLine).includes(run)) {
      const end = new RegExp("^ {0,3}" + run[0] + "{" + run.length + ",}[ \\t]*(?=\\r?\\n|$)", "gmu");
      end.lastIndex = firstLine;
      return end.exec(text) ? end.lastIndex : -1;
    }
  }
  for (let i = from; i < text.length;) {
    const next = text.indexOf(run[0], i);
    if (next < 0) break;
    const width = at(fence, text, next)?.length ?? 1;
    if (width === run.length) return next + width;
    i = next + width;
  }
  return -1;
}

function xml(text: string, start: number): number {
  const tag = at(/<[\p{L}_:][\p{L}\p{M}\d_:.-]*/uy, text, start);
  if (!tag) return -1;
  let i = start + tag.length;
  for (; i < text.length && text[i] !== ">"; i++) {
    if (text[i] === '"' || text[i] === "'") {
      const next = quoted(text, i, text[i]);
      if (next < 0) return -1;
      i = next - 1;
    }
  }
  if (i >= text.length) return -1;
  if (text[i - 1] === "/") return i + 1;
  // Taking the last matching end tag also freezes nested same-name elements.
  const close = "</" + tag.slice(1) + ">";
  const end = text.lastIndexOf(close);
  return end > i ? end + close.length : -1;
}

function opaqueLine(text: string, start: number): number {
  const stop = lineEnd(text, start);
  // A quoted argument can legally span several lines, including ones that
  // look like an instruction. Do not resume the prose scanner inside it.
  for (let i = start; i < stop; i++) {
    if (text[i] === "\\") { i++; continue; }
    const close = quotes.get(text[i]);
    if (text[i] === "\x60") return text.length;
    if (close) {
      const end = quoted(text, i, close);
      if (end < 0) return -1;
      if (end > stop) return text.length;
      i = end - 1;
    }
  }
  // Multi-line shell, here-docs and YAML literal/folded blocks have no safe
  // end at a line boundary. Do not inspect the rest as conversational prose.
  if (/\\$|<<|[|>][-+\d]*\s*(?:#.*)?$/u.test(text.slice(start, stop))) return text.length;
  const next = stop + (text[stop] === "\r" ? 2 : 1);
  if (next < text.length && /[ \t]/u.test(text[next])) return text.length;
  return stop;
}

// Only complete slash literals qualify. Otherwise an absolute path is handled
// by the ordinary word rule. Neither branch interprets a user-supplied regexp.
const regexp = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^\\[\r\n/])+\/[dgimsuvy]*(?=$|[\s.,;!?)])/uy;

function scan(text: string) {
  if (text.length > 32768 || invalid.test(text) || isSensitive(text) || extraSecret.test(text)) return;
  const tokens: string[] = [];
  const gaps: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (/\s/u.test(c)) { i++; continue; }
    const run = at(fence, text, i);
    const quote = quotes.get(c);
    const uri = at(link, text, i) ?? at(autoLink, text, i);
    const regex = c === "/" ? at(regexp, text, i) : undefined;
    let end: number;
    if (run) end = code(text, i, run);
    else if (quote) end = quoted(text, i, quote);
    else if (uri) end = i + uri.length;
    else if (regex) end = i + regex.length;
    else if (c === "<") end = xml(text, i);
    else if (c === "[" || text.startsWith("![", i)) {
      end = balanced(text, i + Number(c === "!"));
      if (text[end] === "(" || text[end] === "[") end = balanced(text, end);
      else if (text[end] === ":") end = opaqueLine(text, end);
    } else if (c === "$" && text[i + 1] === "{") end = balanced(text, i + 1);
    else if (c === "{" || c === "(") end = balanced(text, i);
    else if (text.startsWith("#!", i) || at(sql, text, i)) end = text.length;
    else if (at(cli, text, i) || at(yaml, text, i)) end = opaqueLine(text, i);
    else {
      const unit = at(word, text, i);
      if (!unit) return;
      end = i + unit.length;
      if (!exact.test(unit) && !upper.test(unit)) { i = end; continue; }
    }
    if (end <= i || tokens.length >= 512) return;
    gaps.push(text.slice(from, i));
    tokens.push(text.slice(i, end));
    i = from = end;
  }
  gaps.push(text.slice(from));
  return { gaps, tokens };
}

export function maskProtected(text: string) {
  const parsed = scan(text);
  if (!parsed) return;
  const { tokens, gaps } = parsed;
  const used = new Set(Array.from(text.matchAll(/NIXPROT\d+_/gu), m => m[0]));
  let n = 0;
  while (used.has("NIXPROT" + n + "_")) n++;
  const prefix = "NIXPROT" + n + "_";
  const marker = (i: number) => prefix + i + "__";
  const markers = new RegExp("(" + prefix + "\\d+__)", "gu");
  const masked = tokens.map((_, i) => gaps[i] + marker(i)).join("") + gaps[tokens.length];
  const split = (value: string) => value.split(markers);
  function restore(value: string): string | undefined {
    const parts = split(value);
    if (parts.length !== 2 * tokens.length + 1) return;
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        if (parts[i].includes(prefix)) return;
      } else {
        const index = (i - 1) / 2;
        if (parts[i] !== marker(index)) return;
        parts[i] = tokens[index];
      }
    }
    return parts.join("");
  }
  return { masked, tokens: Object.freeze(tokens), split, restore };
}

// Strict equality on well-formed source strings checks the complete UTF-8
// sequence, including combining marks, line endings and duplicate occurrences.
export function immutableCheck(original: string, candidate: string): boolean {
  const before = scan(original)?.tokens;
  const after = scan(candidate)?.tokens;
  return !!before && !!after && before.length === after.length && before.every((token, i) => token === after[i]);
}
