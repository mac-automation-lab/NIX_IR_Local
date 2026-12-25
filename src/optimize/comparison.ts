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

async function destination(root: string, filename: string) {
  if (!isAbsolute(root)) throw Error("An absolute comparison directory is required.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await directory(root);
  try { checkFile(await lstat(join(root, filename))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export const checkDestination = (root: string) => destination(root, name);

async function readSample(root: string, filename: string): Promise<unknown> {
  await directory(root);
  const file = await open(join(root, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkFile(await file.stat());
    const { buffer, bytesRead } = await file.read(Buffer.alloc(513), 0, 513, 0);
    if (bytesRead > 512) return;
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally { await file.close(); }
}

export async function readComparison(root: string) {
  try { return stored.parse(await readSample(root, name)).comparison; }
  catch { return undefined; }
}

async function saveSample(root: string, filename: string, value: unknown) {
  await destination(root, filename);
  const path = join(root, filename);
  const release = await snapshotLock(path, { realpath: false, retries: 3 });
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).finally(release);
  }
}

export async function recordComparison(root: string, report: unknown) {
  const result = pair.safeParse(report);
  if (!result.success) throw Error("Expected a verified live duplicate-read comparison.");
  const { baseline, optimized } = result.data;
  const sample = comparison.parse({
    before: baseline.usage.total, after: optimized.usage.total, pairs: 1, at: Date.now(),
  });
  await saveSample(root, name, { v: 1, scenario: "duplicate", comparison: sample });
  return sample;
}

// GPT-6.2 Astra Standard reference. Count the cached subset only once.
// Reference credits are not a measure of the actual plan allowance.
const devName = ".development-comparison.json";
const amount = z.int().nonnegative().max(1_000_000_000_000);
const volume = z.object({ uncached: amount, cached: amount, output: amount }).strict()
  .refine(v => v.uncached + v.cached > 0);
export function standardCredits(v: z.infer<typeof volume>) {
  return (200 * v.uncached + 10 * v.cached + 1000 * v.output) / 1_000_000;
}
const development = z.object({ pairs: positive.max(1000), before: volume, after: volume }).strict();
const measured = z.object({
  input: positive, total: positive, uncached: amount, cached: amount, output: amount,
}).refine(v => v.input === v.uncached + v.cached && v.total === v.input + v.output)
  .transform(({ uncached, cached, output }) => ({ uncached, cached, output }));
const verified = z.object({
  version: z.enum(["3.5.0", "3.6.0"]), model: z.literal("gpt-6.2-astra"), estimatedOnly: z.literal(true),
  weightsPerMillion: z.object({ uncached: z.literal(200), cached: z.literal(10), output: z.literal(1000) }),
  aggregate: z.object({ valid: z.literal(true), wire: z.literal(true), runs: positive.multipleOf(2),
    off: measured, on: measured }),
});

export async function readDevelopment(root: string) {
  try { return development.parse(await readSample(root, devName)); }
  catch { return undefined; }
}

export async function recordDevelopment(root: string, report: unknown) {
  const { aggregate } = verified.parse(report);
  const sample = development.parse({ pairs: aggregate.runs / 2, before: aggregate.off, after: aggregate.on });
  await saveSample(root, devName, sample);
  return sample;
}

// Release replays have their own fixture and must never overwrite a development A/B.
const releaseName = ".release-comparison.json";
const release = verified.extend({
  version: z.enum(["3.7.0", "3.8.0", "3.9.0"]),
  model: z.enum(["gpt-6.2-astra", "gpt-6.3-astra"]),
  scenario: z.literal("release"),
  aggregate: verified.shape.aggregate.extend({ childIncluded: z.literal(true) }),
});
export async function readRelease(root: string) {
  try { return development.parse(await readSample(root, releaseName)); }
  catch { return undefined; }
}
export async function recordRelease(root: string, report: unknown) {
  const { aggregate } = release.parse(report);
  const sample = development.parse({ pairs: aggregate.runs / 2, before: aggregate.off, after: aggregate.on });
  await saveSample(root, releaseName, sample);
  return sample;
}

// Only the aggregate volumes from an independently checked A/B enter this
// file. These figures are never added to live or pre-upgrade project totals.
const dev312Name = ".development312-comparison.json";
export async function readDevelopment312(root: string) {
  try { return development.parse(await readSample(root, dev312Name)); }
  catch { return undefined; }
}
export async function recordDevelopment312(root: string, value: unknown) {
  const sample = development.parse(value);
  await saveSample(root, dev312Name, sample);
  return sample;
}
