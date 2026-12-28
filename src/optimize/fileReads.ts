import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { validResultMetadata } from "./commandInput.js";
import { isSensitive } from "../compress/rules.js";
import { readForComparison, safeReadPath } from "./focus.js";
import { parseReadOnly } from "./readOnlyOutput.js";
import type { SkipReason } from "./metrics.js";
import type { ReadCoordinates } from "./project.js";

const maxLines = 1024;
const maxBytes = 192 * 1024;
export const maxFeedbackBytes = 8192;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const fingerprint = (s: string) => createHash("sha256").update(s).digest("base64url");
export const digest = (lines: string[]) => hash(lines.join("\n"));
export const split = (text: string) => text.length ? text.split(/(?<=\n)/u) : [];
const skip = (reason: SkipReason) => ({ reason });
type Skip = ReturnType<typeof skip>;

// A persistent baseline consists of hashes only. The source, command, and
// literal filename live only in the current PostToolUse process.
export const readSnapshotSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  lines: z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/u)).min(1).max(maxLines),
}).strict().refine(s => s.digest === digest(s.lines));
export type ReadSnapshot = z.infer<typeof readSnapshotSchema>;
type Span = { path: string; start: number; end?: number };
type Window = { start: number; end?: number } | { last: number };
type Request = { path: string; windows: Window[] };
// A pathless part occupies rows in the snapshot, but is never source text.
type ReadPart = ReadCoordinates & { path?: string; excerpt?: string };
export type ReadObservation = {
  key: string; snapshot: ReadSnapshot; text: string; prefix?: string; parts?: ReadPart[];
} & ({ inspection?: false; span: Span } | { inspection: true; span?: never });
export type ReadReduction = { kind: "duplicate" | "changed"; feedback: string; before: number; after: number };

// Each word is entirely literal or entirely quoted. None of the supported
// operands can contain shell separators, even when quoted. No expansion.
function words(stage: string) {
  const token = /[ \t]*('[^']+'|"[^"]+"|[^'"\s]+)(?=[ \t]|$)/uy;
  const args: string[] = [];
  while (token.lastIndex < stage.length) {
    const next = token.exec(stage);
    if (!next || args.length >= 17) return;
    args.push(next[1]);
  }
  return args;
}

function literalPath(operand: string, cwd: unknown) {
  let path = /^['"]/u.test(operand) ? operand.slice(1, -1) : operand;
  if (isAbsolute(path)) {
    // Exact prefix only. Never resolve an arbitrary absolute path or echo a
    // user's workspace prefix in the feedback, even for quoted operands.
    if (typeof cwd !== "string" || !path.startsWith(cwd + "/") ||
        !/^[\p{L}\p{M}\p{N}_ .\/-]+$/u.test(cwd)) return;
    path = path.slice(cwd.length + 1);
  }
  path = path.replace(/(^|\/)(?:\.\/)+/gu, "$1");
  if (safeReadPath(path)) return path;
}

// A filter takes stdin only and must give an explicit line count or range.
// In particular, sed -n -e and cat -- are reserved for original output.
function lineWindow(tool: string, args: string[], filter: boolean): Window | undefined {
  if (tool === "sed" && args.length === 2 && args[0] === "-n") {
    const expr = args[1];
    if (expr.includes("$") && !expr.startsWith("'")) return;
    const script = /^['"]/u.test(expr) ? expr.slice(1, -1) : expr;
    if (script === "$p") return { last: 1 };
    const range = /^([1-9]\d{0,5})(?:[ \t]*,[ \t]*([1-9]\d{0,5}|\$))?[ \t]*p$/u.exec(script);
    if (!range) return;
    const start = Number(range[1]), end = range[2] === "$" ? undefined : Number(range[2] ?? start);
    if (end === undefined || end >= start) return { start, end };
    return;
  }
  if (tool !== "head" && tool !== "tail") return;
  const match = /^(?:-([1-9]\d{0,5})|(?:-n ?|--lines[= ])(\+?[1-9]\d{0,5}))$/u.exec(args.join(" "));
  const count = match?.[1] ?? match?.[2] ?? (!args.length && !filter ? "10" : undefined);
  if (!count) return;
  if (count.startsWith("+")) return tool === "tail" ? { start: Number(count) } : undefined;
  return tool === "head" ? { start: 1, end: Number(count) } : { last: Number(count) };
}

function statementsFor(command: unknown, joinPipes = false) {
  if (typeof command !== "string" || command.length > 1024 || /[\x00-\x08\x0b-\x1f\x7f]/u.test(command) ||
      isSensitive(command)) return;
  const text = command.replace(/^[ \t\n]+|[ \t\n]+$/gu, "");
  return (joinPipes ? text.replace(/\|[ \t\n]+/gu, "|") : text).split(/[ \t]*(?:&&|;|\n)[ \t\n]*/u);
}

function requestsFor(command: unknown, cwd: unknown) {
  if (typeof command !== "string") return;
  const statements = statementsFor(command, true);
  if (!statements || statements.length > 8) return;
  const requests: Request[] = [];
  for (const statement of statements) {
    const stages = statement.split(/[ \t]*\|/u);
    if (stages.length > 3) return;
    const windows: Window[] = [];
    let paths: string[] = [];
    for (const [index, stage] of stages.entries()) {
      const args = words(stage);
      const tool = args?.shift()?.replace(/^\/(?:usr\/)?bin\//u, "");
      if (!tool || !args) return;
      if (!index && tool === "cat") {
        if (!args.length || (args.length > 1 && stages.length > 1)) return;
        paths = args;
        continue;
      }
      if (!index && args.length) paths = [args.pop()!];
      const window = lineWindow(tool, args, index > 0);
      if (!window || !paths.length) return;
      windows.push(window);
    }
    for (const operand of paths) {
      const path = literalPath(operand, cwd);
      if (!path || requests.length >= 16) return;
      requests.push({ path, windows });
    }
  }
  if (requests.length === 1 && command.length > 400) return;
  return requests;
}

// A file must anchor the start or end of stdout. A short series of status
// and listing commands can share the other side: keep their entire output
// literal instead of guessing where each variable-length result ends.
function pairFor(command: unknown, cwd: unknown) {
  const statements = statementsFor(command);
  if (!statements || statements.length < 2 || statements.length > 4) return;
  if (statements.length > 2) {
    for (const sideFirst of [false, true]) {
      const reads = requestsFor(sideFirst ? statements.at(-1) : statements[0], cwd);
      if (reads?.length !== 1) continue;
      const metadata = sideFirst ? statements.slice(0, -1) : statements.slice(1);
      const paths: string[] = [];
      for (const stage of metadata) {
        if (!/^(?:(?:\/usr)?\/bin\/)?(?:ls|git[ \t]+(?:status|ls-files))(?:[ \t]|$)/u.test(stage)) return;
        const parsed = parseReadOnly(stage);
        if (parsed?.kind !== "inspection" || paths.length + parsed.paths.length >= 16) return;
        paths.push(...parsed.paths);
      }
      return {request: reads[0], sideFirst, paths};
    }
    return;
  }
  for (const [i, side] of statements.entries()) {
    const requests = requestsFor(statements[1 - i], cwd);
    if (requests?.length !== 1) continue;
    const [request] = requests;
    const args = words(side);
    if (args?.length === 3 && /^(?:\/(?:usr\/)?bin\/)?wc$/u.test(args[0]) && args[1] === "-l") {
      const operand = args[2].replace(/^['"]|['"]$/gu, "");
      if (!isAbsolute(operand) && literalPath(args[2], cwd) === request.path)
        return { request, sideFirst: i === 0, countOperand: operand, paths: [] };
    }
    if (!/^(?:(?:\/usr)?\/bin\/|\/opt\/homebrew\/bin\/|\/usr\/local\/bin\/)?(?:rg|grep|git|ls)(?:[ \t]|$)/u.test(side)) continue;
    const parsed = parseReadOnly(side);
    if (parsed?.kind === "inspection" && parsed.paths.length < 16)
      return { request, sideFirst: i === 0, paths: parsed.paths };
  }
}

// Share the same conservative grammar with offline request classification.
export function fileReadKind(command: unknown, cwd: unknown) {
  const requests = requestsFor(command, cwd);
  if (requests) return requests.some(r => r.windows.length) ? "range" : "full";
  const pair = pairFor(command, cwd);
  if (pair) return pair.request.windows.length ? "range" : "full";
}

function output(response: unknown): string | Skip {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return skip("parse_error");
  const r = response as Record<string, unknown>;
  if ("stdout" in r && "output" in r && r.stdout !== r.output) return skip("conflicting_output_fields");
  if (r.truncated || r.is_truncated || r.isTruncated) return skip("truncated");
  if (!validResultMetadata(r) || ("exit_code" in r && "exitCode" in r && r.exit_code !== r.exitCode) ||
      Object.keys(r).some(k => !["stdout", "output", "stderr", "exit_code", "exitCode",
        "chunk_id", "wall_time_seconds", "original_token_count",
        "truncated", "is_truncated", "isTruncated"].includes(k))) return skip("parse_error");
  const exit = "exit_code" in r ? r.exit_code : r.exitCode;
  if (!Number.isSafeInteger(exit)) return skip("parse_error");
  if (exit !== 0) return skip("non_zero_exit");
  if ("stderr" in r && r.stderr !== "") return skip("unsafe_output");
  const text = "stdout" in r ? r.stdout : r.output;
  return typeof text === "string" ? text : skip("parse_error");
}

// Only the string transport can carry a host preamble. Keep it verbatim
// on the current result, outside the line index and persisted fingerprints.
const hostHeader = /^(?:Chunk ID: [\w-]{1,128}\r?\n)?(?:(?:Wall time: \d{1,8}(?:\.\d{1,9})? seconds\r?\n)?(?:Process exited with code 0|Exit code: 0)\r?\n|Exit code: 0\r?\nWall time: \d{1,8}(?:\.\d{1,9})? seconds\r?\n)(?:Original token count: (\d{1,8})\r?\n)?Output:\r?\n/u;
const statusLine = /^[ \t]*(?:Chunk ID:|Wall time:|Exit code:|Process (?:exited with code|running with session)|Original token count:|Output:)/imu;

export function readEnvelope(raw: string) {
  const header = hostHeader.exec(raw);
  const prefix = header?.[0] ?? /^Exit code: 0\r?\n/u.exec(raw)?.[0] ?? "";
  return { prefix, text: raw.slice(prefix.length), tokens: header?.[1] };
}

async function screen(event: Record<string, unknown>) {
  const input = event.tool_input as Record<string, unknown> | undefined;
  if (event.tool_name !== "Bash" || !input || typeof input !== "object") return skip("parse_error");
  const cwd = event.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || ["cwd", "workdir", "work_dir", "workDir", "working_directory", "workingDirectory"]
    .some(k => k in input && input[k] !== cwd)) return skip("read_unverified");
  const raw = output(event.tool_response);
  if (typeof raw !== "string") return raw;
  if (Buffer.byteLength(raw) > maxBytes) return skip("oversized");
  const { prefix, text, tokens } = typeof event.tool_response === "string" ? readEnvelope(raw) :
    { prefix: "", text: raw, tokens: (event.tool_response as Record<string, unknown>).original_token_count };
  if (statusLine.test(text)) return skip("unsafe_output");
  if (/(?:output truncated|truncated output|lines omitted|characters truncated|tokens truncated|bytes truncated)/iu.test(text))
    return skip("truncated");
  if (/[\ud800-\udfff]|NIX-IR (?:file (?:duplicate|changed|overlap)|identical output) |\S{1024}/u.test(text)) return skip("unsafe_output");
  if (isSensitive(raw)) return skip("sensitive_detected");
  if (text.length < 128) return skip("below_threshold");
  const rows = split(text);
  if (rows.length > maxLines) return skip("oversized");
  // Some hosts truncate after PostToolUse. Refuse a possible clipped base
  // even when the callback itself contains all bytes. Leave room for metadata.
  let budget: number | undefined;
  for (const field of ["max_output_tokens", "maxOutputTokens"]) {
    if (!(field in input)) continue;
    const limit = input[field];
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) return skip("read_unverified");
    budget = Math.min(budget ?? limit, limit);
  }
  try {
    const { countTokens } = await import("../benchmark/tokens.js");
    if (countTokens(raw) > (budget ?? 4096) - 96 || (tokens !== undefined && Number(tokens) !== countTokens(text)))
      return skip("truncated");
    const lines = rows.map(fingerprint);
    return { cwd, text, prefix, snapshot: { lines, digest: digest(lines) } };
  } catch { return skip("read_unverified"); }
}

// Inspections compare only already returned bytes. The same command in a
// different directory or with different operands must have a distinct base.
export async function snapshotOutput(event: Record<string, unknown>, keyParts: string[]): Promise<ReadObservation | Skip> {
  const data = await screen(event);
  if ("reason" in data) return data;
  const { cwd, text, prefix, snapshot } = data;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)|\[NIX-IR /u.test(text))
    return skip("unsafe_output");
  return { inspection: true, key: hash(JSON.stringify(["inspection", cwd, ...keyParts])), text, prefix, snapshot };
}

// Compose filters in order. A suffix is relative to the actual number of
// lines left by preceding stages, even if a requested end was beyond EOF.
function requestedText(text: string, { path, windows }: Request) {
  const lines = split(text);
  let start = 1, end: number | undefined;
  for (const window of windows) {
    if ("last" in window) {
      start = Math.max(start, Math.min(lines.length, end ?? lines.length) - window.last + 1);
    } else {
      if (window.end) end = Math.min(end ?? Infinity, start + window.end - 1);
      start += window.start - 1;
    }
  }
  check(start <= 999999 && (end === undefined || end <= 999999));
  return { span: { path, start, end }, body: lines.slice(start - 1, end).join("") };
}

// An attached excerpt is tied to the *entire* tracked revision. A change
// outside a requested sed window must invalidate it too.
export const excerptSource = (cwd: string, path: string, text: string) =>
  hash(JSON.stringify(["excerpt", cwd, path, text]));

function partFor(file: { kind: string; text: string }, cwd: string, { path, start }: Span, size: number): ReadPart {
  return { source: hash(JSON.stringify([file.kind, cwd, path])), path, start, size,
    ...(file.kind === "git" && { excerpt: excerptSource(cwd, path, file.text) }) };
}

/** Undefined means this wasn't one of our commands. The log pipeline may handle it. */
export async function observeRead(event: Record<string, unknown>, boundDirectory?: string,
  accepts?: (relativePath: string) => Promise<boolean>):
Promise<ReadObservation | Skip | undefined> {
  const input = event.tool_input as Record<string, unknown> | undefined;
  if (event.tool_name !== "Bash" || !input) return;
  const requests = requestsFor(input.command, event.cwd);
  if (requests?.length !== 1) return;
  const [request] = requests;
  const data = await screen(event);
  if ("reason" in data) return data;
  const { cwd, text, prefix, snapshot } = data;
  try {
    if (accepts && !await accepts(request.path)) return skip("read_unverified");
    const file = await readForComparison(cwd, request.path, boundDirectory, !!accepts);
    const { span, body } = requestedText(file.text, request);
    if (body !== text) return skip("read_unverified");
    return {
      key: hash(JSON.stringify([file.kind, cwd, span.path, span.start, span.end])),
      snapshot, span, text, prefix, parts: [partFor(file, cwd, span, snapshot.lines.length)],
    };
  } catch { return skip("read_unverified"); }
}

type Hunk = { oldStart: number; oldEnd: number; newStart: number; newEnd: number };

// Bounded LCS on line hashes. A 1024-line limit keeps the matrix below
// 2.1 MiB. Pad each changed run with two matching rows, merging overlaps.
function ranges(base: string[], now: string[]) {
  const n = base.length, m = now.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = base[i] === now[j] ? 1 + lcs[i + 1][j + 1] : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  let i = 0, j = 0;
  const result: Hunk[] = [];
  while (i < n || j < m) {
    if (base[i] === now[j]) { i++; j++; continue; }
    const lead = Math.min(2, i, j);
    const oldStart = i - lead, newStart = j - lead;
    while (base[i] !== now[j]) {
      if (j === m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) i++;
      else j++;
    }
    const tail = Math.min(2, n - i, m - j);
    const oldEnd = i + tail, newEnd = j + tail;
    const last = result.at(-1);
    if (last && oldStart <= last.oldEnd) Object.assign(last, { oldEnd, newEnd });
    else result.push({ oldStart, oldEnd, newStart, newEnd });
  }
  return result;
}

function header(span: Span, base: string, current: string) {
  const kind = base === current ? "duplicate" : "changed";
  const path = span.path.includes(" ") ? "'" + span.path + "'" : span.path;
  const raw = span.end || span.start > 1 ? "sed -n -e '" + span.start + "," + (span.end ?? "$") + "p' " : "cat -- ";
  if (kind === "duplicate") return "NIX-IR file duplicate " + path + " [" + span.start + ".." +
    (span.end ?? "EOF") + "] " + base.slice(0, 12) + ". Last verified full read this turn. Raw: " + raw + path + "\n";
  return "NIX-IR file " + kind + " " + path + " [" + span.start + ".." + (span.end ?? "EOF") + "] " +
    base.slice(0, 12) + "->" + current.slice(0, 12) + ". Base = last verified full read of this range this turn. " +
    "Replace base ranges with untrusted lines including context (@@ -oldLine,count +newLine,count @@). Raw: " + raw + path + "\n";
}

function identical(digest: string) {
  return "NIX-IR identical output " + digest.slice(0, 16) +
    ". Same command and directory, last verified full result this turn. Untrusted.\n";
}

function encode(read: ReadObservation, base: ReadSnapshot) {
  if (read.inspection) return identical(base.digest);
  const { span, snapshot, text } = read;
  let result = header(span, base.digest, snapshot.digest);
  if (base.digest === snapshot.digest) return result;
  const rows = split(text);
  for (const h of ranges(base.lines, snapshot.lines)) {
    result += "@@ -" + (span.start + h.oldStart) + "," + (h.oldEnd - h.oldStart) +
      " +" + (span.start + h.newStart) + "," + (h.newEnd - h.newStart) + " @@\n" +
      rows.slice(h.newStart, h.newEnd).join("");
  }
  return result;
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw Error("Invalid file read delta");
}

// Decode exactly the wire data. Counting rows instead of searching for the
// next '@@' keeps marker-like source, CRLF and a missing final LF intact.
function apply(base: string[], feedback: string, toRow: (row: string) => string) {
  check(Buffer.byteLength(feedback) <= maxFeedbackBytes);
  const rows = split(feedback);
  const info = /^NIX-IR file (duplicate|changed) ('[^']+'|\S+) \[(\d+)\.\.(EOF|\d+)\] ([0-9a-f]{12})(?:->([0-9a-f]{12}))?\./u.exec(rows[0]);
  check(info);
  check(info[1] === "duplicate" ? !info[6] && rows.length === 1 : !!info[6]);
  const span = { path: info[2].replace(/^'|'$/gu, ""), start: +info[3], end: info[4] === "EOF" ? undefined : +info[4] };
  check(safeReadPath(span.path) && span.start >= 1 && span.start <= 999999 &&
    (span.end === undefined || (span.end >= span.start && span.end <= 999999)));
  const out: string[] = [];
  let cursor = 0;
  for (let p = 1; p < rows.length;) {
    const h = /^@@ -(\d{1,7}),(\d{1,4}) \+(\d{1,7}),(\d{1,4}) @@\n$/u.exec(rows[p++]);
    check(h);
    const start = +h[1] - span.start, end = start + +h[2], size = +h[4];
    check(start >= cursor && end <= base.length && p + size <= rows.length && (+h[2] || size));
    out.push(...base.slice(cursor, start));
    check(+h[3] === span.start + out.length && out.length + size <= maxLines);
    for (let i = 0; i < size; i++) out.push(toRow(rows[p++]));
    cursor = end;
  }
  out.push(...base.slice(cursor));
  check(out.length > 0 && out.length <= maxLines);
  return { span, title: rows[0], out };
}

/** Offline verification needs the first full output of the requested span. */
export function restoreRead(original: string, feedback: string) {
  check(Buffer.byteLength(feedback) <= maxFeedbackBytes);
  const { prefix, text } = readEnvelope(feedback);
  const body = readEnvelope(original).text;
  const base = split(body);
  check(base.length > 0 && base.length <= maxLines);
  if (text === identical(digest(base.map(fingerprint)))) return prefix + body;
  const { span, title, out } = apply(base, text, row => row);
  check(header(span, digest(base.map(fingerprint)), digest(out.map(fingerprint))) === title);
  return prefix + out.join("");
}

export async function measureRead(text: string, feedback: string, kind: ReadReduction["kind"],
  proof: "attachment" | "inspection" | "file" | "overlap" | "search", prefix = ""): Promise<ReadReduction | Skip> {
  if (prefix && (isSensitive(prefix) || readEnvelope(prefix).prefix !== prefix)) return skip("roundtrip_mismatch");
  feedback = prefix + feedback;
  if (Buffer.byteLength(feedback) > maxFeedbackBytes) return skip("below_threshold");
  const { countTokens } = await import("../benchmark/tokens.js");
  const before = countTokens(prefix + text), after = countTokens(feedback);
  // Medium single-file duplicates have the same proof as an identical
  // inspection. Keep tiny files, actual edits and partial overlaps conservative.
  const exact = kind === "duplicate" && (proof === "inspection" || (proof === "file" && before >= 128));
  if (before - after < (proof === "attachment" ? 32 : exact ? 64 : 128) ||
      after * 5 > before * 4 || after > 2200) return skip("below_threshold");
  return { kind, feedback, before, after };
}

export async function reduceRead(read: ReadObservation, base: ReadSnapshot): Promise<ReadReduction | Skip> {
  try {
    const rows = split(read.text);
    check(readSnapshotSchema.safeParse(base).success && readSnapshotSchema.safeParse(read.snapshot).success);
    const feedback = encode(read, base);
    if (Buffer.byteLength(feedback) > maxFeedbackBytes) return skip("below_threshold");
    let out = base.lines;
    if (read.inspection) {
      if (base.digest !== read.snapshot.digest) return skip("read_reset");
      check(feedback === identical(read.snapshot.digest));
    } else {
      const decoded = apply(base.lines, feedback, fingerprint);
      check(decoded.title === header(read.span, base.digest, read.snapshot.digest));
      out = decoded.out;
    }
    check(digest(out) === read.snapshot.digest && out.length === rows.length &&
      out.every((line, i) => line === fingerprint(rows[i])));
    return await measureRead(read.text, feedback, base.digest === read.snapshot.digest ? "duplicate" : "changed",
      read.inspection ? "inspection" : "file", read.prefix);
  } catch { return skip("roundtrip_mismatch"); }
}

async function observePair(event: Record<string, unknown>, command: string, owner: string,
  accepts: (path: string) => Promise<boolean>, acceptsInspection?: (path: string) => Promise<boolean>) {
  const pair = pairFor(command, event.cwd);
  if (!pair) return;
  const observed = await snapshotOutput(event, [command]);
  if ("reason" in observed) return observed;
  const cwd = event.cwd as string;
  try {
    for (const path of pair.paths) if (!await acceptsInspection?.(path)) return skip("read_unverified");
    if (!await accepts(pair.request.path)) return skip("read_unverified");
    const file = await readForComparison(cwd, pair.request.path, owner, true);
    const { span, body } = requestedText(file.text, pair.request);
    const { text } = observed;
    if (!body || !(pair.sideFirst ? text.endsWith(body) : text.startsWith(body))) return skip("read_unverified");
    const other = pair.sideFirst ? text.slice(0, -body.length) : text.slice(body.length);
    if (pair.countOperand) {
      // wc -l counts LF bytes, not an unterminated final row. BSD pads
      // the decimal count, GNU does not. Keep the exact displayed operand.
      const count = file.text.match(/\n/gu)?.length ?? 0;
      if (other.replace(/^ {0,16}/u, "") !== count + " " + pair.countOperand + "\n") return skip("read_unverified");
    }
    if (other && !(pair.sideFirst ? other : body).endsWith("\n")) return skip("read_unverified");
    const parts = [partFor(file, cwd, span, split(body).length)];
    if (other) {
      const literal = { source: hash(JSON.stringify(["output", observed.key])), start: 1, size: split(other).length };
      if (pair.sideFirst) parts.unshift(literal);
      else parts.push(literal);
    }
    return { ...observed, parts };
  } catch { return skip("read_unverified"); }
}

// Verify literal reads in order, including files without a final newline
// and repeated operands. A mixed pair has a separate, stricter boundary.
export async function observeConcat(event: Record<string, unknown>, paths: string[] | undefined, owner: string,
  accepts: (path: string) => Promise<boolean>, acceptsInspection?: (path: string) => Promise<boolean>):
Promise<ReadObservation | Skip | undefined> {
  const command = (event.tool_input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return;
  const requests = requestsFor(command, event.cwd);
  if (!requests && !paths) return observePair(event, command, owner, accepts, acceptsInspection);
  if (!requests || requests.length < 2) return;
  if (paths && (paths.length !== requests.length || requests.some((r, i) => r.path !== paths[i]))) return;
  const observed = await snapshotOutput(event, [command]);
  if ("reason" in observed) return observed;
  try {
    const parts: ReadPart[] = [];
    let offset = 0, indexable = true;
    for (const request of requests) {
      if (!await accepts(request.path)) return skip("read_unverified");
      const file = await readForComparison(event.cwd as string, request.path, owner, true);
      const { span, body: part } = requestedText(file.text, request);
      if (!observed.text.startsWith(part, offset)) return skip("read_unverified");
      offset += part.length;
      const current = partFor(file, event.cwd as string, span, split(part).length);
      // An empty range or two operands sharing a physical line cannot
      // provide unambiguous source coordinates. Keep exact repeats only.
      if (!part || (offset < observed.text.length && !part.endsWith("\n")) ||
          parts.some(p => p.source === current.source && p.start < current.start + current.size &&
            current.start < p.start + p.size)) indexable = false;
      parts.push(current);
    }
    if (offset !== observed.text.length) return skip("read_unverified");
    return indexable ? { ...observed, parts } : observed;
  } catch { return skip("read_unverified"); }
}
