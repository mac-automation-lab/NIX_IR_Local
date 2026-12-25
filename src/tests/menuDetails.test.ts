import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { menuDetails } from "../menu/detail.js";
import { menuReport } from "../menu/report.js";
import { emptyCounters, tally } from "../optimize/metrics.js";
import { dashboardDetails } from "../optimize/project.js";

let root: string, dir: string;
const path = (key: string) => join(dir, key.padEnd(64, "0") + ".json");
const write = (key: string, stats: unknown) => writeFile(path(key), JSON.stringify({
  v: 2, stats, notes: { context: "private note" }, permits: [{ key: "private key", futureField: root }],
}), { mode: 0o600 });
const day = (date: number) => new Date(2025, 0, date, 12).getTime();
const first = "abcdef123456", second = "123456abcdef";
const idle = { commands: 0, reasons: {} };
const inactive = { commands: 0, folds: 0, saved: 0, count: 0 };
const empty = { auto: idle, manual: idle, breakdown: {}, daily: [], skipped: 0, projects: 0 };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-menu-details-")));
  dir = join(root, ".v2");
  await mkdir(dir, { mode: 0o700 });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("combines only dated outcomes across channels and keeps selected projects independent", async () => {
  const a = emptyCounters(), b = emptyCounters();
  tally(a, "auto", "short_log", day(2));
  tally(a, "auto", { before: 45, after: 20, repeats: 0, kind: "duplicate" }, day(1));
  tally(a, "manual", "raw_requested", day(1));
  a.auto.reasons.oversized = 0;
  tally(b, "auto", "short_log", day(1));
  tally(b, "manual", { before: 60, after: 10, repeats: 3 }, day(1));
  await write(first, a);
  await write(second, b);
  await write("c", { folds: 3, before: 200, after: 120, repeats: 5, queries: 1, last: day(3) });
  const skips = { date: "2025-01-02", commands: 1, folds: 0, before: 0, after: 0, saved: 0 };
  expect(await menuDetails(root)).toEqual({
    projects: 3, skipped: 0,
    auto: { commands: 3, reasons: { short_log: 2 } },
    manual: { commands: 2, reasons: { raw_requested: 1 } },
    breakdown: {
      [first]: { commands: 2, folds: 1, saved: 25, reason: "short_log", count: 1 },
      [second]: { commands: 1, folds: 0, saved: 0, reason: "short_log", count: 1 },
      c00000000000: inactive,
    },
    daily: [{ date: "2025-01-01", commands: 4, folds: 2, before: 105, after: 30, saved: 75 }, skips],
  });
  expect(await menuDetails(root, first)).toEqual({
    projects: 1, skipped: 0, breakdown: {},
    auto: { commands: 2, reasons: { short_log: 1 } },
    manual: { commands: 1, reasons: { raw_requested: 1 } },
    daily: [{ date: "2025-01-01", commands: 2, folds: 1, before: 45, after: 20, saved: 25 }, skips],
  });
  expect(await menuDetails(root, "c00000000000")).toEqual({ ...empty, projects: 1 });
});

it("reports the top positive automatic reason with a stable tie-break even after successful folds", async () => {
  const a = emptyCounters(), b = emptyCounters();
  tally(a, "auto", { before: 60, after: 10, repeats: 1 }, day(1));
  tally(a, "auto", "below_threshold", day(1));
  for (let i = 0; i < 2; i++) {
    tally(a, "auto", "short_log", day(1));
    tally(a, "auto", "read_reset", day(1));
  }
  for (let i = 0; i < 3; i++) tally(a, "manual", "raw_requested", day(1));
  tally(b, "auto", { before: 5, after: 4, repeats: 1 }, day(1));
  b.auto.reasons.short_log = 0;
  await write(first, a);
  await write(second, b);
  expect((await menuDetails(root)).breakdown).toStrictEqual({
    [first]: { commands: 6, folds: 1, saved: 50, reason: "read_reset", count: 2 },
    [second]: { commands: 1, folds: 1, saved: 1, count: 0 },
  });
});

it("bounds only the breakdown to the first 512 unambiguous project IDs", async () => {
  const stats = emptyCounters();
  tally(stats, "auto", "short_log", day(1));
  const ids = Array.from({ length: 514 }, (_, i) => i.toString(16).padStart(12, "0"));
  for (const id of ids) await write(id, stats);
  await write(ids[0] + "1", stats);
  const data = await menuDetails(root);
  expect(Object.keys(data.breakdown)).toEqual(ids.slice(1, 513));
  expect(data.projects).toBe(515);
  expect(data.auto.commands).toBe(515);
  expect(data.daily[0].commands).toBe(515);
  expect((await menuDetails(root, ids[513])).auto.commands).toBe(1);
});

it("retains the latest 31 distinct active dates in order without truncating lifetime commands", async () => {
  const a = emptyCounters(), b = emptyCounters();
  for (let i = 1; i <= 31; i++) tally(a, "auto", "read_baseline", day(i));
  for (const i of [75, 31, 60, 4]) tally(b, "manual", "short_log", day(i));
  b.daily["2025-12-31"] = { auto: emptyCounters().auto, manual: emptyCounters().manual };
  await write(first, a);
  await write(second, b);
  const data = await menuDetails(root);
  expect(data.auto.commands).toBe(31);
  expect(data.manual.commands).toBe(4);
  expect(data.daily.map(d => d.date)).toEqual([...Object.keys(a.daily).slice(2), "2025-03-01", "2025-03-16"]);
  expect(data.daily.filter(d => d.commands === 2).map(d => d.date)).toEqual(["2025-01-04", "2025-01-31"]);
  expect((await menuDetails(root, first)).daily[0].date).toBe("2025-01-01");
});

it("rejects unmatched or ambiguous IDs even when a second full digest is unreadable", async () => {
  expect(await menuDetails(root)).toEqual(empty);
  await write(first, emptyCounters());
  for (const id of ["", "../" + first, first.slice(0, 11), first + "0", first.toUpperCase(), second]) {
    await expect(menuDetails(root, id)).rejects.toThrow();
  }
  await writeFile(path(first + "1"), "broken", { mode: 0o600 });
  await expect(menuDetails(root, first)).rejects.toThrow();
  expect(await menuDetails(root)).toEqual({ ...empty, skipped: 1, projects: 1 });
});

it("skips untrusted and malformed files like the dashboard and never reads a short filename", async () => {
  const stats = emptyCounters();
  tally(stats, "auto", "short_log", day(1));
  await write(first, stats);
  await write(second, stats);
  await chmod(path(second), 0o644);
  await symlink(path(first), path("c"));
  await write("d", { ...stats, auto: { ...stats.auto, reasons: { "private message": 1 } } });
  await write("e", { folds: 2, before: 20, after: 19, queries: 0, repeats: 0, last: 0 });
  await writeFile(join(dir, first + ".json"), "ignored", { mode: 0o600 });
  const { projects, skipped } = await dashboardDetails(root);
  expect([projects, skipped]).toEqual([1, 4]);
  expect(await menuDetails(root)).toEqual({
    ...await menuDetails(root, first), projects, skipped,
    breakdown: { [first]: { commands: 1, folds: 0, saved: 0, reason: "short_log", count: 1 } },
  });
  expect(await menuDetails(root, second)).toEqual({ ...empty, skipped: 1 });
  await chmod(dir, 0o755);
  await expect(menuDetails(root)).rejects.toThrow();
});

it("filters impossible daily savings and fails closed on inexact totals", async () => {
  const stats = emptyCounters();
  tally(stats, "auto", { before: 30, after: 10, repeats: 2 }, day(1));
  stats.daily["2025-01-01"].auto.after = 30;
  await write(first, stats);
  expect(await menuDetails(root)).toEqual({ ...empty, skipped: 1 });
  // A successful manual fold must not mask the invalid automatic one.
  tally(stats, "manual", { before: 100, after: 5, repeats: 2 }, day(1));
  await write(first, stats);
  expect(await menuDetails(root)).toEqual({ ...empty, skipped: 1 });
  const huge = emptyCounters();
  huge.auto.commands = huge.auto.reasons.short_log = Number.MAX_SAFE_INTEGER;
  await write(first, huge);
  await write(second, huge);
  await expect(menuDetails(root)).rejects.toThrow();
});

it("excludes entire profiles with impossible lifetime counters from every detail field", async () => {
  const stats = emptyCounters();
  tally(stats, "auto", { before: 30, after: 10, repeats: 1 }, day(1));
  tally(stats, "manual", "short_log", day(1));
  await write(first, stats);
  const good = await menuDetails(root);
  const invalid = [
    { commands: 0 }, { commands: 2, reasons: { oversized: 2 } }, { after: 30 },
    { commands: Number.MAX_SAFE_INTEGER + 1, reasons: { short_log: Number.MAX_SAFE_INTEGER } },
    { commands: 2, reasons: { short_log: 1.5 } }, { commands: 0, reasons: { short_log: -1 } },
  ];
  for (const [i, fields] of invalid.entries()) {
    await write(String(i), { ...stats, auto: { ...stats.auto, ...fields } });
  }
  expect(await menuDetails(root)).toEqual({ ...good, skipped: invalid.length });
});

it("keeps default stdout byte compatible and prints only the requested details or nothing on failure", async () => {
  const stats = emptyCounters();
  tally(stats, "manual", "no_exact_repeat", day(1));
  await write(first, stats);
  tally(stats, "auto", "read_unverified", day(1));
  await write(second, stats);
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/menu/entry.ts", ...args], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 5000,
    env: { ...process.env, NIX_IR_HOME: root, CODEX_HOME: root },
  });
  const report = run();
  expect(report).toMatchObject({ status: 0, stdout: JSON.stringify(await menuReport(root, root)) + "\n" });
  expect(report.stdout).not.toContain("breakdown");
  for (const scope of [[], [first]]) {
    const expected = JSON.stringify(await menuDetails(root, scope[0])) + "\n";
    expect(run("--details", ...scope)).toMatchObject({ status: 0, stdout: expected, stderr: "" });
    expect(expected).not.toMatch(/private|permits|notes|[a-f0-9]{13,}|nix-menu-details/u);
    if (scope.length) expect(expected).not.toMatch(/abcdef|read_unverified/u);
    else expect(JSON.parse(expected).breakdown).toEqual({
      [first]: inactive,
      [second]: { commands: 1, folds: 0, saved: 0, reason: "read_unverified", count: 1 },
    });
  }
  for (const scope of [[first, second], ["../private"]]) {
    expect(run("--details", ...scope)).toMatchObject({ status: 1, stdout: "", stderr: "" });
  }
}, 30_000);
