import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerLabel, setAll, setComposer, setCompression, setMenuName } from "../auto/bindings.js";
import { Project, projectId, turnKey } from "../optimize/project.js";
import { menuReport } from "../menu/report.js";

let dir: string, state: string, home: string;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const auto = (directory: string) => ({ directory, project: "auto-" + hash(directory).slice(0,32) });
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "nix-menu-")));
  state = join(dir, "state");
  home = join(dir, "codex");
  await mkdir(home, { mode: 0o700 });
  await setAll(state, true);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("matches project sections to independent counters without scanning the directories or sharing configuration", async () => {
  const a = auto(join(dir, "one", "결제 앱"));
  const b = { directory: join(dir, "two", "결제 앱"), project: "bound" };
  await writeFile(join(state, ".bindings", hash(b.directory) + ".json"), JSON.stringify({p: b.project}), {mode: 0o600});
  const file = join(home,"config.toml");
  const raw = ['setting = "private-value"', '[projects."' + a.directory + '"]',
    "[projects.'" + b.directory + "'] # bound", '[projects."/unused/project"]'].join("\n");
  await writeFile(file, raw, { mode: 0o600 });
  const p = new Project(state, a), q = new Project(state, b);
  const key = turnKey({session_id:"synthetic", turn_id:"initial"})!;
  await p.permit(key);
  for (let i = 0; i < 12; i++) await p.skip(i < 9 ? "unsupported_command" : "short_log", key);
  await q.record(640,40,4);
  const report = await menuReport(state,home);
  expect(report.rows).toHaveLength(2);
  const find = (id: string) => report.rows.find(row=>row.id===id)!;
  expect(find(projectId(a))).toMatchObject({label:"결제 앱", metrics:{saved:0, activity:{commands:12,reason:"unsupported_command",count:9}}});
  expect(find(projectId(b))).toMatchObject({label:"결제 앱", metrics:{saved:600}});
  expect(find(projectId(b)).metrics.activity).toBeUndefined();
  expect(JSON.stringify(report)).not.toMatch(/private-value|unused|synthetic|[a-f0-9]{64}/u);
  expect(JSON.stringify(report)).not.toContain(dir);
  expect(await readFile(file,"utf8")).toBe(raw);
  await setMenuName(state,projectId(b),"별칭");
  const aliases = await menuReport(state,home);
  expect(aliases.rows.find(row=>row.id===projectId(b))?.label).toBe("별칭");
  await setMenuName(state,projectId(b));
  expect((await menuReport(state,home)).rows.find(row=>row.id===projectId(b))?.label).toBe("결제 앱");
});

it("retains diagnostics when no approved project label is available", async () => {
  const a=auto(join(dir,"private"));
  await new Project(state,a).memo({context:"do not display"});
  const backup=join(dir,"backup.toml");
  await writeFile(backup,'[projects."'+a.directory+'"]',{mode:0o600});
  await symlink(backup,join(home,"config.toml"));
  const r=await menuReport(state,home);
  expect(r.rows[0].label).toBeUndefined();
  expect(r.rows[0].metrics.activity).toMatchObject({commands:0,count:0});
  expect(JSON.stringify(r)).not.toContain("do not display");
});

it("ignores zero-count reasons so an idle project can be decoded by the menu", async () => {
  await new Project(state, auto(join(dir, "idle"))).memo({});
  const folder = join(state, ".v2");
  const path = join(folder, (await readdir(folder)).find(name => name.endsWith(".json"))!);
  const data = JSON.parse(await readFile(path, "utf8"));
  data.stats.auto.reasons.short_log = 0;
  await writeFile(path, JSON.stringify(data));
  const report = await menuReport(state, home);
  expect(report.rows[0].metrics.activity).toEqual({commands: 0, count: 0});
  expect(report.rows[0].metrics.activity?.reason).toBeUndefined();
});

it("does not print a token-shaped project basename or an unsafe directory", async () => {
  const a=auto(join(dir,"c".repeat(40)));
  await new Project(state,a).memo({});
  await writeFile(join(home,"config.toml"),'[projects."'+a.directory+'"]',{mode:0o600});
  expect((await menuReport(state,home)).rows[0].label).toBeUndefined();
});

it("links only the current registered workspace even when menu aliases and historical rows exist", async () => {
  const a = auto(join(dir, "project-a"));
  const b = { directory: a.directory, project: "current" };
  const other = auto(join(dir, "another", "PROJECT-A"));
  await setComposer(state, true);
  await setCompression(state, true);
  await writeFile(join(state, ".bindings", hash(b.directory) + ".json"), JSON.stringify({ p: b.project }), { mode: 0o600 });
  await registerLabel(state, b);
  await new Project(state, a).memo({});
  await new Project(state, b).memo({});
  await setMenuName(state, projectId(b), "별칭");
  const config = join(home, "config.toml");
  await writeFile(config, '[projects."' + b.directory + '"]', {mode: 0o600});
  const rows = (await menuReport(state, home)).rows;
  expect(rows.find(r => r.id === projectId(a))?.inputKey).toBeUndefined();
  expect(rows.find(r => r.id === projectId(b))).toMatchObject({
    label: "별칭", inputKey: "0e3ffbf31db2e5b45f9fe42abf9ae60d",
  });
  await writeFile(config, [a, other].map(r => '[projects."' + r.directory + '"]').join("\n"));
  expect((await menuReport(state, home)).rows.every(r => !r.inputKey)).toBe(true);
  await writeFile(config, '[projects."' + b.directory + '"]');
  await registerLabel(state, other);
  expect((await menuReport(state, home)).rows.every(r => !r.inputKey)).toBe(true);
});

it("only exposes the latest five live user submission times per project, never permit or delegated data", async () => {
  const a = new Project(state, auto(join(dir, "a")));
  await a.record(750, 30, 4);
  const folder = join(state, ".v2");
  const path = join(folder, (await readdir(folder)).find(n => n.endsWith(".json"))!);
  const data = JSON.parse(await readFile(path,"utf8"));
  const now = Date.now();
  const times = Array.from({length: 7}, (_, i) => now - 1000 * (9-i));
  const permits = times.map(submittedAt => ({submittedAt, expires: now + 60000, key: hash("private-id")}));
  Object.assign(data, {permits: [
    ...permits, { delegatedAt: now, expires: now + 1e5 }, {submittedAt: now - 50, expires: now - 5},
    {submittedAt: now + 1e5, expires: now + 2e5}, {submittedAt: now - 1, expires: now + 2e7},
  ]});
  await writeFile(path, JSON.stringify(data));
  const b = new Project(state, auto(join(dir, "b")));
  await b.memo({});
  const report = await menuReport(state,home);
  expect(report.rows.find(r => r.metrics.folds)?.submissions).toEqual(times.slice(-5).reverse());
  expect(report.rows.find(r => !r.metrics.folds)?.submissions).toBeUndefined();
  expect(JSON.stringify(report)).not.toMatch(/permits|delegatedAt|[a-f0-9]{64}/u);
  await writeFile(path, JSON.stringify({...data, permits: [{}]}));
  expect((await menuReport(state,home)).rows.find(r => r.metrics.folds)?.submissions).toBeUndefined();
});
