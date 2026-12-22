import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Project, turnKey, type SkipReason } from "../optimize/project.js";

const key = turnKey({ session_id: "fixture-private-session", turn_id: "fixture-private-turn" })!;
const reasons: SkipReason[] = [
  "short_log", "no_exact_repeat", "below_threshold", "non_zero_exit", "raw_requested",
  "sensitive_detected", "truncated", "conflicting_output_fields", "roundtrip_mismatch", "parse_error",
  "unsupported_command", "oversized", "unsafe_output",
];

describe("V2.1 per-project observations", () => {
  let root: string, project: Project;
  const binding = { directory: "/private/fixture-one", project: "fixture-private-spec" };
  const file = async () => join(root, ".v2", (await readdir(join(root, ".v2")))[0]);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "nix-stats-"));
    project = new Project(root, binding);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("splits channels, records one outcome per call and never stores command or project identifiers", async () => {
    await project.permit(key);
    for (const reason of reasons) expect(await project.skip(reason, key)).toBe(true);
    expect(await project.record(900, 105, 24, key)).toBe(true);
    expect(await project.skip("short_log")).toBe(true);
    expect(await project.record(650, 50, 45)).toBe(true);
    const stats = await new Project(root, binding).query();
    expect(stats).toMatchObject({
      commands: reasons.length + 3, queries: 1, folds: 2, before: 1550, after: 155, repeats: 69, saved: 1395,
      auto: { commands: reasons.length + 1, folds: 1, before: 900, after: 105, repeats: 24, saved: 795 },
      manual: { commands: 2, folds: 1, before: 650, after: 50, repeats: 45, saved: 600, reasons: { short_log: 1 } },
    });
    expect(stats.auto.reasons).toEqual(Object.fromEntries(reasons.map(r => [r, 1])));
    expect(stats.legacy).toBeUndefined();
    expect(await project.evidence(key)).toMatchObject({ automaticFolds: 1, firstBashAt: expect.any(Number) });
    expect(await project.stats()).toEqual(stats);
    for (const other of [{ ...binding, project: "other" }, { ...binding, directory: "/elsewhere" }]) {
      expect(await new Project(root, other).stats()).toMatchObject({ commands: 0, folds: 0, daily: {} });
    }
    const raw = await readFile(await file(), "utf8");
    for (const confidential of ["fixture-private-session", "fixture-private-turn", binding.directory, binding.project]) {
      expect(raw).not.toContain(confidential);
    }
  });

  it("checks opt-outs again under the lock, with no phantom folds or unpermitted writes", async () => {
    expect(await project.observeResult(key)).toBe("missing_permit");
    expect(await project.skip("no_exact_repeat", key)).toBe(false);
    expect(await project.record(500, 200, 7, key)).toBe(false);
    expect(await readdir(join(root, ".v2"))).toEqual([]);
    await project.permit(key);
    expect(await project.observeResult(key)).toBe("allowed");
    await project.permit(key, false);
    expect(await project.observeResult(key)).toBe("raw_requested");
    expect(await project.evidence(key)).toMatchObject({ denialReason: "raw_requested" });
    expect(await project.record(500, 200, 7, key)).toBe(false);
    await project.permit(key, false, "sensitive_detected");
    await project.permit(key, true);
    await project.permit(key, false);
    expect(await project.observeResult(key)).toBe("sensitive_detected");
    expect(await project.skip("below_threshold", key)).toBe(true);
    expect((await project.stats()).auto).toEqual({
      commands: 2, folds: 0, before: 0, after: 0, saved: 0, repeats: 0,
      reasons: { raw_requested: 1, sensitive_detected: 1 },
    });
    expect(await project.evidence(key)).toMatchObject({ automaticFolds: 0, eligible: false, denialReason: "sensitive_detected" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 3600 * 1000);
    expect(await project.observeResult(key)).toBe("missing_permit");
    expect(await project.skip("short_log", key)).toBe(false);
    expect((await project.stats()).commands).toBe(2);
  });

  it("keeps V2.0 counts unattributed even after writes, without resetting notes or old denials", async () => {
    await project.permit(key, false);
    const path = await file();
    const data = JSON.parse(await readFile(path, "utf8"));
    const old = { folds: 2, before: 567, after: 34, repeats: 22 };
    data.stats = { ...old, queries: 6, last: 123 };
    data.notes = { task: "keep" };
    delete data.permits[0].reason;
    const original = JSON.stringify(data);
    await writeFile(path, original);
    expect(await project.stats()).toMatchObject({
      ...old, commands: 0, queries: 6, last: 123, daily: {},
      legacy: { ...old, saved: 533 }, auto: { folds: 0 }, manual: { folds: 0 },
    });
    expect(await readFile(path, "utf8")).toBe(original);
    expect(await project.observeResult(key)).toBe("raw_requested");
    // Legacy receipts block folding, but do not identify why they were denied.
    const evidence = await project.evidence(key);
    expect(evidence).toMatchObject({ eligible: false, automaticFolds: 0 });
    expect(evidence).not.toHaveProperty("denialReason");
    await project.record(500, 200, 10);
    await project.query();
    expect(await project.stats()).toMatchObject({
      legacy: { ...old, saved: 533 }, saved: 833, commands: 1, queries: 7, folds: 3, repeats: 32,
      manual: { saved: 300, folds: 1 }, auto: { commands: 0, folds: 0 },
    });
    expect(await project.notes()).toEqual({ task: "keep" });
  });

  it("buckets at local midnight, retains 31 active dates, and never drops lifetime counts", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 0, 31, 23, 59).getTime());
    await project.permit(key);
    await project.record(300, 50, 10, key);
    await project.skip("short_log");
    clock.mockReturnValue(new Date(2026, 1, 1, 0, 1).getTime());
    await project.record(600, 120, 15);
    await project.skip("truncated", key);
    const first = await project.stats();
    expect(first.daily["2026-01-31"]).toMatchObject({
      saved: 250, commands: 2, auto: { saved: 250 }, manual: { reasons: { short_log: 1 } },
    });
    expect(first.daily["2026-02-01"]).toMatchObject({
      saved: 480, commands: 2, manual: { saved: 480 }, auto: { reasons: { truncated: 1 } },
    });
    for (let d = 1; d <= 30; d++) {
      clock.mockReturnValue(new Date(2026, 2, d, 12).getTime());
      await project.skip("short_log");
    }
    const next = await project.stats();
    expect(Object.keys(next.daily)).toHaveLength(31);
    expect(next.daily["2026-01-31"]).toBeUndefined();
    expect(next.daily["2026-02-01"]).toEqual(first.daily["2026-02-01"]);
    expect(next).toMatchObject({ saved: 730, commands: 34, auto: { commands: 2 }, manual: { commands: 32 } });
  });

  it("keeps both lanes consistent when command completions overlap", async () => {
    await project.permit(key);
    await Promise.all(Array.from({ length: 16 }, (_, i) =>
      i % 2 ? project.skip("below_threshold", key) : project.record(300, 30, 5)));
    expect(await project.stats()).toMatchObject({
      commands: 16, saved: 8 * 270, auto: { commands: 8, reasons: { below_threshold: 8 } },
      manual: { commands: 8, folds: 8, saved: 8 * 270 },
    });
  });

  it("rejects malformed counters or unknown reasons without persisting them", async () => {
    await project.skip("short_log");
    const path = await file();
    const original = await readFile(path, "utf8");
    const invalid = { code: "INVALID_OPTIMIZER_STATE" };
    await expect(project.skip("never write this" as SkipReason)).rejects.toMatchObject(invalid);
    await expect(project.record(50, 55, 3)).rejects.toMatchObject(invalid);
    expect(await readFile(path, "utf8")).toBe(original);
    const data = JSON.parse(original);
    data.stats.manual.commands++;
    await writeFile(path, JSON.stringify(data));
    await expect(project.stats()).rejects.toMatchObject(invalid);
    data.stats.manual.reasons.unknown = 1;
    await writeFile(path, JSON.stringify(data));
    await expect(project.query()).rejects.toMatchObject(invalid);
    expect(await readFile(path, "utf8")).toBe(JSON.stringify(data));
  });
});
