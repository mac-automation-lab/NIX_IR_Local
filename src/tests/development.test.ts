import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { menuReport } from "../menu/report.js";
import { readRelease, recordRelease, readDevelopment, recordDevelopment, standardCredits } from "../optimize/comparison.js";

let root: string, file: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nix-dev-"));
  file = join(root, ".development-comparison.json");
});
afterEach(() => rm(root, {recursive:true, force:true}));

const off = { input: 1000, cached: 800, uncached: 200, output: 100, total: 1100 };
const on = { input: 750, cached: 450, uncached: 300, output: 75, total: 825 };
const sample = {
  version: "3.5.0", model: "gpt-6.2-astra", estimatedOnly: true,
  weightsPerMillion: { uncached: 200, cached: 10, output: 1000 },
  aggregate: { valid: true, wire: true, runs: 8, off, on },
};

describe("development A/B menu sample", () => {
  it.each(["3.5.0", "3.6.0"])("keeps %s regressions visible and stores only anonymous totals", async version => {
    expect(standardCredits(off)).toBe(0.148);
    expect(standardCredits(on)).toBe(0.1395);
    expect(await readDevelopment(root)).toBeUndefined();
    const expected = { pairs:4, before:{ cached:800, uncached:200, output:100 },
      after:{ cached:450, uncached:300, output:75 } };
    await recordDevelopment(root, { ...sample, version, extra:"sensitive text" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect((await menuReport(root, root)).development).toEqual(expected);
  });
  it("rejects inconsistent inputs, unmatched pairs and a different credit basis", async () => {
    const saved = await recordDevelopment(root, sample);
    for (const changes of [{version:"unknown"}, {model: "other"}, {estimatedOnly:false}, { weightsPerMillion:{} },
      ...[{valid:false},{wire:false},{runs:3},{off:{...off,uncached:150}},{on:{...on,total:900}}]
        .map(data=>({aggregate:{...sample.aggregate,...data}}))]) {
      await expect(recordDevelopment(root, {...sample,...changes})).rejects.toThrow();
    }
    expect(await readDevelopment(root)).toEqual(saved);
  });
  it("ignores damaged or linked samples without suppressing ordinary dashboard rows", async () => {
    await writeFile(file,"{", {mode:0o600});
    expect(await readDevelopment(root)).toBeUndefined();
    await recordDevelopment(root,sample);
    await chmod(file,0o644);
    expect(await readDevelopment(root)).toBeUndefined();
    await rm(file);
    const target = join(root,"other");
    await writeFile(target, "intact",{mode:0o600});
    await symlink(target,file);
    await expect(recordDevelopment(root,sample)).rejects.toThrow();
    expect(await readFile(target,"utf8")).toBe("intact");
    expect((await menuReport(root, root)).rows).toEqual([]);
  });
});

it("keeps the release replay separate from development and requires child coverage", async () => {
  const prior = await recordDevelopment(root, sample);
  const report = { ...sample, version:"3.7.0", model:"gpt-6.3-astra", scenario:"release" };
  await expect(recordRelease(root, report)).rejects.toThrow();
  expect(await readRelease(root)).toBeUndefined();
  const added = await recordRelease(root, { ...report, aggregate:{...sample.aggregate, runs:4, childIncluded:true} });
  expect(added.pairs).toBe(2);
  expect((await menuReport(root, root)).release).toEqual(added);
  expect(await readDevelopment(root)).toEqual(prior);
  await chmod(join(root, ".release-comparison.json"), 0o644);
  expect(await readRelease(root)).toBeUndefined();
});
