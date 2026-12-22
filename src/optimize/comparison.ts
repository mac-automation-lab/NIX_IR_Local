import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { snapshotLock } from "../host/snapshotLock.js";

// One controlled duplicate-read benchmark, independent of project telemetry.
// Never add the difference to tool counters or extrapolate it to other turns.
const name = ".model-comparison.json";
const positive = z.int().positive();
const comparison = z.object({
  before: positive, after: positive, pairs: z.literal(1),
  at: positive.refine(at => at <= Date.now() + 60_000),
}).strict();
const stored = z.object({ v: z.literal(1), scenario: z.literal("duplicate"), comparison }).strict();
const usage = z.object({
  input: positive, output: positive, cached: z.int().nonnegative(), total: positive,
}).refine(u => u.input + u.output === u.total && u.cached <= u.input);
const arm = z.object({
  reads: z.literal(2), edits: z.literal(1), postHooks: z.literal(2),
  filesVerified: z.literal(true), evidenceVerified: z.literal(true), usage,
});
const pair = z.object({
  mode: z.literal("live"), scenario: z.literal("duplicate"), model: z.string().trim().min(1),
  baseline: arm.extend({ replacements: z.literal(0) }),
  optimized: arm.extend({ replacements: z.literal(1), roundTrip: z.literal(true) }),
});

function privateItem(info: Stats) {
  return !!process.getuid && info.uid === process.getuid() && !(info.mode & 0o077);
}

async function directory(root: string) {
  if (!isAbsolute(root)) throw Error("An absolute comparison directory is required.");
  const info = await lstat(root);
  if (!info.isDirectory() || !privateItem(info)) throw Error("Invalid comparison directory.");
}

function checkFile(info: Stats) {
  if (!info.isFile() || info.nlink !== 1 || !privateItem(info) || info.size > 512)
    throw Error("Invalid comparison file.");
}

export async function checkDestination(root: string) {
  if (!isAbsolute(root)) throw Error("An absolute comparison directory is required.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await directory(root);
  try { checkFile(await lstat(join(root, name))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function readComparison(root: string) {
  try {
    await directory(root);
    const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      checkFile(await file.stat());
      const { buffer, bytesRead } = await file.read(Buffer.alloc(513), 0, 513, 0);
      if (bytesRead > 512) return;
      return stored.parse(JSON.parse(buffer.toString("utf8", 0, bytesRead))).comparison;
    } finally { await file.close(); }
  } catch {
    // Absent or invalid benchmark data must not suppress the regular dashboard.
    return undefined;
  }
}

export async function recordComparison(root: string, report: unknown) {
  const result = pair.safeParse(report);
  if (!result.success) throw Error("Expected a verified live duplicate-read comparison.");
  const { baseline, optimized } = result.data;
  await checkDestination(root);
  const path = join(root, name);
  const release = await snapshotLock(path, { realpath: false, retries: 3 });
  try {
    const sample = comparison.parse({
      before: baseline.usage.total, after: optimized.usage.total, pairs: 1, at: Date.now(),
    });
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify({ v: 1, scenario: "duplicate", comparison: sample }),
        { mode: 0o600, flag: "wx", flush: true });
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
    return sample;
  } finally { await release(); }
}
