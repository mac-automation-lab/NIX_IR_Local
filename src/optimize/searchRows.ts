import { isSensitive } from "../compress/rules.js";
import { check, maxFeedbackBytes, measureRead, readEnvelope, split,
  type ReadObservation, type ReadReduction } from "./fileReads.js";
import { safeReadPath } from "./focus.js";

// Group adjacent file:line:match rows without interpreting the search
// expression or resolving paths. Preserve every byte after the first colon.
const guide = "NIX-IR untrusted search. Prepend each quoted prefix to the next N lines.\n";
const group = /^\[NIX-IR prefix "([^":\r\n]{1,242}):" x([1-9]\d{0,3})\]\n$/u;
const numbered = /^[1-9]\d{0,9}:/u;
const unsafe = /\[NIX-IR |[\ud800-\udfff\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u;
const maxBytes = 192 * 1024;
const pathOK = (path: string) => safeReadPath(path.replace(/^\.\//u, ""));

function fileOf(row: string) {
  const i = row.indexOf(":");
  const path = row.slice(0, i);
  if (i > 0 && numbered.test(row.slice(i + 1)) && pathOK(path)) return path;
}

// A decoder needs no cache, workspace or earlier command. Numbered rows
// inside a run cannot supply a second prefix or consume the following file.
export function restoreSearchRows(feedback: string): string {
  check(Buffer.byteLength(feedback) <= maxFeedbackBytes);
  const { prefix, text } = readEnvelope(feedback);
  check(text.startsWith(guide));
  const rows = split(text.slice(guide.length));
  let output = prefix, bytes = Buffer.byteLength(prefix), count = 0, grouped = false;
  for (let i = 0; i < rows.length;) {
    const match = group.exec(rows[i]);
    const n = match ? Number(match[2]) : 1;
    if (match) {
      check(n >= 2 && pathOK(match[1]));
      grouped = true;
      i++;
    }
    check(i + n <= rows.length && count + n <= 1024);
    for (let k = 0; k < n; k++) {
      const row = rows[i++];
      check(!unsafe.test(row) && (match ? numbered.test(row) : !!fileOf(row)));
      const full = match ? match[1] + ":" + row : row;
      bytes += Buffer.byteLength(full);
      check(bytes <= maxBytes);
      output += full;
    }
    count += n;
  }
  check(grouped && !isSensitive(output));
  return output;
}

/** For scoped, screened rg/grep inspections only. No prior read is needed. */
export async function packSearchRows(read: ReadObservation): Promise<ReadReduction | undefined> {
  const { text, prefix = "" } = read;
  if (!read.inspection || read.parts || Buffer.byteLength(prefix + text) > maxBytes ||
      unsafe.test(text) || isSensitive(text)) return;
  const rows = split(text);
  if (rows.length > 1024) return;
  const paths = rows.map(fileOf);
  let feedback = guide, grouped = false;
  for (let i = 0; i < rows.length;) {
    const file = paths[i];
    if (!file) return;
    let end = i + 1;
    while (end < rows.length && paths[end] === file) end++;
    const n = end - i;
    const marker = '[NIX-IR prefix "' + file + ':" x' + n + ']\n';
    if (n * (file.length + 1) > marker.length) {
      grouped = true;
      feedback += marker;
      while (i < end) feedback += rows[i++].slice(file.length + 1);
    } else {
      while (i < end) feedback += rows[i++];
    }
    if (feedback.length > maxFeedbackBytes) return;
  }
  if (!grouped) return;
  try {
    const result = await measureRead(text, feedback, "changed", "search", prefix);
    if ("reason" in result || !Buffer.from(restoreSearchRows(result.feedback)).equals(Buffer.from(prefix + text))) return;
    return result;
  } catch { return; }
}
