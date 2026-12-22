import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setAll, setMenuName } from "../auto/bindings.js";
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
