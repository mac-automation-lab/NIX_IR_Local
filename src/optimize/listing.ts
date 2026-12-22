import { isSensitive } from "../compress/rules.js";

// Compact file lists already produced by a tool. Never resolve these paths,
// inspect a directory or run a command. One suffix line per original file.
const limit = 196608;
const maxRows = 4096;
const metadata = /^(?:(?:Wall time: [0-9.]+ seconds\r?\n)?Process exited with code |Exit code: )0\r?\n(?:Output:\r?\n)?/u;
const marker = /^\[NIX-IR path prefix "([^"]+\/)" x([1-9]\d{0,3})\]\n$/u;
const lines = (text: string) => text.split(/(?<=\n)/u);

export function listingCommand(command: unknown): boolean {
  if (typeof command !== "string" || command.length > 400 || !/^[\p{L}\p{M}\p{N}_./ -]+$/u.test(command) ||
      command.includes("..") || command.includes(" -- ") || command.endsWith(" --")) return false;
  const simple = command.replace(/^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\//u, "");
  if (isSensitive(simple) || /(?:^| )\/|(?:^|[ /])\.[^/ ]/u.test(simple)) return false;
  return /^(?:rg --files|git ls-files|fd(?: -t f| --type f)?|ls -1)(?: (?!-)[\p{L}\p{M}\p{N}_./-]+)?$/u.test(simple)
    || /^find (?!-)[\p{L}\p{M}\p{N}_./-]+ -type f(?: -print)?$/u.test(simple);
}

function validPath(row: string): boolean {
  const path = row.replace(/\r?\n$/u, "");
  if (path.length > 1024 || path.startsWith("/") || !/^[\p{L}\p{M}\p{N}_.,+@()/ -]+$/u.test(path)) return false;
  const parts = path.replace(/^\.\//u, "").split("/");
  return parts.length <= 32 && parts.every(p => p.length > 0 && p === p.trim() && !p.startsWith("."))
    && !/(?:^|[./ _-])(?:secrets?|credentials?|passwords?|tokens?|private|id_rsa|certs?|api[-_]?keys?|env|pem|p12|key)(?:$|[./ _-])/iu.test(path);
}

type Block = { body: string; repeats: number };

// Each recursive level consumes one more directory segment. Choose the
// shorter of one shared prefix and separate groups, without sorting lines.
function group(rows: string[], begin: number, end: number, depth: number): Block {
  let body = "", repeats = 0;
  for (let i = begin; i < end;) {
    const slash = rows[i].indexOf("/", depth);
    if (slash === -1) { body += rows[i++]; continue; }
    const prefix = rows[i].slice(0, slash + 1);
    let j = i + 1;
    while (j < end && rows[j].startsWith(prefix)) j++;
    const span = rows.slice(i, j);
    if (span.length < 4) body += span.join("");
    else {
      const nested = group(rows, i, j, prefix.length);
      const packed = '[NIX-IR path prefix "' + prefix + '" x' + span.length + ']\n' +
        span.map(row => row.slice(prefix.length)).join("");
      if (packed.length < nested.body.length) {
        body += packed;
        repeats += span.length - 1;
      } else {
        body += nested.body;
        repeats += nested.repeats;
      }
    }
    i = j;
  }
  return { body, repeats };
}

export function expandListing(body: string): string {
  if (body.length > limit) throw Error("Listing too large");
  const preamble = metadata.exec(body)?.[0] ?? "";
  const rows = lines(body.slice(preamble.length));
  let text = preamble, count = 0, prefix = "", left = 0;
  for (const row of rows) {
    const m = marker.exec(row);
    if (m) {
      if (left || +m[2] < 4 || +m[2] > maxRows || m[1].length > 1024) throw Error("Invalid listing run");
      prefix = m[1];
      left = +m[2];
      continue;
    }
    const restored = (left ? prefix : "") + row;
    if (++count > maxRows || text.length + restored.length > limit || !validPath(restored))
      throw Error("Invalid listing path");
    text += restored;
    if (left) left--;
  }
  if (left) throw Error("Incomplete listing");
  return text;
}

export function packListing(text: string): Block | undefined {
  if (text.length > limit) return;
  const preamble = metadata.exec(text)?.[0] ?? "";
  const rows = lines(text.slice(preamble.length));
  if (rows.length > maxRows || !rows.every(validPath)) return;
  const block = group(rows, 0, rows.length, 0);
  if (!block.repeats) return;
  block.body = preamble + block.body;
  if (!Buffer.from(expandListing(block.body)).equals(Buffer.from(text))) throw Error("Listing mismatch");
  return block;
}
