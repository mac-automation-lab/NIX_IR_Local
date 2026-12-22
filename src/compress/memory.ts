import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { IRFailure } from "../converter/validate.js";

const MAX_ENTRIES = 2048;
const MAX_EVENTS = 128;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const snapshot = z.object({
  c: z.record(digest, z.number().int().positive()),
  e: z.array(digest).max(MAX_EVENTS),
}).strict().refine(state => Object.keys(state.c).length <= MAX_ENTRIES);
type Memory = z.infer<typeof snapshot>;

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function invalid(): never {
  throw new IRFailure("INVALID_MEMORY", "compress");
}

function privateToUser(info: Stats) {
  return !process.getuid || (info.uid === process.getuid() && (info.mode & 0o077) === 0);
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return invalid();
  }
}

async function location(root: string, project: string, create = false) {
  if (typeof project !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(project)) {
    throw new IRFailure("INVALID_PROJECT", "compress");
  }
  const base = resolve(root);
  if (create) await mkdir(base, { recursive: true, mode: 0o700 });
  const parent = await inspect(base);
  if (!parent) return undefined;
  if (!parent.isDirectory()) invalid();
  const dir = join(base, ".phrases");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await inspect(dir);
  if (!info) return undefined;
  if (!info.isDirectory() || !privateToUser(info)) invalid();
  return join(dir, hash(project) + ".json");
}

function checkFile(info: Stats) {
  if (!info.isFile() || !privateToUser(info) || info.nlink > 1) invalid();
}

async function read(path: string): Promise<Memory> {
  let file;
  try {
    checkFile(await lstat(path));
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    checkFile(info);
    if (info.size > 256 * 1024) invalid();
    return snapshot.parse(JSON.parse(await file.readFile("utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { c: {}, e: [] };
    return invalid();
  } finally {
    await file?.close();
  }
}

// proper-lockfile tracks a single holder per path in this process. Two
// simultaneous attempts to reclaim the same stale lock can otherwise remove
// each other's new lock. Queue siblings before acquiring the cross-process lock.
const writers = new Map<string, Promise<void>>();
async function locked<T>(path: string, update: (temp: string) => Promise<T>): Promise<T> {
  const previous = writers.get(path);
  let done!: () => void;
  const current = new Promise<void>(resolve => { done = resolve; });
  writers.set(path, current);
  try {
    await previous;
    return await withFileLock(path, update);
  } finally {
    done();
    if (writers.get(path) === current) writers.delete(path);
  }
}

async function withFileLock<T>(path: string, update: (temp: string) => Promise<T>): Promise<T> {
  const lock = await inspect(path + ".lock");
  if (lock && !lock.isDirectory()) invalid();
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 60, minTimeout: 10, maxTimeout: 250, randomize: true },
  });
  try {
    // A prior interrupted writer can leave a staged copy. Forget removes it too.
    const temp = path + ".tmp";
    await rm(temp, { force: true });
    return await update(temp);
  } finally {
    await release();
  }
}

function requestedKeys(keys: string[]) {
  if (!Array.isArray(keys)) invalid();
  const requested = new Set<string>();
  const unique = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/i.test(key)) invalid();
    requested.add(key);
    unique.add(key.toLowerCase());
    if (unique.size > MAX_ENTRIES) throw new IRFailure("INPUT_LIMIT", "compress");
  }
  function select(c: Record<string, number>) {
    return Object.fromEntries([...requested].map(key => [key, c[key.toLowerCase()] ?? 0]));
  }
  return { unique, select };
}

/** Preview without changing counters, recency, event history or the filesystem. */
export async function counts(root: string, project: string, keys: string[]): Promise<Record<string, number>> {
  const { unique, select } = requestedKeys(keys);
  const path = await location(root, project);
  return select(path && unique.size ? (await read(path)).c : {});
}

/** One observation per phrase per prompt. Only digests cross the persistence boundary. */
export async function observe(
  root: string, project: string, keys: string[], eventId?: string,
): Promise<Record<string, number>> {
  if (eventId !== undefined && (typeof eventId !== "string" || !eventId.trim() || eventId.length > 4096)) invalid();
  const { unique, select } = requestedKeys(keys);
  const path = await location(root, project, unique.size > 0);
  if (!path || !unique.size) return {};
  const event = eventId && hash(eventId);
  return locked(path, async temp => {
    const { c, e } = await read(path);
    if (!event || !e.includes(event)) {
      // SHA-256 keys are never array indices. Reinsertion moves a hit to the newest end.
      for (const key of unique) {
        const count = c[key] ?? 0;
        delete c[key];
        c[key] = Math.min(Number.MAX_SAFE_INTEGER, count + 1);
      }
      for (const key of Object.keys(c).slice(0, -MAX_ENTRIES)) delete c[key];
      if (event) e.push(event);
      const text = JSON.stringify({ c, e: e.slice(-MAX_EVENTS) });
      try {
        await writeFile(temp, text, { flag: "wx", mode: 0o600, flush: true });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    }
    return select(c);
  });
}

export async function forget(root: string, project: string): Promise<void> {
  const path = await location(root, project);
  if (!path) return;
  await locked(path, async () => {
    const info = await inspect(path);
    if (info) checkFile(info);
    await rm(path, { force: true });
  });
}

export async function learningStats(root: string, project: string): Promise<{ entries: number; learned: number }> {
  const path = await location(root, project);
  if (!path) return { entries: 0, learned: 0 };
  const counts = Object.values((await read(path)).c);
  return { entries: counts.length, learned: counts.filter(count => count >= 3).length };
}
