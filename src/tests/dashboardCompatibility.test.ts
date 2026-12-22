import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setMenuName } from "../auto/bindings.js";
import { menuReport } from "../menu/report.js";
import { dashboard, dashboardDetails, Project, projectId, turnKey } from "../optimize/project.js";

const first = { directory: "/private/work/project-a", project: "synthetic" };
const second = { directory: "/private/work/project-b", project: "synthetic" };
const key = turnKey({ session_id: "session", turn_id: "turn" })!;
const usage = () => ({ input: 90, cached: 70, uncached: 20, output: 10, total: 100, at: Date.now() });

let root: string, dir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-dashboard-")));
  dir = join(root, ".v2");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("independently installed menu and hooks", () => {
  it("keeps delegated and zero-fold projects selectable when a hook adds a receipt field", async () => {
    const a = new Project(root, first), b = new Project(root, second);
    await a.permit(key, true, "raw_requested", "session", true);
    await a.record(260, 40, 5, key);
    await a.rememberModel(key, usage());
    await b.permit(key);
    await b.skip("unsupported_command", key);
    await b.rememberModel(key, usage());
    await setMenuName(root, projectId(first), "Project A");
    await setMenuName(root, projectId(second), "Project B");

    const path = join(dir, (await readdir(dir)).find(file => file.startsWith(projectId(second)))!);
    const state = JSON.parse(await readFile(path, "utf8"));
    state.permits[0].futureField = "private-receipt";
    const encoded = JSON.stringify(state);
    await writeFile(path, encoded);
    // The runtime still fails closed, including on an attempted write.
    await expect(b.allowed(key)).rejects.toMatchObject({ code: "INVALID_OPTIMIZER_STATE" });
    await expect(b.permit(key)).rejects.toMatchObject({ code: "INVALID_OPTIMIZER_STATE" });

    const totals = await dashboard(root);
    expect(totals).toMatchObject({ projects: 2, skipped: 0, folds: 1, saved: 220,
      matched: { turns: 2, total: 200, saved: 220 } });
    const { rows, ...details } = await dashboardDetails(root);
    expect(details).toEqual(totals);
    expect(rows).toHaveLength(2);
    const menu = await menuReport(root, root);
    expect(menu.rows.find(r => r.label === "Project A")?.metrics).toMatchObject({
      saved: 220, matched: { turns: 1, total: 100, saved: 220 },
    });
    expect(menu.rows.find(r => r.label === "Project B")?.metrics).toMatchObject({
      saved: 0, matched: { turns: 1, total: 100, saved: 0 },
      activity: { commands: 1, reason: "unsupported_command", count: 1 },
    });
    expect(JSON.stringify(menu)).not.toMatch(/permits|delegatedAt|private-receipt|[0-9a-f]{64}/u);
    expect(await readFile(path, "utf8")).toBe(encoded);
  });

  it("ignores unrelated hook metadata but validates every displayed metric before aggregation", async () => {
    const project = new Project(root, first);
    await project.permit(key);
    await project.record(50, 20, 3, key);
    const path = join(dir, (await readdir(dir)).find(file => file.endsWith(".json"))!);
    const state = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...state, assistance: { futureMetadata: true }, reads: { v: 3 } }));
    const invalid = [
      { v: 3 }, { lastModel: { ...usage(), total: 50 } },
      { matched: { turns: 1, total: 100, saved: 31 } },
      { stats: { ...state.stats, auto: { ...state.stats.auto, commands: 2 } } },
      { stats: { folds: 1, before: 50, after: 55, repeats: 3, queries: 0, last: 0 } },
      { stats: { folds: 2, before: 50, after: 49, repeats: 3, queries: 0, last: 0 } },
    ];
    for (const [index, fields] of invalid.entries()) {
      await writeFile(join(dir, String(index).repeat(64) + ".json"),
        JSON.stringify({ ...state, ...fields }), { mode: 0o600, flag: "wx" });
    }
    const summary = await dashboardDetails(root);
    expect(summary).toMatchObject({ projects: 1, skipped: invalid.length, saved: 30, auto: { folds: 1 } });
    expect(summary.rows.map(row => row.id)).toEqual([projectId(first)]);
  });
});
