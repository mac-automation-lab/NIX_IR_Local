import { expandVitest } from "./compoundVitest.js";
import { expandStatusStat } from "./compoundGit.js";
import { expandNodeTap } from "./nodeTap.js";

// Copy markers refer to 1-based *original* lines. Each changed column gives
// the UTF-16 offset in that source block, its literal value and replacements
// in occurrence order. Nothing is stored outside the returned log.
const limit = 196608;
const reserved = "[NIX-IR ";
const frame = /^\s*(?:#\s*)?at[ \t]+\S.*(?::\d+|<anonymous>|native\))/u;
const dependency = /(?:node_modules\/|node:internal\/)/u;
const header = /^\s*(?:#\s*)?(?:\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s+)?(?:\[(?:INFO|DEBUG|WARN(?:ING)?|TRACE|PASS|ERROR|FAIL)\]|(?:INFO|DEBUG|WARN(?:ING)?|TRACE|PASS|ERROR|FAIL|FATAL)[: ]|[\w.]*(?:Error|Exception):)/iu;
const tsError = /^.{1,1024}(?:\(\d+,\d+\)|:\d+:\d+)[: \t-]+error TS\d+:/iu;

export function isDiagnosticLine(line: string) {
  return header.test(line) || frame.test(line) || tsError.test(line);
}

// Match only variables whose role is recognizable from their syntax. Leave
// the rest (including ordinary numbers, error codes and messages) literal.
const variable = new RegExp([
  /((?:\/private)?\/(?:tmp|var\/folders)\/[\w./~-]+)/,
  /((?:\d{4}-\d\d-\d\dT)?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)/,
  /(:\d+:\d+\b)/,
  /\.\w{1,12}(:\d+(?![:\d]\d)\b|\(\d+,\d+\))/,
  /\b(?:request[-_ ]?id|req[-_ ]?id|trace[-_ ]?id|hash|sha(?:1|256)?)["']?[ \t]*[:=][ \t]*["']?([\w.-]+)/,
  /\b([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\b/,
  /\b((?=[\da-f]{0,127}\d)(?=[\da-f]{0,127}[a-f])[\da-f]{8,128})\b/,
].map(r => r.source).join("|"), "giu");
type Block = { text: string; start: number; end: number; key: string; fields: { at: number; value: string }[] };
export type RowRule = RegExp | "context" | undefined;
export type RowRules = (lines: string[]) => RowRule[];

function block(lines: string[], start: number, end: number, row?: RowRule): Block {
  const text = lines.slice(start, end).join("");
  const fields: Block["fields"] = [];
  // Each captured column is a single non-whitespace field. All uncaptured
  // text, including separators, statuses and units, must match literally.
  const match = row !== "context" && row?.exec(text);
  if (match) {
    let key = "", pos = 0;
    for (let i = 1; i < match.length; i++) {
      const at = match.indices?.[i]?.[0], value = match[i];
      if (at === undefined || !value || /\s/u.test(value)) continue;
      key += text.slice(pos, at) + "\0row";
      fields.push({ at, value });
      pos = at + value.length;
    }
    return { start, end, text, key: key + text.slice(pos), fields };
  }
  let key = "", pos = 0;
  for (const match of text.matchAll(variable)) {
    const kind = match.findIndex((v, i) => i > 0 && v !== undefined);
    const value = match[kind];
    const at = match.index! + match[0].length - value.length;
    fields.push({ at, value });
    key += text.slice(pos, at) + "\0" + kind;
    pos = at + value.length;
  }
  key += text.slice(pos);
  return { start, end, text, fields, key };
}

function copy(source: Block, copies: Block[]) {
  const parts = ["[NIX-IR copy lines " + (source.start + 1) + "-" + source.end + " x" + copies.length];
  source.fields.forEach(({ at, value }, i) => {
    const values = [value, ...copies.map(c => c.fields[i].value)];
    if (values.every(v => v === value)) return;
    // A long shared temp directory or date appears just once. Keep at least
    // one character per cell, so a missing or empty delta is never ambiguous.
    let left = 0, right = 0;
    while (values.every(v => v.length > left + 1 && v[left] === value[left])) left++;
    while (values.every(v => v.length > left + right + 1 && v.at(-right - 1) === value.at(-right - 1))) right++;
    const [old, ...next] = values.map(v => v.slice(left, v.length - right));
    parts.push("@" + (at + left) + " " + old + " -> " + next.join(" "));
  });
  return parts.join(" | ") + "]" + (source.text.endsWith("\r\n") ? "\r\n" : "\n");
}

export function packLog(text: string, row?: RegExp | RowRules) {
  if (text.length > limit || text.includes(reserved) || text.includes("\0")) return;
  const lines = text.split(/(?<=\n)/u);
  const rules = typeof row === "function" ? row(lines) : lines.map(() => row);
  const frames = lines.map(line => frame.test(line) && line.endsWith("\n"));
  const seen = new Map<string, Block>();
  const kept: string[] = [];
  let repeats = 0;
  function keepGroup(i: number, end: number) {
    const group = block(lines, i, end);
    const previous = seen.get(group.text);
    const marker = previous && copy(previous, [group]);
    if (marker && marker.length < group.text.length) {
      kept.push(marker);
      repeats += end - i;
    } else {
      seen.set(group.text, group);
      kept.push(group.text);
    }
  }
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const rule = rules[i];
    if (rule === "context") {
      // Only identical, complete runs of unchanged diff context may refer
      // back to a previous hunk. Keep the hunk and every change in place.
      let end = i + 1;
      while (rules[end] === "context") end++;
      keepGroup(i, end);
      i = end;
      continue;
    }
    if (!line.endsWith("\n") || (!isDiagnosticLine(line) && !rule?.test(line))) {
      kept.push(line);
      i++;
      continue;
    }
    // First handle an entire exception with all frames, including changed
    // project positions. A different message starts a different run.
    let end = i + 1;
    if (!frames[i]) while (frames[end]) end++;
    if (end > i + 1) {
      const base = block(lines, i, end);
      const size = end - i;
      const copies: Block[] = [];
      while (end + size <= lines.length && !frames[end] && !frames[end + size]) {
        const next = block(lines, end, end + size);
        if (next.key !== base.key) break;
        copies.push(next);
        end += size;
      }
      // A changed final stack must remain directly readable, even if the
      // stack's middle occurrences can be expressed by field deltas.
      const last = copies.some(c => c.text !== base.text) ? copies.pop() : undefined;
      if (copies.length) {
        const marker = copy(base, copies);
        if (marker.length < textLength(copies)) {
          kept.push(base.text, marker, last?.text ?? "");
          repeats += size * copies.length;
          i = end;
          continue;
        }
      }
    }
    const first = block(lines, i, i + 1, rule);
    const run = [first];
    for (let j = i + 1; j < lines.length; j++) {
      if (rules[j] === "context") break;
      const next = block(lines, j, j + 1, rules[j]);
      if (next.key !== first.key) break;
      run.push(next);
    }
    if (run.length >= 4) {
      const n = run.length;
      if (run.every(r => r.text === line)) {
        kept.push(line, reserved + "repeat previous line; " + n + " total, source lines " + (i + 1) + "-" + (i + n) + "]",
          line.endsWith("\r\n") ? "\r\n" : "\n");
        repeats += n - 1;
      } else {
        // Show both endpoints verbatim, even when the middle is very long.
        const middle = run.slice(1, -1);
        const marker = copy(first, middle);
        if (marker.length < textLength(middle)) {
          kept.push(line, marker, run[n - 1].text);
          repeats += n - 2;
        } else kept.push(...run.map(r => r.text));
      }
      i += n;
      continue;
    }
    if (frames[i]) {
      // Across different failures share only common frame runs. Separate
      // dependency frames so that changing application code cannot hide them.
      end = i + 1;
      while (frames[end] && dependency.test(lines[end]) === dependency.test(line) && lines[end] !== line) end++;
      keepGroup(i, end);
      i = end;
      continue;
    }
    kept.push(line);
    i++;
  }
  if (repeats) return { body: kept.join(""), repeats };
}

function textLength(blocks: Block[]) {
  return blocks.reduce((sum, b) => sum + b.text.length, 0);
}

function invalid(): never { throw Error("Invalid NIX-IR log marker"); }

// Decode exclusively from visible text. Reject forward references, overlapping
// substitutions, invalid row counts and excessive expansion before allocating.
export function expandLog(body: string) {
  if (body.length > limit) invalid();
  if (body.includes("[NIX-IR TAP ")) return expandNodeTap(body, limit);
  body = expandStatusStat(body, limit);
  body = expandVitest(body, limit);
  const lines: string[] = [];
  let budget = limit;
  function append(value: string) {
    budget -= value.length;
    if (budget < 0) invalid();
    for (const part of value.split(/(?<=\n)/u)) lines.push(part);
  }
  for (const line of body.split(/(?<=\n)/u)) {
    if (!line.includes(reserved)) { append(line); continue; }
    const repeat = /^\[NIX-IR repeat previous line; (\d{1,6}) total, source lines (\d{1,6})-(\d{1,6})\]\r?\n$/u.exec(line);
    if (repeat) {
      const n = Number(repeat[1]), previous = lines.at(-1);
      if (!previous || n < 4 || Number(repeat[2]) !== lines.length ||
          Number(repeat[3]) !== lines.length + n - 1 || previous.length * (n - 1) > budget) invalid();
      for (let k = 1; k < n; ++k) append(previous);
      continue;
    }
    const fields = line.replace(/\]\r?\n$/u, "").split(" | ");
    const ref = /^\[NIX-IR copy lines ([1-9]\d{0,5})-([1-9]\d{0,5}) x([1-9]\d{0,5})$/u.exec(fields.shift()!);
    if (!ref || !/\]\r?\n$/u.test(line)) invalid();
    const start = Number(ref[1]), end = Number(ref[2]), count = Number(ref[3]);
    if (start > end || end > lines.length || (end - start + 1) * count > budget) invalid();
    const source = lines.slice(start - 1, end).join("");
    let pos = 0, size = source.length * count;
    const columns = fields.map(field => {
      const parts = field.split(" ");
      const at = Number(parts[0].slice(1)), old = parts[1], next = parts.slice(3);
      if (!/^@\d{1,6}$/u.test(parts[0]) || at < pos || !old || !source.startsWith(old, at) ||
          parts[2] !== "->" || next.length !== count || next.some(v => !v || /\s/u.test(v))) invalid();
      const prefix = source.slice(pos, at);
      pos = at + old.length;
      size += next.reduce((n, value) => n + value.length - old.length, 0);
      return { prefix, next };
    });
    if (size > budget) invalid();
    for (let k = 0; k < count; ++k) {
      append(columns.map(c => c.prefix + c.next[k]).join("") + source.slice(pos));
    }
  }
  return lines.join("");
}
