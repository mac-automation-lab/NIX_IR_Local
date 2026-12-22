import { chmod, link, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDestination, readComparison, recordComparison } from "../optimize/comparison.js";

let root: string, path: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nix-comparison-"));
  path = join(root, ".model-comparison.json");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function sample(total = 900) {
  const common = { reads: 2, edits: 1, postHooks: 2, filesVerified: true, evidenceVerified: true };
  const usage = (n: number) => ({ input: n - 50, cached: 350, output: 50, total: n });
  return {
    mode: "live", scenario: "duplicate", model: "example-model", note: "must stay in memory",
    baseline: { ...common, replacements: 0, usage: usage(1000) },
    optimized: { ...common, replacements: 1, roundTrip: true, usage: usage(total) },
  };
}

describe("independent menu comparison", () => {
  it("keeps only the latest pair, preserving zero and negative savings", async () => {
    expect(await readComparison(root)).toBeUndefined();
    for (const after of [900, 900, 1000, 1100]) {
      const row = await recordComparison(root, sample(after));
      expect(row).toEqual({ before: 1000, after, pairs: 1, at: expect.any(Number) });
      expect(await readComparison(root)).toEqual(row);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ v: 1, scenario: "duplicate", comparison: row });
    }
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(root)).toEqual([".model-comparison.json"]);
  });

  it("declines offline, mock, invalid counts and unequal work without replacing a valid measurement", async () => {
    const valid = await recordComparison(root, sample());
    const { optimized } = sample();
    for (const fields of [{ mode: "offline" }, { mode: "loopback" }, { scenario: "changed" },
      { scenario: "control" }, { baseline: optimized }, { model: "" },
      ...[{ edits: 0 }, { reads: 1 }, { replacements: 0 }, { roundTrip: false }, { filesVerified: false },
        { evidenceVerified: false }, { postHooks: 1 },
        ...[{ cached: 999 }, { total: 0 }, { input: 1.2 }, { total: 1e18 }, { total: 901 }]
          .map(fields => ({ usage: { ...optimized.usage, ...fields } })),
      ].map(fields => ({ optimized: { ...optimized, ...fields } })),
    ]) {
      await expect(recordComparison(root, { ...sample(), ...fields })).rejects.toThrow();
    }
    expect(await readComparison(root)).toEqual(valid);
  });

  it("ignores invalid samples and refuses unsafe destinations", async () => {
    const row = await recordComparison(root, sample());
    for (const text of ["{", " ".repeat(513), ...[{ at: Date.now() + 120_000 }, { after: 0 },
      { pairs: 2 }, { before: 1.1 }, { extra: true }].map(fields =>
      JSON.stringify({ v: 1, scenario: "duplicate", comparison: { ...row, ...fields } }))]) {
      await writeFile(path, text);
      expect(await readComparison(root)).toBeUndefined();
    }
    await recordComparison(root, sample());
    await chmod(path, 0o644);
    expect(await readComparison(root)).toBeUndefined();
    await expect(checkDestination(root)).rejects.toThrow();
    await chmod(path, 0o600);
    const other = join(root, "owner");
    await link(path, other);
    expect(await readComparison(root)).toBeUndefined();
    await expect(recordComparison(root, sample())).rejects.toThrow();
    await rm(path);
    await symlink(other, path);
    expect(await readComparison(root)).toBeUndefined();
    await expect(recordComparison(root, sample())).rejects.toThrow();
    await rm(path);
    await chmod(root, 0o755);
    await expect(checkDestination(root)).rejects.toThrow();
  });
});
