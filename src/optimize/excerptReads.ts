import { createHash } from "node:crypto";
import { isSensitive } from "../compress/rules.js";
import { digest, excerptSource, fingerprint, split } from "./fileReads.js";
import { safeReadPath } from "./focus.js";
import type { ReadBase, ReadCoordinates } from "./project.js";

// One per turn. Ordinary file and inspection keys hash JSON arrays.
const file = createHash("sha256").update("NIX-IR supplied source").digest("hex");
export const isExcerptBase = (key: string) => key === file;

// Decode only the final source JSON, after narrowing to an anchored window.
// Never seed from all matched lines, omitted spans, extra contracts or hints.
function blocks(fields: unknown[]): unknown[] {
  if (fields.length === 1 && typeof fields[0] === "string") {
    const result = [];
    for (const row of fields[0].split("\n")) {
      if (/^… omitted \d+-\d+$/u.test(row)) continue;
      const match = /^([1-9]\d{0,5}):(.*)$/u.exec(row);
      if (!match) return [];
      result.push([Number(match[1]), match[2]]);
    }
    return result;
  }
  return typeof fields[0] === "number" ? [fields] : fields;
}

export function excerptBase(cwd: string, excerpt: string, sources: ReadonlyMap<string, string>):
Omit<ReadBase, "id"> | undefined {
  if (Buffer.byteLength(excerpt) > 7400) return;
  let data: unknown;
  try { data = JSON.parse(excerpt); } catch { return; }
  if (!Array.isArray(data)) return;
  const entries = typeof data[0] === "string" ? [data] : data;
  if (!entries.length || entries.length > 4) return;
  const seen = new Set<string>(), lines: string[] = [], ranges: ReadCoordinates[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) return;
    const [path, ...fields] = entry;
    if (typeof path !== "string" || !safeReadPath(path) || seen.has(path)) return;
    seen.add(path);
    const text = sources.get(path);
    if (!text || isSensitive(text)) return;
    const source = excerptSource(cwd, path, text), rows = split(text);
    const items = blocks(fields);
    if (!items.length) return;
    let next = 1;
    for (const block of items) {
      if (!Array.isArray(block) || block.length !== 2) return;
      const [start, body] = block;
      if (!Number.isSafeInteger(start) || start < next || typeof body !== "string") return;
      const supplied = body.split("\n");
      if (lines.length + supplied.length > 1024) return;
      // Prompt rows omit their terminators. Only accept the exact LF
      // convention stated by the replacement, never infer CRLF or EOF.
      for (const [i, line] of supplied.entries()) {
        const row = rows[start - 1 + i];
        if (line + "\n" !== row || line.includes("\r")) return;
        lines.push(fingerprint(row));
      }
      const previous = ranges.at(-1);
      if (previous?.source === source && next === start) previous.size += supplied.length;
      else ranges.push({ source, start, size: supplied.length });
      if (ranges.length > 16) return;
      next = start + supplied.length;
    }
  }
  return { file, snapshot: { lines, digest: digest(lines) }, ranges };
}
