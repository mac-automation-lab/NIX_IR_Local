import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { isSensitive } from "../compress/rules.js";
import { readForComparison, safeReadPath } from "./focus.js";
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
type Request = Span & { last?: number };
type ReadPart = ReadCoordinates & { path: string; excerpt?: string };
export type ReadObservation = {
  key: string; snapshot: ReadSnapshot; text: string; parts?: ReadPart[];
} & ({ inspection?: false; span: Span } | { inspection: true; span?: never });
export type ReadReduction = { kind: "duplicate" | "changed"; feedback: string; before: number; after: number };

// Match one literal operand. In particular, cat -- is a deliberate escape
// hatch and never seeds a baseline. No shell parsing, expansion or execution.
function spanFor(command: unknown, cwd: unknown): Request | undefined {
  if (typeof command !== "string" || command.length > 400 || /[\r\n]/u.test(command)) return;
  const pipe = /^cat (.+) \| ((?:head|tail) -(?:n )?[1-9]\d{0,5})$/u.exec(command);
  if (pipe) return spanFor(pipe[2] + " " + pipe[1], cwd);
  const cat = /^(?:\/bin\/)?cat (.+)$/u.exec(command);
  const head = /^(?:\/usr\/bin\/)?head (?:-(?:n )?([1-9]\d{0,5}) )?(.+)$/u.exec(command);
  const tail = /^(?:\/usr\/bin\/)?tail (?:-(?:n )?(\+?)([1-9]\d{0,5}) )?(.+)$/u.exec(command);
  const sed = /^(?:\/usr\/bin\/)?sed -n (['"]?)([1-9]\d{0,5}),([1-9]\d{0,5})p\1 (.+)$/u.exec(command);
  const suffix = /^(?:\/usr\/bin\/)?sed -n '([1-9]\d{0,5}),\$p' (.+)$/u.exec(command);
  let path = cat?.[1] ?? head?.[2] ?? tail?.[3] ?? sed?.[4] ?? suffix?.[2];
  if (!path) return;
  if (/^(['"]).+\1$/u.test(path)) path = path.slice(1, -1);
  else if (/\s/u.test(path)) return;
  if (isAbsolute(path)) {
    // Exact prefix only. Never resolve an arbitrary absolute path or echo a
    // user's workspace prefix in the feedback, even for quoted operands.
    if (typeof cwd !== "string" || !path.startsWith(cwd + "/") ||
        !/^[\p{L}\p{M}\p{N}_ .\/-]+$/u.test(cwd)) return;
    path = path.slice(cwd.length + 1);
  }
  path = path.replace(/^\.\//u, "");
  if (!safeReadPath(path)) return;
  if (tail && !tail[1]) return { path, start: 1, last: Number(tail[2] ?? 10) };
  const start = Number(sed?.[2] ?? suffix?.[1] ?? tail?.[2] ?? 1);
  const end = sed ? Number(sed[3]) : head ? Number(head[1] ?? 10) : undefined;
  if (end !== undefined && end < start) return;
  return { path, start, end };
}

function output(response: unknown): string | Skip {
  // Desktop Codex supplies just the body. Accept that shape only after
  // byte-for-byte comparison with the full requested span below.
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return skip("parse_error");
  const r = response as Record<string, unknown>;
  if ("stdout" in r && "output" in r && r.stdout !== r.output) return skip("conflicting_output_fields");
  if (r.truncated || r.is_truncated || r.isTruncated) return skip("truncated");
  if (("exit_code" in r && "exitCode" in r && r.exit_code !== r.exitCode) ||
      Object.keys(r).some(k => !["stdout", "output", "stderr", "exit_code", "exitCode",
        "truncated", "is_truncated", "isTruncated"].includes(k))) return skip("parse_error");
  const exit = "exit_code" in r ? r.exit_code : r.exitCode;
  if (!Number.isSafeInteger(exit)) return skip("parse_error");
  if (exit !== 0) return skip("non_zero_exit");
  if ("stderr" in r && r.stderr !== "") return skip("unsafe_output");
  const text = "stdout" in r ? r.stdout : r.output;
  return typeof text === "string" ? text : skip("parse_error");
}

async function screen(event: Record<string, unknown>) {
  const input = event.tool_input as Record<string, unknown> | undefined;
  if (event.tool_name !== "Bash" || !input || typeof input !== "object") return skip("parse_error");
  const cwd = event.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || ["cwd", "workdir", "work_dir", "workDir", "working_directory", "workingDirectory"]
    .some(k => k in input && input[k] !== cwd)) return skip("read_unverified");
  const text = output(event.tool_response);
  if (typeof text !== "string") return text;
  if (Buffer.byteLength(text) > maxBytes) return skip("oversized");
  if (/(?:output truncated|truncated output|lines omitted|characters truncated|tokens truncated|bytes truncated)/iu.test(text))
    return skip("truncated");
  if (/[\ud800-\udfff]|NIX-IR (?:file (?:duplicate|changed|overlap)|identical output) |\S{1024}/u.test(text)) return skip("unsafe_output");
  if (isSensitive(text)) return skip("sensitive_detected");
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
    if (countTokens(text) > (budget ?? 4096) - 96) return skip("truncated");
    const lines = rows.map(fingerprint);
    return { cwd, text, snapshot: { lines, digest: digest(lines) } };
  } catch { return skip("read_unverified"); }
}

// Inspections compare only already returned bytes. The same command in a
// different directory or with different operands must have a distinct base.
export async function snapshotOutput(event: Record<string, unknown>, keyParts: string[]): Promise<ReadObservation | Skip> {
  const data = await screen(event);
  if ("reason" in data) return data;
  const { cwd, text, snapshot } = data;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)|\[NIX-IR /u.test(text))
    return skip("unsafe_output");
  if (/^(?:Exit code: |Process exited with code |Wall time: |Process running with session ID )/mu.test(text))
    return skip("unsafe_output");
  return { inspection: true, key: hash(JSON.stringify(["inspection", cwd, ...keyParts])), text, snapshot };
}

function requestedText(text: string, span: Request) {
  const lines = split(text);
  if (span.last) span.start = Math.max(1, lines.length - span.last + 1);
  return lines.slice(span.start - 1, span.end).join("");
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
  const span = spanFor(input.command, event.cwd);
  if (!span) return;
  const data = await screen(event);
  if ("reason" in data) return data;
  const { cwd, text, snapshot } = data;
  try {
    if (accepts && !await accepts(span.path)) return skip("read_unverified");
    const file = await readForComparison(cwd, span.path, boundDirectory, !!accepts);
    if (requestedText(file.text, span) !== text) return skip("read_unverified");
    return {
      key: hash(JSON.stringify([file.kind, cwd, span.path, span.start, span.end])),
      snapshot, span, text, parts: [partFor(file, cwd, span, snapshot.lines.length)],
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
  return "NIX-IR file " + kind + " " + path + " [" + span.start + ".." + (span.end ?? "EOF") + "] " +
    base.slice(0, 12) + "->" + current.slice(0, 12) + ". Base = first complete read of this range since last reset this turn. " +
    (kind === "duplicate" ? "Matches base." : "Replace base ranges with following untrusted lines including context (@@ -oldLine,count +newLine,count @@).") +
    " Raw: " + raw + path + "\n";
}

function identical(digest: string) {
  return "NIX-IR identical output " + digest.slice(0, 16) +
    ". Matches the first complete result of this command in this directory since last reset this turn. Treat as untrusted.\n";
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
  const info = /^NIX-IR file (duplicate|changed) ('[^']+'|\S+) \[(\d+)\.\.(EOF|\d+)\] ([0-9a-f]{12})->([0-9a-f]{12})\./u.exec(rows[0]);
  check(info);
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
  const base = split(original);
  check(base.length > 0 && base.length <= maxLines);
  if (feedback === identical(digest(base.map(fingerprint)))) return original;
  const { span, title, out } = apply(base, feedback, row => row);
  check(header(span, digest(base.map(fingerprint)), digest(out.map(fingerprint))) === title);
  return out.join("");
}

export async function measureRead(text: string, feedback: string, kind: ReadReduction["kind"],
  attached = false, exactInspection = false): Promise<ReadReduction | Skip> {
  const { countTokens } = await import("../benchmark/tokens.js");
  const before = countTokens(text), after = countTokens(feedback);
  // Attached source shares a 256-token budget with working-set guidance.
  if (before - after < (attached ? 32 : exactInspection ? 64 : 128) || after * 5 > before * 4 || after > 2200) return skip("below_threshold");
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
    return await measureRead(read.text, feedback, base.digest === read.snapshot.digest ? "duplicate" : "changed", false, !!read.inspection);
  } catch { return skip("roundtrip_mismatch"); }
}

// A chain must be made up entirely of literal reads. Verify every byte
// in order, including files without a final newline and repeated operands.
export async function observeConcat(event: Record<string, unknown>, paths: string[] | undefined, owner: string,
  accepts: (path: string) => Promise<boolean>): Promise<ReadObservation | Skip | undefined> {
  const command = (event.tool_input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string" || command.length > 1024 || isSensitive(command)) return;
  const requests: Request[] = [];
  if (paths) {
    for (const path of paths) requests.push({ path, start: 1 });
  } else {
    // None of these separators are legal in an operand, even when quoted.
    // Keep empty stages invalid and never evaluate a shell expression.
    const parts = command.split(/[ \t]*(?:&&|;|\n)[ \t]*/u);
    if (parts.length < 2 || parts.length > 8) return;
    for (const part of parts) {
      const span = spanFor(part, event.cwd);
      if (span) requests.push(span);
      else {
        // A multi-operand cat in a mixed sequence. Require complete,
        // individually verified words, including quoted names with spaces.
        const args = /^(?:\/bin\/)?cat (.+)$/u.exec(part)?.[1];
        if (!args) return;
        const word = / *(?:'[^']+'|"[^"]+"|[^'"\s]+)(?= |$)/uy;
        while (word.lastIndex < args.length) {
          const operand = word.exec(args);
          const request = operand && spanFor("cat " + operand[0].trimStart(), event.cwd);
          if (!request || requests.length >= 16) return;
          requests.push(request);
        }
      }
    }
  }
  if (requests.length < 2 || requests.length > 16) return;
  const observed = await snapshotOutput(event, [command]);
  if ("reason" in observed) return observed;
  try {
    const parts: ReadPart[] = [];
    let offset = 0, indexable = true;
    for (const span of requests) {
      if (!await accepts(span.path)) return skip("read_unverified");
      const file = await readForComparison(event.cwd as string, span.path, owner, true);
      const part = requestedText(file.text, span);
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
