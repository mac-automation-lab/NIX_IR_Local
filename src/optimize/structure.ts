import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type TS from "typescript";
import { isSensitive } from "../compress/rules.js";
import { safePath, safeEditIndex } from "./focus.js";

// All offsets refer to the checked, current source. A reference has start = -1.
// Neither identifiers nor module specifiers are copied into the persistent index.
type Entry = [from: number, to: number, line: number, start: number, end: number,
  importFrom: number, importTo: number, callable: 0 | 1];
type Result = { focused?: true; text: string; partial: boolean; hits: string[]; cached: boolean; imports: string[] };
const maxCache = 128 * 1024, maxText = 6144, maxLines = 96;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const identifier = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u;

async function slot(root: string, project: string, path: string) {
  if (!process.getuid || !isAbsolute(root) || !/^[a-f0-9]{64}$/u.test(project)) return;
  const base = join(root, ".v3");
  const dir = join(base, project);
  for (const d of [root, base, dir]) {
    if (d !== root) await mkdir(d, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(d);
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) return;
  }
  // Direct-mapped slots bound each project's index to 64 files without a
  // separate journal or eviction scan. A collision is an ordinary cache miss.
  return join(dir, (parseInt(hash(path).slice(0, 2), 16) % 64) + ".json");
}

async function load(file: string, key: string, size: number, lines: number) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = await handle.stat();
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid!() || s.mode & 0o077 || s.size > maxCache) return null;
    const { digest, entries } = JSON.parse(await handle.readFile("utf8"));
    if (!Array.isArray(entries) || digest !== hash(key + JSON.stringify(entries))) return;
    for (const row of entries) {
      if (!Array.isArray(row) || row.length !== 8 || (row[7] !== 0 && row[7] !== 1) || !row.every(Number.isSafeInteger)) return;
      const [a, b, line, start, end, m, n] = row;
      if (a < 0 || a >= b || b > size || line < 0 || line >= lines || start < -1 ||
        start > line || end < line || end >= lines || m < 0 || n < m || n > size) return;
    }
    return entries as Entry[];
  } catch (error) {
    // Regenerate absent or corrupt entries. Leave unsafe slots untouched.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    return null;
  } finally { await handle?.close(); }
}

async function save(file: string, key: string, entries: Entry[]) {
  if (entries.length > 8192) return;
  const data = JSON.stringify({ digest: hash(key + JSON.stringify(entries)), entries });
  if (Buffer.byteLength(data) > maxCache) return;
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  }
  finally { await rm(temp, { force: true }); }
}

// No program, workspace tsconfig, module resolution or evaluation. Match
// lexical references, without claiming scope-aware semantic resolution.
async function parse(path: string, source: string): Promise<Entry[] | undefined> {
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if ((file as TS.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return;
  const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line;
  const entries: Entry[] = [];
  function visit(node: TS.Node) {
    if (ts.isIdentifier(node)) {
      const p = node.parent;
      const from = node.getStart(file), at = line(from);
      let section: TS.Node | undefined, m = 0, n = 0;
      if (ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportSpecifier(p)) {
        section = ts.findAncestor(node, ts.isImportDeclaration);
        if (section && ts.isImportDeclaration(section) && ts.isStringLiteral(section.moduleSpecifier)) {
          m = section.moduleSpecifier.getStart(file) + 1;
          n = section.moduleSpecifier.end - 1;
        }
      } else if (ts.isVariableDeclaration(p) && p.name === node) {
        section = ts.isVariableStatement(p.parent.parent) ? p.parent.parent : p;
      } else if ((ts.isClassDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isInterfaceDeclaration(p)
        || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) || ts.isMethodDeclaration(p)
        || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isPropertyDeclaration(p)
        || ts.isPropertyAssignment(p) || ts.isMethodSignature(p)) && p.name === node) {
        section = p;
      }
      const callable = section && (
        ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.body) ||
        (ts.isVariableDeclaration(p) && p.initializer &&
          (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))));
      entries.push([from, node.end, at, section ? line(section.getStart(file)) : -1,
        section ? line(section.end - 1) : at, m, n, callable ? 1 : 0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return entries;
}

function literal(lines: string[], wanted: Set<string>) {
  const entries: Entry[] = [];
  let offset = 0;
  lines.forEach((line, at) => {
    for (const match of line.matchAll(/[\p{L}\p{N}\p{M}_$]+/gu)) {
      if (wanted.has(match[0])) entries.push([offset + match.index, offset + match.index + match[0].length, at, -1, at, 0, 0, 0]);
    }
    offset += line.length + 1;
  });
  return entries;
}

/** A numbered working set for a source already authorized and verified by trackedText. */
export async function structure(root: string, projectKey: string, path: string, source: string, symbols: string[],
  declarationsFirst = false, editName?: string, hasContracts = false): Promise<Result> {
  const empty: Result = { text: "", partial: true, hits: [], cached: false, imports: [] };
  if (!safePath(path) || !source || Buffer.byteLength(source) > 192 * 1024 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u.test(source)) return empty;
  const restricted = isSensitive(source);
  if (restricted && (!editName || !safeEditIndex(source))) return empty;
  const wanted = new Set(symbols.filter(s => s.length <= 128 && identifier.test(s)).slice(0, 24));
  if (!wanted.size) return empty;
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let index: Entry[] | undefined;
  if (/\.[cm]?[jt]sx?$/iu.test(path)) {
    const file = await slot(root, projectKey, path).catch(() => undefined);
    const key = hash(JSON.stringify([2, projectKey, path, source]));
    const hit = file && await load(file, key, source.length, lines.length).catch(() => null);
    if (hit) {
      index = hit;
      empty.cached = true;
    } else {
      index = await parse(path, source).catch(() => undefined);
      if (file && hit !== null && index) await save(file, key, index).catch(() => {});
    }
  }
  const entries = index ?? literal(lines, wanted);
  const name = ([from, to]: Entry) => source.slice(from, to);
  const matches = entries.filter(e => wanted.has(name(e)));
  if (!matches.length) return empty;

  const selected = new Set<number>();
  const render = () => {
    const output = [];
    let next = 0;
    for (const i of [...selected].sort((a, b) => a - b)) {
      if (next < i) output.push("… omitted " + (next + 1) + "-" + i);
      output.push((i + 1) + ":" + lines[i].replace(/\r$/u, ""));
      next = i + 1;
    }
    if (next < lines.length) output.push("… omitted " + (next + 1) + "-" + lines.length);
    return output.join("\n");
  };
  function include(start: number, end: number) {
    if (end - start >= maxLines) return false;
    const added = [];
    for (let i = Math.max(start, 0); i <= Math.min(end, lines.length - 1); i++) {
      if (!selected.has(i)) { added.push(i); selected.add(i); }
    }
    if (selected.size <= maxLines && Buffer.byteLength(render()) <= maxText) return true;
    for (const i of added) selected.delete(i);
    return false;
  }
  // A single explicitly named edit in a larger typed file does not need
  // every use site, import or nearby declaration. Never select an overload,
  // a lexical fallback or an ambiguous property as a unique edit target.
  if (editName && index && (hasContracts || lines.length >= 40)) {
    const decls = matches.filter(e => name(e) === editName && e[3] >= 0 && !e[5]);
    if (decls.length === 1 && decls[0][7]) {
      const [, , , start, end] = decls[0];
      if (restricted && isSensitive(lines.slice(start, end + 1).join("\n"))) return empty;
      if (end - start < 24 && include(start, end) && !isSensitive(render()))
        return { ...empty, focused: true, hits: [editName], text: render() };
      // For long declarations require an unambiguous second anchor from
      // the request. Preserve the signature and mark all gaps explicitly.
      const focus = [...new Set(matches.filter(e => e[2] > start && e[2] < end && name(e) !== editName)
        .map(e => e[2]))];
      if (end - start >= 24 && focus.length === 1 && include(start, start) &&
          include(Math.max(start, focus[0] - 3), Math.min(end, focus[0] + 3)) && !isSensitive(render()))
        return { ...empty, focused: true, hits: [editName], text: render() };
      selected.clear();
    }
  }
  if (restricted) return empty;
  // Keep complete targets ahead of dependencies and use sites. A very large
  // declaration can still show its signature, with explicit missing ranges.
  for (const [, , at, start, end] of matches.filter(e => e[3] >= 0).slice(0, 32)) {
    if (!include(start, end)) include(at - 1, at + 3);
  }
  const direct = new Set(entries.filter(e => e[3] < 0 && selected.has(e[2])).map(name));
  for (const e of entries.filter(e => e[3] >= 0 && direct.has(name(e))).slice(0, 24)) include(e[3], e[4]);
  const declarations = new Set(matches.filter(e => e[3] >= 0 && selected.has(e[2])).map(name));
  for (const [, , at] of matches.filter(e => !declarationsFirst || !declarations.has(name(e))).slice(0, 8)) {
    if (!selected.has(at)) include(at - 2, at + 3);
  }
  const hits = [...new Set(matches.filter(e => selected.has(e[2])).map(name))];
  if (!hits.length) return empty;
  const imports = new Set<string>();
  for (const [, , at, , , m, n] of entries) {
    if (m && selected.has(at) && n - m <= 240) {
      const specifier = source.slice(m, n);
      if (/^\.{1,2}\/[\p{L}\p{M}\p{N}_./-]+$/u.test(specifier)) imports.add(specifier);
    }
  }
  return { text: render(), hits, imports: [...imports], partial: selected.size < lines.length, cached: empty.cached };
}
