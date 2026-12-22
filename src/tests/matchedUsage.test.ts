import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMenuName, setAll, setCompression, setMenuName, setOptimization } from "../auto/bindings.js";
import { syncModel } from "../optimize/hooks.js";
import { active, dashboard, dashboardDetails, Project, projectId, turnKey } from "../optimize/project.js";

const binding = { directory: "/private/work/project-a", project: "synthetic" };
const key = (id: string) => turnKey({ session_id: "synthetic-session", turn_id: id })!;
const a = key("turn-a"), b = key("turn-b"), c = key("turn-c");
const usage = (at = Date.now()) => ({ input: 90, cached: 70, uncached: 20, output: 10, total: 100, at });
let root: string, p: Project;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-matched-")));
  p = new Project(root, binding);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("completed-turn matches", () => {
  it("matches a native turn once, without using thread totals or counting the cache twice", async () => {
    vi.stubEnv("CODEX_HOME", root);
    vi.stubEnv("NIX_IR_V3", "1");
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
    const project = new Project(root, (await active(root, cwd))!);
    const session = randomUUID();
    const receipt = turnKey({ session_id: session, turn_id: "turn" })!;
    await project.permit(receipt);
    await project.record(100, 70, 4, receipt);
    const timestamp = new Date().toISOString();
    const day = timestamp.slice(0, 10);
    const dir = join(root, "sessions", ...day.split("-"));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "rollout-" + day + "T00-00-00-" + session + ".jsonl");
    const event = (type: string) => JSON.stringify({
      timestamp, type: "event_msg", payload: { type, turn_id: "turn" },
    }) + "\n";
    const unit = { input_tokens: 90, cached_input_tokens: 70, output_tokens: 10, total_tokens: 100 };
    const record = JSON.stringify({
      timestamp, type: "token_usage_record", payload: {
        session_id: session, thread_id: session, turn_id: "turn", response_id: "response",
        thread_token_usage: { ...unit, input_tokens: 990, total_tokens: 1000 },
        turn_token_usage: unit, usage: unit,
      },
    }) + "\n";
    await writeFile(path, event("task_started") + record + record, { mode: 0o600 });
    await syncModel(root, cwd, session);
    expect(await dashboard(root)).not.toHaveProperty("matched");
    await appendFile(path, event("task_complete"));
    await syncModel(root, cwd, session);
    await syncModel(root, cwd, session);
    expect(await dashboard(root)).toMatchObject({
      matched: { turns: 1, total: 100, saved: 30 }, lastModel: { total: 100, cached: 70, responses: 1 },
    });
  });

  it("counts only automatic reductions in the same completed turns, including observed zero", async () => {
    await p.permit(a);
    await p.permit(b);
    await p.permit(c);
    await p.record(250, 60, 3); // manual
    await p.record(100, 80, 4, a);
    await p.permit(a); // follow-up must not reset the delta
    await p.record(90, 50, 4, a);
    await p.record(300, 100, 4, b); // still in progress
    expect(await dashboard(root)).not.toHaveProperty("matched");
    await p.rememberModel(c, usage());
    expect((await dashboard(root)).matched).toEqual({ turns: 1, total: 100, saved: 0 });
    await p.rememberModel(a, usage());
    expect(await dashboard(root)).toMatchObject({
      matched: { turns: 2, total: 200, saved: 60 }, saved: 450,
      auto: { saved: 260 }, manual: { saved: 190 },
    });
    expect(await p.record(70, 20, 5, a)).toBe(false);
    expect(await p.allowed(a)).toBe(false);
    expect(await p.observeResult(a)).toBe("missing_permit");
    expect((await p.stats()).saved).toBe(450);
  });

  it("keeps matching atomic across multiple writers, repeated syncs, tied and out-of-order completions", async () => {
    for (const receipt of [a,b,c]) await p.permit(receipt);
    const writer = new Project(root, binding);
    await Promise.all(Array.from({length: 8}, (_, i) => (i % 2 ? p : writer).record(50, 25, 4, a)));
    const at = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(at + 5);
    await p.rememberModel(c, usage(at + 5));
    await Promise.all(Array.from({length: 10}, (_, i) => (i % 2 ? p : writer).rememberModel(i < 4 ? b : a, usage(at))));
    await writer.rememberModel(a, usage(at + 1));
    expect(await dashboard(root)).toMatchObject({
      lastModel: usage(at + 5), matched: { turns: 3, total: 300, saved: 200 }, auto: { folds: 8, saved: 200 },
    });
  });

  it("includes a successful duplicate and change but not a stale base or denied result", async () => {
    await p.permit(a);
    await p.permit(b, false);
    const snapshot = { digest: "e".repeat(64), lines: ["a".repeat(43)] };
    const seed = () => p.readBase(a, "synthetic-session", "d".repeat(64), snapshot);
    await seed();
    const id = (await seed())!.id;
    expect(await p.recordRead(a, id, "duplicate", 300, 200)).toBe(true);
    expect(await p.recordRead(a, id, "changed", 350, 200)).toBe(true);
    await p.clearReads("synthetic-session");
    expect(await p.recordRead(a, id, "duplicate", 500, 200)).toBe(false);
    expect(await p.record(175, 50, 4, b)).toBe(false);
    await p.rememberModel(a, usage());
    await p.rememberModel(b, usage());
    expect((await dashboard(root)).matched).toEqual({ turns: 2, total: 200, saved: 250 });
  });

  it("rejects unmatched, invalid and expired completions, including replay after receipt reissue", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await p.permit(a);
    await p.permit(b);
    await p.rememberModel(c, usage());
    await p.rememberModel(a, usage(now - 1));
    await p.rememberModel(a, usage(now + 1));
    await p.rememberModel(a, { ...usage(), total: 500 });
    expect(await dashboard(root)).not.toHaveProperty("matched");
    await p.rememberModel(a, usage());
    clock.mockReturnValue(now + 5 * 60 * 60 * 1000);
    await p.rememberModel(b, usage()); // completed after expiry
    await p.permit(a);
    await p.rememberModel(a, usage(now));
    expect((await dashboard(root)).matched).toEqual({ turns: 1, total: 100, saved: 0 });
  });

  it("keeps legacy savings separate and only recovers a proven zero when a post receipt exists", async () => {
    for (const receipt of [a,b,c]) await p.permit(receipt);
    await p.record(40, 20, 4, a);
    await p.observeResult(b);
    const dir = join(root, ".v2");
    const file = join(dir, (await readdir(dir)).find(f => f.endsWith(".json"))!);
    const old = JSON.parse(await readFile(file, "utf8"));
    for (const entry of old.permits) delete entry.autoSaved;
    await writeFile(file, JSON.stringify(old));
    const item = usage();
    await p.rememberModel(a, item);
    await p.rememberModel(c, item);
    expect(await dashboard(root)).toMatchObject({ saved: 20, lastModel: item });
    expect(await dashboard(root)).not.toHaveProperty("matched");
    await p.rememberModel(b, item);
    await p.rememberModel(b, item);
    expect((await dashboard(root)).matched).toEqual({ turns: 1, total: 100, saved: 0 });
  });
});

describe("project menu rows", () => {
  it("shows only explicit aliases and keeps two projects with the same name separate", async () => {
    const first = projectId(binding);
    const second = projectId({ ...binding, directory: "/other/work/project-a" });
    expect(await getMenuName(root, first)).toBeUndefined();
    await setMenuName(root, first, "  프로젝트 A  ");
    expect(await getMenuName(root, first)).toBe("프로젝트 A");
    expect(await getMenuName(root, second)).toBeUndefined();
    await expect(setMenuName(root, second, "/private/work")).rejects.toThrow();
    await expect(setMenuName(root, "../other", "alias")).rejects.toThrow();
    await setMenuName(root, first);
    expect(await getMenuName(root, first)).toBeUndefined();
  });

  it("keeps rows scoped, totals weighted, and does not expose private fields", async () => {
    expect((await dashboardDetails(root)).rows).toEqual([]);
    const other = { ...binding, directory: "/private/work/project-b" };
    const q = new Project(root, other);
    await p.memo({ task: "hidden-note" });
    await p.permit(a);
    await p.record(50, 30, 4, a);
    await p.rememberModel(a, usage());
    await q.permit(b);
    await q.record(100, 50, 5, b);
    await q.rememberModel(b, { ...usage(), output: 310, total: 400 });
    await writeFile(join(root,".v2","a".repeat(64)+".json"),"{}",{mode:0o600});
    const { rows, ...all } = await dashboardDetails(root);
    expect(all).toEqual(await dashboard(root));
    expect(all).toMatchObject({ projects: 2, skipped: 1, matched: { turns: 2, total: 500, saved: 70 } });
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === projectId(binding))?.metrics).toMatchObject({
      projects: 1, saved: 20, matched: { turns: 1, total: 100, saved: 20 },
    });
    expect(rows.find(row => row.id === projectId(other))?.metrics).toMatchObject({
      projects: 1, saved: 50, matched: { turns: 1, total: 400, saved: 50 },
    });
    for (const row of rows) expect(row.id).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(rows)).not.toMatch(/synthetic|hidden-note|private|project-a|project-b|permits|rows|[0-9a-f]{64}/);
  });
});
