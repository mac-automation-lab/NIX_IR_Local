import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import { isSensitive } from "../compress/rules.js";
import { assertSafe, IRFailure } from "../schema/safety.js";

const maxFile = 192 * 1024;
const maxReply = 16 * 1024;
const maxLines = 80;
const lineNumber = z.number().int().min(1).max(maxFile + 1);
const query = z.object({
  path: z.string().min(1).max(240),
  symbol: z.string().max(128).regex(/^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u).optional(),
  start: lineNumber.optional(),
  end: lineNumber.optional(),
  diff: z.boolean().optional(),
}).strict().refine(q => {
  const range = q.start != null || q.end != null;
  return Number(range) + Number(!!q.symbol) + Number(!!q.diff) <= 1 && (!q.start || !q.end || q.start <= q.end);
});
type Query = z.infer<typeof query>;
const requestSchema = z.object({
  files: z.array(query).min(1).max(5),
  context: z.number().int().min(0).max(12).default(3),
}).strict();

const source = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|rb|java|kt|kts|scala|php|swift|[ch](?:pp|xx)?|cs|m|mm|vue|svelte|html|s?css|sh|sql|md|json)$/iu;
const privatePath = /(?:^|[./ _-])(?:secrets?|private|credentials?|passwords?|passwd|api[-_]?keys?|tokens?|certs?|env|node_modules|id_rsa)(?:$|[./ _-])/iu;

function reject(): never {
  throw new IRFailure("FOCUS_UNAVAILABLE", "focus");
}

function literalPath(path: string) {
  return Buffer.byteLength(path) <= 240 && !privatePath.test(path)
    && path.split("/").every(part => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(part) && part === part.trim());
}

export function safePath(path: string) {
  return source.test(path) && literalPath(path);
}

// Extra text formats are only for checking already returned tool results.
// Prefetch, explicit focus and Git diffs keep their original file types.
export function safeReadPath(path: string) {
  return (source.test(path) || /\.(?:txt|markdown|mdx|rst)$/iu.test(path)) && safeReadOperand(path);
}

export function safeReadOperand(path: string) {
  return literalPath(path)
    && !/(?:^|[./ _-])(?:keys?|id_ed25519|id_ecdsa|passphrases?|cookies?|sessions?|keystore|wallet|mnemonic|auth|비밀번호|암호|인증키|비밀키)(?:$|[./ _-])/iu.test(path)
    && !isSensitive(path);
}

// Do not resolve binaries from a project, inherit GIT_DIR/GIT_INDEX_FILE or
// allow on-demand object fetches. Neither command runs a shell.
const options = {
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  timeout: 3000, killSignal: "SIGKILL" as const, maxBuffer: maxFile * 4,
};

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("/usr/bin/git", [
    "--literal-pathspecs", "--no-optional-locks", "--no-pager", "--no-replace-objects",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { ...options, cwd });
  if (r.error || r.status !== 0) reject();
  return r.stdout;
}

// Stop at the first repository marker. Don't let a redirected worktree or
// a home-directory dotfiles repository silently widen the selected project.
async function findProject(cwd: string) {
  const home = await realpath(homedir());
  for (let dir = await realpath(cwd); dir !== home && dir !== dirname(dir); dir = dirname(dir)) {
    const marker = await lstat(join(dir, ".git")).catch(error => {
      if (error.code !== "ENOENT") reject();
    });
    if (!marker) continue;
    if (!marker.isDirectory() && !(marker.isFile() && marker.size <= 4096)) reject();
    const [top, db] = git(dir, "rev-parse", "--show-toplevel", "--absolute-git-dir").toString().split("\n");
    if (top !== dir || !db || await realpath(db) !== db) reject();
    if (marker.isFile()) {
      // A legitimate linked worktree points back to this .git file.
      const pointer = await open(join(db, "gitdir"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const info = await pointer.stat();
        if (!info.isFile() || info.size > 4096 || (await pointer.readFile("utf8")).trimEnd() !== join(dir, ".git")) reject();
      } finally {
        await pointer.close();
      }
    }
    if (!(await lstat(join(db, "index"))).isFile()) reject();
    return dir;
  }
}

// A relative import may cross a nested repository boundary even when
// both files live inside one active workspace. Require the same checkout.
export async function sameCheckout(left: string, right: string) {
  const base = await findProject(left);
  return !!base && (left === right || base === await findProject(right));
}

// Use the same marker checks before giving a nested-workspace Git hint.
export async function outsideCheckout(cwd: string) {
  return (await findProject(cwd)) === undefined;
}

async function project(cwd: string) {
  return await findProject(cwd) ?? reject();
}

// Only for locating one named function in typed code. An identifier
// reference elsewhere in the file is not a credential value. Keep the full
// secret scan for literals, assignments, unrecognized metadata and output.
export function safeEditIndex(source: string) {
  const scanned = source
    // A compiler cancellation interface initialized with an object is not
    // an API credential. Keep scanning the initializer and the actual excerpt.
    .replace(/^([ \t]*const[ \t]+)token:[ \t]*(?:[a-zA-Z_$][\w$]*\.)?CancellationToken[ \t]*=[ \t]*\{[ \t]*$/gmu, "$1cancel = {")
    .replace(/\btypeof\s+[a-zA-Z_$][\w$]*\.session_id\s*===\s*["']string["']/gu, "typeCheck")
    .replace(/\b([a-zA-Z_$][\w$]*)\.session_id\b(?=\s*(?:[,\])]|as\s+string\b))/gu, "$1.field")
    .replace(/\bsession_id:\s*(?:sessionId|session)(?=\s*[,}])/gu, "field: value")
    .replace(/\bsessionId(?=:\s*string\s*[,)]|\s*\))/gu, "field")
    .replace(/^(\s*\/\/[^\n"'`:=]*)\bsession id(?=, )/gmu, "$1field");
  return !isSensitive(scanned);
}

function plain(data: Buffer, editIndex = false) {
  if (data.length > maxFile) reject();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u.test(text)
      || (isSensitive(text) && (!editIndex || !safeEditIndex(text)))) reject();
  return text;
}

// Compare raw bytes to the index without invoking repository-defined clean,
// smudge, external diff or textconv commands. Reuse the checked open FD so a
// path substitution cannot redirect diff. Exit 1 is a normal difference.
function changes(root: string, oid: string, fd: number, context: number) {
  const size = Number(git(root, "cat-file", "-s", oid));
  if (!Number.isSafeInteger(size) || size < 0 || size > maxFile) reject();
  const input = git(root, "cat-file", "blob", oid);
  plain(input);
  const r = spawnSync("/usr/bin/diff", ["-U", String(context), "-L", "index", "-L", "worktree", "-", "/dev/fd/3"], {
    ...options, cwd: root, input, stdio: ["pipe", "pipe", "pipe", fd],
  });
  if (r.error || (r.status !== 0 && r.status !== 1)) reject();
  return plain(r.stdout);
}

function excerpt(q: Query, content: string, context: number, budget: number) {
  const lines = content.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  // A literal identifier, not a user-supplied expression. Include matched
  // line numbers and merge overlapping windows in original source order.
  const selected = new Set<number>();
  let matches = 0;
  if (q.symbol) {
    const word = new RegExp("(?<![\\p{L}\\p{N}\\p{M}_$])" + q.symbol.replaceAll("$", "\\$") +
      "(?![\\p{L}\\p{N}\\p{M}_$])", "u");
    for (const [i, line] of lines.entries()) {
      if (!word.test(line)) continue;
      matches++;
      for (let j = Math.max(0, i-context); j <= Math.min(i+context, lines.length-1); j++) selected.add(j);
    }
  } else {
    const stop = Math.min(q.end ?? lines.length, lines.length);
    for (let j = (q.start ?? 1)-1; j < stop; j++) selected.add(j);
  }
  const output: string[] = [];
  for (const i of selected) {
    if (output.length >= maxLines) break;
    const line = q.diff ? lines[i] : (i+1) + ":" + lines[i];
    const size = Buffer.byteLength(JSON.stringify(line));
    if (size > budget) break;
    budget -= size;
    output.push(line);
  }
  return {
    path: q.path, ...(q.symbol && { matches }), ...(q.diff && { diff: "index" }),
    text: output.join("\n"), lines: lines.length, omitted: lines.length - output.length,
    clipped: selected.size > output.length,
  };
}

async function read(root: string, q: Query, context: number, editIndex = false) {
  let path = root;
  for (const part of q.path.split("/")) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) reject();
  }
  const entry = git(root, "ls-files", "--stage", "-z", "--", q.path).toString();
  const tracked = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([^\0]+)\0$/u.exec(entry);
  if (!tracked || tracked[2] !== q.path) reject();
  return checkedText(path, q.diff ? { root, oid: tracked[1], context } : undefined, editIndex);
}

async function checkedText(path: string, diff?: { root: string; oid: string; context: number }, editIndex = false) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxFile || await realpath(path) !== path) reject();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || info.dev !== before.dev || info.ino !== before.ino || before.size !== info.size ||
        before.ctimeMs !== info.ctimeMs || before.nlink !== 1) reject();
    const bytes = Buffer.alloc(info.size);
    // Positional read leaves the offset at zero for /dev/fd/3.
    if ((await file.read(bytes, 0, info.size, 0)).bytesRead !== info.size) reject();
    const current = plain(bytes, editIndex && !diff);
    const content = diff ? changes(diff.root, diff.oid, file.fd, diff.context) : current;
    const after = await file.stat();
    const end = await lstat(path);
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs || after.nlink !== 1 ||
        end.dev !== before.dev || end.ino !== before.ino || await realpath(path) !== path) reject();
    return content;
  } finally {
    await file.close();
  }
}

async function exists(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== "ENOENT") reject();
  });
}

// Check only the literal ancestry, never enumerate the workspace. Any Git
// marker (even a broken one), bare repository or ambiguous metadata is a veto.
async function localFile(root: string, path: string) {
  const uid = process.getuid?.();
  if (uid === undefined || root === dirname(root) || root === await realpath(homedir()) ||
      !path.startsWith(root + "/") || !safeReadPath(relative(root, path))) reject();
  let current = root;
  const base = await lstat(root);
  for (const part of ["", ...relative(root, path).split("/")]) {
    if (part) current = join(current, part);
    const info = await lstat(current);
    if (info.uid !== uid || info.dev !== base.dev || info.mode & 0o022) reject();
    if (current === path) {
      if (!info.isFile() || info.nlink !== 1) reject();
      break;
    }
    if (!info.isDirectory()) reject();
  }
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (await exists(join(dir, ".git")) || (await exists(join(dir, "HEAD")) &&
        (await exists(join(dir, "objects")) || await exists(join(dir, "refs"))))) reject();
    if (dir === dirname(dir)) break;
  }
}

/** Only PostToolUse can compare a bounded non-Git file to a tool response.
 * A failed Git check must never downgrade to local-file verification. */
export async function readForComparison(cwd: string, path: string, boundDirectory?: string, allowChildGit = false) {
  if (!safeReadPath(path)) reject();
  const directory = await realpath(cwd);
  const target = join(directory, path);
  if (boundDirectory && !target.startsWith(boundDirectory + "/")) reject();
  let root = await findProject(directory);
  // Only a verified result route may extend a non-Git workspace into a
  // repository. Never let a failed Git check fall back to a local read.
  if (!root && allowChildGit && boundDirectory && dirname(target) !== directory) {
    if (await realpath(dirname(target)) !== dirname(target)) reject();
    root = await findProject(dirname(target));
    if (root && !root.startsWith(boundDirectory + "/")) reject();
  }
  if (root) {
    const repositoryPath = relative(root, target);
    if (!safeReadPath(repositoryPath)) reject();
    return { kind: "git", text: await read(root, { path: repositoryPath }, 0) };
  }
  if (!boundDirectory || cwd !== directory || await realpath(boundDirectory) !== boundDirectory) reject();
  await localFile(boundDirectory, target);
  const text = await checkedText(target);
  await localFile(boundDirectory, target);
  return { kind: "local", text };
}

/** Verify a literal shell path relative to its working directory, not the repository root. */
export async function trackedText(cwd: string, path: string, boundDirectory?: string, editIndex = false) {
  if (!safePath(path)) reject();
  const directory = await realpath(cwd);
  const root = await project(directory);
  const target = join(directory, path);
  if (boundDirectory && !target.startsWith(await realpath(boundDirectory) + "/")) reject();
  const repositoryPath = relative(root, target);
  if (!safePath(repositoryPath)) reject();
  return read(root, { path: repositoryPath }, 0, editIndex && /\.[cm]?tsx?$/iu.test(path));
}

// Diff a checked file using the same cwd-relative convention as trackedText.
export async function trackedDiff(cwd: string, path: string, boundDirectory: string) {
  if (!safePath(path)) reject();
  const directory = await realpath(cwd);
  const root = await project(directory);
  const target = join(directory, path);
  if (!target.startsWith(await realpath(boundDirectory) + "/")) reject();
  const repositoryPath = relative(root, target);
  if (!safePath(repositoryPath)) reject();
  return read(root, { path: repositoryPath, diff: true }, 2);
}

/** Read only explicitly requested tracked files. The caller gates project access. */
export async function focus(cwd: string, request: unknown, boundDirectory?: string) {
  assertSafe(request);
  const parsed = requestSchema.safeParse(request);
  if (!parsed.success || !parsed.data.files.every(q => safePath(q.path))) throw new IRFailure("INVALID_FOCUS", "focus");
  const { files, context } = parsed.data;
  try {
    const root = await project(cwd);
    if (boundDirectory) {
      const prefix = (await realpath(boundDirectory)) + "/";
      if (files.some(q => !join(root, q.path).startsWith(prefix))) reject();
    }
    const budget = Math.floor(maxReply / files.length) - 512;
    const result = [];
    for (const q of files) result.push(excerpt(q, await read(root, q, context), context, budget));
    const reply = { files: result };
    if (Buffer.byteLength(JSON.stringify(reply)) > maxReply) reject();
    return reply;
  } catch {
    // Never expose absolute paths, private text, Git configuration or stderr.
    return reject();
  }
}
