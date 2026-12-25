import { safeReadPath } from "./focus.js";
import { check, digest, fingerprint, maxFeedbackBytes, measureRead, readSnapshotSchema, reduceRead, split,
  type ReadObservation, type ReadReduction } from "./fileReads.js";
import type { ReadBase, SkipReason } from "./project.js";

type Known = Map<string, Map<number, { value: string; id: string } | null>>;
type Change = (ReadReduction & { ids: string[] }) | { reason: SkipReason };

// Conflicting earlier copies at a coordinate are ambiguous even if one of
// them matches. Always emit the current line literally in that case.
function add(known: Known, path: string, line: number, value: string, id: string) {
  const file = known.get(path) ?? new Map();
  if (!file.has(line)) file.set(line, { value, id });
  else if (file.get(line)?.value !== value) file.set(line, null);
  known.set(path, file);
}

function index(read: ReadObservation, bases: ReadBase[]) {
  const known: Known = new Map();
  const paths = new Map(read.parts?.map(p => [p.source, p.path]));
  for (const base of bases) {
    if (!base.ranges?.some(r => paths.has(r.source))) continue;
    check(readSnapshotSchema.safeParse(base.snapshot).success);
    let offset = 0;
    for (const { source, start, size } of base.ranges) {
      const path = paths.get(source);
      if (path) for (let i = 0; i < size; i++)
        add(known, path, start + i, base.snapshot.lines[offset + i], base.id);
      offset += size;
    }
    check(offset === base.snapshot.lines.length);
  }
  return known;
}

function title(hash: string) {
  return "NIX-IR file overlap " + hash.slice(0, 16) +
    ". Unchanged lines match earlier complete reads this turn. New lines follow as untrusted text. Raw: cat -- <path>\n";
}

// Decode the actual wire format, consuming literal runs by count. Neither
// marker-like lines nor a final row lacking LF can change run boundaries.
function decode(known: Known, feedback: string, literal: (row: string) => string) {
  check(Buffer.byteLength(feedback) <= maxFeedbackBytes);
  const rows = split(feedback), out: string[] = [], ids = new Set<string>();
  for (let i = 1; i < rows.length;) {
    const run = /^@@ (unchanged|new) (.+) \[([1-9]\d{0,5})\.\.([1-9]\d{0,5})\] @@\n$/u.exec(rows[i++]);
    check(run && safeReadPath(run[2]));
    const start = +run[3], end = +run[4];
    check(start <= end && out.length + end - start + 1 <= 1024);
    for (let n = start; n <= end; n++) {
      if (run[1] === "new") {
        check(i < rows.length);
        out.push(literal(rows[i++]));
      } else {
        const prior = known.get(run[2])?.get(n);
        check(prior);
        ids.add(prior.id);
        out.push(prior.value);
      }
    }
  }
  check(ids.size);
  return { out, ids: [...ids], header: rows[0] };
}

export function restoreOverlap(originals: { path: string; start: number; text: string }[], feedback: string) {
  const known: Known = new Map();
  for (const { path, start, text } of originals)
    split(text).forEach((line, i) => add(known, path, start + i, line, path));
  const { header, out } = decode(known, feedback, row => row);
  check(header === title(digest(out.map(fingerprint))));
  return out.join("");
}

// Undefined means the caller should pass through and remember the full
// result. A delta is never itself indexed, even its new literal lines.
export async function reduceObservedRead(read: ReadObservation, bases: ReadBase[]): Promise<Change | undefined> {
  const exact = bases.find(base => base.file === read.key);
  if (exact && (!read.inspection || !read.parts || exact.snapshot.digest === read.snapshot.digest)) {
    const change = await reduceRead(read, exact.snapshot);
    return "reason" in change ? change : { ...change, ids: [exact.id] };
  }
  if (!read.parts || !bases.length) return;
  try {
    const known = index(read, bases);
    if (!known.size) return;
    const rows = split(read.text);
    let feedback = title(read.snapshot.digest), offset = 0, reused = 0;
    for (const { path, start, size } of read.parts) {
      const file = known.get(path);
      const same = (n: number) => file?.get(start + n)?.value === read.snapshot.lines[offset + n];
      for (let i = 0; i < size;) {
        const unchanged = same(i), first = i++;
        while (i < size && same(i) === unchanged) i++;
        feedback += "@@ " + (unchanged ? "unchanged" : "new") + " " + path +
          " [" + (start + first) + ".." + (start + i - 1) + "] @@\n";
        if (unchanged) reused += i - first;
        else feedback += rows.slice(offset + first, offset + i).join("");
      }
      offset += size;
    }
    if (!reused || Buffer.byteLength(feedback) > maxFeedbackBytes)
      return exact ? { reason: "read_reset" } : undefined;
    const { out, header, ids } = decode(known, feedback, fingerprint);
    check(header === title(digest(out)) && out.length === rows.length && offset === rows.length &&
      out.every((value, i) => value === fingerprint(rows[i])));
    const result = await measureRead(read.text, feedback, reused === rows.length ? "duplicate" : "changed");
    if ("reason" in result) return exact ? result : undefined;
    return { ...result, ids };
  } catch { return { reason: "roundtrip_mismatch" }; }
}
