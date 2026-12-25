import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { skipReason, type SkipReason } from "../optimize/metrics.js";
import { usageDirectory, readDashboard, type Stats } from "../optimize/project.js";

type Activity = { commands: number; reasons: Record<string, number> };
type Diagnostic = { commands: number; folds: number; saved: number; reason?: SkipReason; count: number };
type Day = { date: string; commands: number; folds: number; saved: number; before: number; after: number };
const fields = ["commands", "folds", "saved", "before", "after"] as const;
const reasonsByName = [...skipReason.options].sort();
const days = 31;

async function profiles(root: string, dir: string) {
  for (const path of [root, dir]) {
    const info = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return [];
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error("Unsafe directory");
  }
  return (await readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).sort();
}

function sum(a: number, b: number) {
  const n = a + b;
  if (!Number.isSafeInteger(n)) throw Error("Counter overflow");
  return n;
}

function addActivity(out: Activity, row: Activity) {
  out.commands = sum(out.commands, row.commands);
  for (const [reason, count] of Object.entries(row.reasons)) {
    if (count) out.reasons[reason] = sum(out.reasons[reason] ?? 0, count);
  }
}

function validDay(day: Stats["daily"][string]) {
  return [day, day.auto, day.manual].every(row => fields.every(key => Number.isSafeInteger(row[key])) &&
    (row.folds ? row.saved >= row.folds : row.before === 0));
}

function diagnostic({ commands, folds, saved, reasons }: Stats["auto"]): Diagnostic {
  const row: Diagnostic = { commands, folds, saved, count: 0 };
  for (const reason of reasonsByName) {
    const count = reasons[reason] ?? 0;
    if (count > row.count) {
      row.reason = reason;
      row.count = count;
    }
  }
  return row;
}

// Keep the dashboard's ordinary payload unchanged. Resolve a short ID against
// all full filenames before reading, including collisions with broken files.
export async function menuDetails(root: string, id?: string) {
  if (id !== undefined && !/^[a-f0-9]{12}$/u.test(id)) throw Error("Invalid dashboard scope");
  const dir = await usageDirectory(root);
  const files = (await profiles(root, dir)).filter(name => id === undefined || name.startsWith(id));
  if (id !== undefined && files.length !== 1) throw Error("Unknown or ambiguous dashboard scope");

  const auto: Activity = { commands: 0, reasons: {} };
  const manual: Activity = { commands: 0, reasons: {} };
  const breakdown = new Map<string, Diagnostic>();
  const daily = new Map<string, Day>();
  let projects = 0, skipped = 0;
  for (const [index, file] of files.entries()) {
    const item = await readDashboard(join(dir, file)).catch(() => undefined);
    if (!item || !Object.values(item.stats.daily).every(validDay)) { skipped++; continue; }
    projects++;
    const { stats } = item;
    addActivity(auto, stats.auto);
    addActivity(manual, stats.manual);
    // Match the dashboard's sorted ID limit without capping the totals.
    // Check both neighbors even when one of the profiles cannot be read.
    if (id === undefined && breakdown.size < 512) {
      const key = file.slice(0, 12);
      if (!files[index - 1]?.startsWith(key) && !files[index + 1]?.startsWith(key)) {
        breakdown.set(key, diagnostic(stats.auto));
      }
    }
    // Old combined totals have no known date or channel. Only the recorded
    // daily buckets can contribute, including days with skips but no folds.
    for (const [date, day] of Object.entries(stats.daily)) {
      if (!day.commands) continue;
      const row = daily.get(date) ?? { date, commands: 0, folds: 0, saved: 0, before: 0, after: 0 };
      for (const key of fields) row[key] = sum(row[key], day[key]);
      daily.set(date, row);
    }
    if (daily.size > days) for (const date of [...daily.keys()].sort().slice(0, -days)) daily.delete(date);
  }
  return { auto, manual, breakdown: Object.fromEntries(breakdown),
    daily: [...daily.keys()].sort().map(date => daily.get(date)!), skipped, projects };
}
