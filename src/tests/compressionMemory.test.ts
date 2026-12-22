import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { counts, forget, learningStats, observe } from "../compress/memory.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const project = "private-project";
const first = hash("test phrase one");
const second = hash("test phrase two");

describe("bounded per-project phrase memory", () => {
  let temp: string;
  let root: string;
  let dir: string;
  let path: string;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "nix-ir-memory-"));
    root = join(temp, "private");
    dir = join(root, ".phrases");
    path = join(dir, hash(project) + ".json");
  });
  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it("previews only requested counts without creating a store, refreshing or rewriting", async () => {
    expect(await counts(root, project, [first])).toEqual({ [first]: 0 });
    expect(await readdir(temp)).toEqual([]);
    await observe(root, project, [first, second], "one");
    const before = await readFile(path);
    const info = await stat(path);
    const absent = hash("never seen before");
    expect(await counts(root, project, [first, first, absent])).toEqual({ [first]: 1, [absent]: 0 });
    await expect(counts(root, project, ["raw text"])).rejects.toThrow("INVALID_MEMORY");
    expect(await readFile(path)).toEqual(before);
    expect((await stat(path)).ino).toBe(info.ino);
    expect(await readdir(dir)).toEqual([hash(project) + ".json"]);
  });

  it("counts a phrase once per prompt and keeps only private digests and frequencies", async () => {
    const event = "raw-event@example.org";
    const initial = await observe(root, project, [first, second, first, first.toUpperCase()], event);
    expect(initial).toEqual({ [first]: 1, [second]: 1, [first.toUpperCase()]: 1 });
    expect(await observe(root, project, [first], event)).toEqual({ [first]: 1 });
    const text = await readFile(path, "utf8");
    expect(text).toBe(JSON.stringify({ c: { [first]: 1, [second]: 1 }, e: [hash(event)] }));
    expect(await readdir(dir)).toEqual([hash(project) + ".json"]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await observe(root, project, [first])).toEqual({ [first]: 2 });
    expect(await learningStats(root, project)).toEqual({ entries: 2, learned: 0 });
    expect(await observe(root, project, [first], "next")).toEqual({ [first]: 3 });
    expect(await learningStats(root, project)).toEqual({ entries: 2, learned: 1 });
  });

  it("isolates projects, clears event history, and leaves unrelated data alone", async () => {
    expect(await learningStats(root, project)).toEqual({ entries: 0, learned: 0 });
    expect(await observe(root, project, [])).toEqual({});
    await forget(root, project);
    expect(await readdir(temp)).toEqual([]);
    await observe(root, project, [first], "one");
    await observe(root, "other", [second], "one");
    await writeFile(join(root, project + ".json"), "untouched");
    await writeFile(path + ".tmp", "interrupted commit");
    await forget(root, project);
    await forget(root, project);
    expect(await learningStats(root, project)).toEqual({ entries: 0, learned: 0 });
    expect(await learningStats(root, "other")).toEqual({ entries: 1, learned: 0 });
    expect(await readdir(dir)).toEqual([hash("other") + ".json"]);
    expect(await readFile(join(root, project + ".json"), "utf8")).toBe("untouched");
    expect(await observe(root, project, [first], "one")).toEqual({ [first]: 1 });
  });

  it("deduplicates competing retries and recovers from a stale lock", async () => {
    await observe(root, project, [first], "a");
    await mkdir(path + ".lock");
    await utimes(path + ".lock", 1, 1);
    await writeFile(path + ".tmp", "interrupted");
    const batch = ["b", "c", "b", "a", "d"];
    const attempts = Array.from({ length: 25 }, (_, i) => batch[i % batch.length]);
    await Promise.all(attempts.map(id => observe(root, project, [first], id)));
    expect(await observe(root, project, [first], "c")).toEqual({ [first]: 4 });
    expect(await readdir(dir)).toEqual([hash(project) + ".json"]);
  });

  it("evicts the least recently observed entry after a refresh", async () => {
    const keys = Array.from({ length: 2048 }, (_, i) => hash(String(i)));
    await observe(root, project, keys);
    await observe(root, project, [keys[0]]);
    await counts(root, project, [keys[1]]);
    await observe(root, project, [first], "insert");
    const result = await counts(root, project, [keys[0], keys[1], keys[2], first]);
    expect(result).toEqual({ [keys[0]]: 2, [keys[1]]: 0, [keys[2]]: 1, [first]: 1 });
    expect(await learningStats(root, project)).toEqual({ entries: 2048, learned: 0 });
  });

  it("retains only the most recent 128 distinct event digests", async () => {
    for (let i = 0; i <= 128; i++) await observe(root, project, [first], "event-" + i);
    expect(await observe(root, project, [first], "event-1")).toEqual({ [first]: 129 });
    expect(await observe(root, project, [first], "event-0")).toEqual({ [first]: 130 });
    expect(JSON.parse(await readFile(path, "utf8")).e).toHaveLength(128);
  }, 15000);

  it("refuses plaintext, malformed digests and invalid slugs before creating a store", async () => {
    for (const key of ["plain text", "test@example.org", "f".repeat(63), "g".repeat(64)]) {
      await expect(observe(root, project, [first, key])).rejects.toThrow("INVALID_MEMORY");
    }
    await expect(observe(root, project, [first], "  ")).rejects.toThrow("INVALID_MEMORY");
    await expect(observe(root, project, [first], "a".repeat(4097))).rejects.toThrow("INVALID_MEMORY");
    await expect(observe(root, "../outside", [first])).rejects.toThrow("INVALID_PROJECT");
    const many = Array.from({ length: 2049 }, (_, i) => hash(String(i)));
    await expect(observe(root, project, many)).rejects.toThrow("INPUT_LIMIT");
    expect(await readdir(temp)).toEqual([]);
  });

  it("refuses malformed snapshots and unsafe file permissions without overwriting them", async () => {
    await observe(root, project, [first]);
    for (const text of ["{", '{"c":{"raw":3},"e":[]}', '{"c":{},"e":["raw"]}', '{"c":{},"e":[],"extra":1}']) {
      await writeFile(path, text);
      await expect(observe(root, project, [first])).rejects.toThrow("INVALID_MEMORY");
      await expect(learningStats(root, project)).rejects.toThrow("INVALID_MEMORY");
      expect(await readFile(path, "utf8")).toBe(text);
    }
    await forget(root, project);
    await observe(root, project, [first]);
    await chmod(path, 0o644);
    await expect(observe(root, project, [first])).rejects.toThrow("INVALID_MEMORY");
    await chmod(path, 0o600);
    await chmod(dir, 0o755);
    await expect(learningStats(root, project)).rejects.toThrow("INVALID_MEMORY");
  });

  it("never follows symlinks in the configured store, memory directory or project file", async () => {
    const outside = join(temp, "outside");
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, root);
    await expect(observe(root, project, [first])).rejects.toThrow("INVALID_MEMORY");
    await rm(root);
    await mkdir(root, { mode: 0o700 });
    await symlink(outside, dir);
    await expect(observe(root, project, [first])).rejects.toThrow("INVALID_MEMORY");
    expect(await readdir(outside)).toEqual([]);
    await rm(dir);
    await mkdir(dir, { mode: 0o700 });
    const target = join(outside, "target");
    await writeFile(target, "untouched", { mode: 0o600 });
    await symlink(target, path);
    await expect(observe(root, project, [first])).rejects.toThrow("INVALID_MEMORY");
    await expect(learningStats(root, project)).rejects.toThrow("INVALID_MEMORY");
    await expect(forget(root, project)).rejects.toThrow("INVALID_MEMORY");
    expect(await readFile(target, "utf8")).toBe("untouched");
  });
});
