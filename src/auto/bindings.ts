import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { assertSafe, IRFailure } from "../converter/validate.js";
import { createTextStore } from "../host/textStore.js";

export interface Binding {
  directory: string;
  project: string;
  automatic?: true;
}

const marker = z.literal(true);
const override = z.union([
  z.object({ p: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict(),
  z.literal(false),
]);

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new IRFailure("INVALID_BINDING", "auto");
  }
}

function privateToUser(info: Stats) {
  return !process.getuid || (info.uid === process.getuid() && (info.mode & 0o077) === 0);
}

async function registry(root: string, create = false) {
  const base = resolve(root);
  if (create) await mkdir(base, { recursive: true, mode: 0o700 });
  const parent = await inspect(base);
  if (!parent) return undefined;
  if (!parent.isDirectory()) throw new IRFailure("INVALID_BINDING", "auto");
  const dir = join(base, ".bindings");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await inspect(dir);
  if (!info) return undefined;
  if (!info.isDirectory() || !privateToUser(info)) throw new IRFailure("INVALID_BINDING", "auto");
  return dir;
}

// Only the physical directory's digest is stored. A checkout cannot supply its own settings.
function key(directory: string) {
  return createHash("sha256").update(directory).digest("hex");
}

async function read<T>(path: string, schema: z.ZodType<T>) {
  const info = await inspect(path);
  if (!info) return undefined;
  if (!info.isFile() || !privateToUser(info)) throw new IRFailure("INVALID_BINDING", "auto");
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || !privateToUser(stat) || stat.nlink > 1 || stat.size > 256) {
      throw new IRFailure("INVALID_BINDING", "auto");
    }
    const data = schema.parse(JSON.parse(await file.readFile("utf8")));
    assertSafe(data);
    return data;
  } catch (error) {
    // A concurrent disable may have removed the binding after inspection.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new IRFailure("INVALID_BINDING", "auto");
  } finally {
    await file?.close();
  }
}

async function target(cwd: string) {
  const directory = await realpath(cwd);
  if (directory === dirname(directory) || directory === await realpath(homedir())
    || !(await lstat(directory)).isDirectory()) {
    throw new IRFailure("INVALID_DIRECTORY", "auto");
  }
  return directory;
}

async function write(root: string, name: string, value: boolean | { p: string } | string) {
  const dir = await registry(root, true);
  if (!dir) throw new IRFailure("INVALID_BINDING", "auto");
  const path = join(dir, name);
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

// A menu alias is opt-in. Never copy directory names from a checkout.
const menuName = z.string().trim().min(1).max(32).regex(/^[\p{L}\p{N} _.-]+$/u);
function aliasFile(id: string) {
  if (!/^[a-f0-9]{12}$/u.test(id)) throw new IRFailure("INVALID_LABEL", "composer");
  return id + ".menu";
}

export async function setMenuName(root: string, id: string, name?: string) {
  const file = aliasFile(id);
  if (name === undefined) {
    const dir = await registry(root);
    if (dir) await remove(join(dir, file));
    return;
  }
  const checked = menuName.safeParse(name.normalize("NFC"));
  if (!checked.success) throw new IRFailure("INVALID_LABEL", "composer");
  await write(root, file, checked.data);
}

export async function getMenuName(root: string, id: string) {
  const dir = await registry(root);
  if (dir) return read(join(dir, aliasFile(id)), menuName);
}

async function remove(path: string) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new IRFailure("INVALID_BINDING", "auto");
  }
}

export async function setAll(root: string, enabled: boolean): Promise<void> {
  if (enabled) return write(root, "all.json", true);
  const dir = await registry(root);
  if (dir) await remove(join(dir, "all.json"));
}

export async function allEnabled(root: string): Promise<boolean> {
  const dir = await registry(root);
  if (!dir) return false;
  return await read(join(dir, "all.json"), marker) === true;
}

// A second process for independent questions is an opt-in, even on upgrades.
export async function setCompression(root: string, enabled: boolean) {
  if (enabled) return write(root, "compress.json", true);
  const dir = await registry(root);
  if (dir) await remove(join(dir, "compress.json"));
}

export async function compressionEnabled(root: string) {
  const dir = await registry(root);
  return !!dir && await read(join(dir, "compress.json"), marker) === true;
}

export async function composerEnabled(root: string) {
  const dir = await registry(root);
  return !!dir && await read(join(dir, "composer.json"), marker) === true;
}

export async function setComposer(root: string, enabled: boolean) {
  if (enabled) return write(root, "composer.json", true);
  const dir = await registry(root);
  if (dir) await remove(join(dir, "composer.json"));
}

export async function optimizationEnabled(root: string) {
  const dir = await registry(root);
  return !!dir && await read(join(dir, "optimize.json"), marker) === true;
}

export async function setOptimization(root: string, enabled: boolean) {
  if (enabled) return write(root, "optimize.json", true);
  const dir = await registry(root);
  if (dir) await remove(join(dir, "optimize.json"));
}

// The master switch and existing per-folder exclusions still apply. This
// additional opt-out lets an installation retain just the V2 behavior.
export async function v3Enabled(root: string): Promise<boolean> {
  if (process.env.NIX_IR_V3 === "0") return false;
  const dir = await registry(root);
  return !!dir && !await read(join(dir, "no-v3.json"), marker);
}

export async function setV3(root: string, enabled: boolean) {
  if (!enabled) return write(root, "no-v3.json", true);
  const dir = await registry(root);
  if (dir) await remove(join(dir, "no-v3.json"));
}

// The macOS composer exposes a project label, not a filesystem path. Index
// digests in both directions without persisting either the label or the path.
function labelKey(name: string) {
  return key(name.trim().normalize("NFC").toLowerCase());
}

export async function registerLabel(root: string, binding: Binding, label = basename(binding.directory)) {
  if (!label.trim() || label.length > 256) throw new IRFailure("INVALID_LABEL", "composer");
  const file = labelKey(label) + "." + key(binding.directory) + ".label";
  const dir = await registry(root, true);
  if (!dir) return;
  // Without a Git or registered root boundary a future parent exclusion
  // could apply here. Store only the boundary bit, never a pathname.
  const boundary = !!await inspect(join(binding.directory, ".git")) ||
    !!await read(join(dir, key(binding.directory) + ".root"), marker);
  if (await read(join(dir, file), z.boolean()) !== boundary) await write(root, file, boundary);
}

// Unknown labels can use stateless rules in all-project mode only when there
// are no exclusions. Never pool usage counts across ambiguous projects.
export async function composerScope(root: string, label: string): Promise<string | undefined> {
  const dir = await registry(root);
  if (!dir || !await composerEnabled(root) || !await compressionEnabled(root)) return;
  const files = await readdir(dir);
  const names = files.filter(n => n.startsWith(labelKey(label) + ".") && /^[0-9a-f]{64}\.[0-9a-f]{64}\.label$/.test(n));
  if (names.length > 1) return;
  let unbounded = "";
  if (names.length === 1 && label.trim()) {
    const id = names[0].split(".")[1];
    const boundary = await read(join(dir, names[0]), z.boolean());
    if (boundary === undefined) return;
    const local = await read(join(dir, id + ".json"), override);
    if (local === false || !local && !await allEnabled(root)) return;
    if (local || boundary) return id;
    unbounded = id;
  }
  if (!await allEnabled(root)) return;
  for (const name of files.filter(n => /^[0-9a-f]{64}\.json$/.test(n))) {
    if (await read(join(dir, name), override) === false) return;
  }
  return unbounded;
}

/** Root boundaries are independent of manual bindings and opt-outs. */
export async function registerRoot(root: string, cwd: string): Promise<void> {
  const directory = await target(cwd);
  await write(root, key(directory) + ".root", true);
}

export async function enable(root: string, cwd: string, project: string): Promise<Binding> {
  const directory = await target(cwd);
  const { state } = await createTextStore(root).load(project);
  if (!state.spec) throw new IRFailure("NOT_FOUND", "auto");
  await write(root, key(directory) + ".json", { p: project });
  return { directory, project };
}

/** Remove the exact override and resume normal inheritance. */
export async function reset(root: string, cwd: string): Promise<boolean> {
  const dir = await registry(root);
  if (!dir) return false;
  return remove(join(dir, key(await target(cwd)) + ".json"));
}

export async function disable(root: string, cwd: string): Promise<boolean> {
  const dir = await registry(root);
  if (!dir) return false;
  const name = key(await target(cwd)) + ".json";
  const path = join(dir, name);
  if (await read(path, override) === false) return false;
  if (!await read(join(dir, "all.json"), marker)) return remove(path);
  await write(root, name, false);
  return true;
}

export async function lookup(root: string, cwd: string, readScope?: string): Promise<Binding | undefined> {
  const dir = await registry(root);
  if (!dir) return undefined;
  const home = await realpath(homedir());
  const start = await realpath(cwd);
  if (start === home || start === dirname(start)) return undefined;
  if (readScope && start !== readScope && !start.startsWith(readScope + "/")) return undefined;
  if (!(await lstat(start)).isDirectory()) throw new IRFailure("INVALID_DIRECTORY", "auto");
  let directory = start;
  for (let current = start; current !== home && current !== dirname(current); current = dirname(current)) {
    const id = key(current);
    const local = await read(join(dir, id + ".json"), override);
    if (local === false) return undefined;
    if (local) return { directory: current, project: local.p };
    if (await inspect(join(current, ".git")) || await read(join(dir, id + ".root"), marker)) {
      directory = current;
      break;
    }
    // A read from an unregistered non-Git workspace may name a descendant.
    // Use the active project only as a fallback. Keep walking so exclusions,
    // bindings and boundaries above or below it still take precedence.
    if (current === readScope) directory = current;
  }
  if (!await read(join(dir, "all.json"), marker)) return undefined;
  return { directory, project: "auto-" + key(directory).slice(0, 32), automatic: true };
}

// Menu-only discovery. Never walk into a workspace from a config entry.
// Return both identities because a folder can have pre-binding automatic history.
export async function menuBindings(root: string, directory: string): Promise<Binding[]> {
  const hash = key(directory);
  const candidates: Binding[] = [{ directory, project: "auto-" + hash.slice(0, 32), automatic: true }];
  const dir = await registry(root);
  if (dir) {
    const local = await read(join(dir, hash + ".json"), override);
    if (local) candidates.push({ directory, project: local.p });
  }
  return candidates;
}

// Used only to find the submitter of an existing Bash result. Never used
// for prefetched files, project notes, or permission to execute a command.
export async function* implicitParents(root: string, start: string) {
  const dir = await registry(root);
  const uid = process.getuid?.();
  if (!dir || uid === undefined || await realpath(start) !== start) return;
  const home = await realpath(homedir());
  const dev = (await lstat(start)).dev;
  let crossedGit = false;
  for (let child = start, depth = 0; depth < 12; child = dirname(child), depth++) {
    const parent = dirname(child);
    if (child === home || parent === home || parent === dirname(parent)) return;
    const id = key(child);
    if (await inspect(join(dir, id + ".json")) || await inspect(join(dir, id + ".root"))) return;
    for (const path of [child, parent]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== uid || info.dev !== dev || info.mode & 0o022) return;
    }
    const git = await inspect(join(child, ".git"));
    if (git) {
      if (crossedGit || !git.isDirectory() || git.uid !== uid || git.dev !== dev || git.mode & 0o022) return;
      crossedGit = true;
    }
    if (await inspect(join(parent, ".git"))) {
      if (crossedGit) return;
      continue;
    }
    yield parent;
  }
}

// Explicit opt-in for one sender, one receiving Desktop thread and one
// project. Neither IDs nor the directory name are written to the registry.
const threadId = z.string().uuid();
const pairing = z.string().regex(/^[0-9a-f]{64}$/u);
const delegationFile = (receiver: string) => key(threadId.parse(receiver)) + ".delegated";
export function delegationDigest(binding: Binding, receiver: string, source: string) {
  if (receiver === source) throw new IRFailure("INVALID_BINDING", "auto");
  return key(JSON.stringify([binding.directory, binding.project, threadId.parse(receiver), threadId.parse(source)]));
}

export async function delegation(root: string, receiver: string) {
  if (!threadId.safeParse(receiver).success) return;
  const dir = await registry(root);
  if (dir) return read(join(dir, delegationFile(receiver)), pairing);
}

export async function setDelegation(root: string, binding: Binding, receiver: string, source: string, enabled: boolean) {
  const digest = delegationDigest(binding, receiver, source);
  const existing = await delegation(root, receiver);
  if (existing && existing !== digest) throw new IRFailure("INVALID_BINDING", "auto");
  if (enabled) await write(root, delegationFile(receiver), digest);
  else if (existing) {
    const dir = await registry(root);
    if (dir) await remove(join(dir, delegationFile(receiver)));
  }
}

// An explicit list of relative paths is a user setting, not a learned
// transcript. This registry cannot be configured by files in a checkout.
function locatorFile(binding: Binding, cwd: string) {
  return key(JSON.stringify([binding.directory,binding.project,cwd])) + ".locations";
}
export async function locationPaths(root: string, binding: Binding, cwd: string) {
  const dir = await registry(root);
  if (!dir) return [];
  const list = await read(join(dir, locatorFile(binding,cwd)), z.string().max(240));
  return list ? list.split("\n") : [];
}
export async function saveLocationPaths(root: string, binding: Binding, cwd: string, paths: string[]) {
  const name = locatorFile(binding,cwd);
  if (!paths.length) {
    const dir = await registry(root);
    if (dir) await remove(join(dir, name));
    return;
  }
  const data = paths.join("\n");
  if (data.length > 240 || Buffer.byteLength(JSON.stringify(data)) > 256)
    throw new IRFailure("INVALID_BINDING", "auto");
  await write(root, name, data);
}
