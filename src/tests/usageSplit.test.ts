import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { menuReport } from "../menu/report.js";
import { menuDetails } from "../menu/detail.js";
import { readDevelopment, recordDevelopment312 } from "../optimize/comparison.js";
import { initializeLive, Project, projectId, turnKey, usageDirectory } from "../optimize/project.js";

let root: string;
const binding = { directory: "/example/studio", project: "sample-only" };
const key = turnKey({ session_id: "unit", turn_id: "before" })!;
const sample = { pairs: 2, before: { cached: 100, uncached: 40, output: 50 },
  after: { cached: 90, uncached: 10, output: 70 } };
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "stats-")); });
afterEach(async () => rm(root, { recursive: true, force: true }));

it("isolates live totals, archived rows and verified A/B on repeated installs", async () => {
  const project = new Project(root, binding);
  await project.memo({ task: "keep this private memo" });
  await project.permit(key);
  await project.record(640, 130, 4, key);
  const old = await usageDirectory(root);
  const file = join(old, (await readdir(old)).find(name => name.endsWith(".json"))!);
  const bytes = await readFile(file);
  expect(await initializeLive(root)).toEqual({ initialized: true, projects: 1 });
  expect(await project.notes()).toEqual({ task: "keep this private memo" });
  expect(await project.allowed(key)).toBe(false);
  await project.record(180, 80, 5);
  await recordDevelopment312(root, sample);
  expect(await readDevelopment(root)).toBeUndefined();
  expect(await initializeLive(root)).toEqual({ initialized: false });
  const data = await menuReport(root, join(root, "unused"));
  expect(data).toMatchObject({ projects: 1, folds: 1, saved: 100, auto: { folds: 0 }, manual: { folds: 1 },
    rows: [{ id: projectId(binding) }], development312: sample,
    history311: { projects: 1, folds: 1, saved: 510, rows: [{ id: projectId(binding), metrics: { saved: 510 } }] } });
  expect(data.history311!.rows[0]).not.toHaveProperty("submissions");
  expect(await menuDetails(root, projectId(binding))).toMatchObject({ manual: { commands: 1 }, auto: { commands: 0 } });
  expect(JSON.stringify(data)).not.toContain("private memo");
  expect(await readFile(file)).toEqual(bytes);
  await expect(recordDevelopment312(root, { ...sample, project: "unexpected" })).rejects.toThrow();
  expect((await menuReport(root, root)).development312).toEqual(sample);
});

it("initializes a fresh install once, including concurrent callers", async () => {
  const both = await Promise.all([initializeLive(root), initializeLive(root)]);
  expect(both.filter(r => r.initialized)).toHaveLength(1);
  expect(await usageDirectory(root)).toBe(join(root, ".live-v312"));
  expect((await menuReport(root, root)).history311).toBeUndefined();
});

it("does not cut over a corrupt memo or follow a replacement symlink", async () => {
  const project = new Project(root, binding);
  await project.memo({ context: "private" });
  const dir = await usageDirectory(root);
  await writeFile(join(dir, "a".repeat(64) + ".json"), "{}");
  await expect(initializeLive(root)).rejects.toThrow();
  expect(await usageDirectory(root)).toBe(dir);
  await symlink(dir, join(root, ".live-v312"));
  await expect(initializeLive(root)).rejects.toThrow();
  await expect(project.stats()).rejects.toThrow();
});
