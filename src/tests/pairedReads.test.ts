import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { fileReadKind, restoreRead } from "../optimize/fileReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { restoreOverlap } from "../optimize/overlap.js";
import { active, Project, turnKey } from "../optimize/project.js";

const ids = { session_id: "paired", turn_id: "mixed" };
const path = "update.sql", command = "wc -l update.sql && sed -n '1,180p' update.sql";
const rows = Array.from({ length: 90 }, (_, i) => "SELECT " + (i + 1) + " AS item_number;\r\n");
const body = rows.join("").trimEnd();
const count = "      89 update.sql\n";
const header = "Chunk ID: b\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n";
const source = [{ path, start: 1, text: body }];
let base: string, cwd: string, root: string, project: Project;
const submit = (prompt: string) => submitted(root, { cwd, ...ids, prompt, hook_event_name: "UserPromptSubmit" });
const run = (cmd: string, tool_response: unknown, input = {}) => lifecycle(root, "result", {
  cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { cmd, ...input }, tool_response,
});
const candidates = () => project.readCandidates(turnKey(ids)!, ids.session_id);

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-paired-")));
  cwd = join(base, "workspace");
  root = join(base, "state");
  await mkdir(join(cwd, "docs"), { recursive: true, mode: 0o755 });
  await writeFile(join(cwd, path), body);
  for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
  await submit("Review the SQL edits.");
  project = new Project(root, (await active(root, cwd))!);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("one file span and one scoped inspection", () => {
  it("anchors one verified file beside status and listing results without guessing their boundary",async()=>{
    const head=rows.slice(0,60).join("");
    const tail=" M update.sql\nnotes.txt\nupdate.sql\n";
    const cmd="head -60 update.sql; git status --short; ls -1";
    expect(fileReadKind(cmd,cwd)).toBe("range");
    expect(await run(cmd,head+tail)).toBeUndefined();
    const copy=await run(cmd,head+tail);
    expect(restoreRead(head+tail,copy!.reason!)).toBe(head+tail);
    const next="new file\n"+tail;
    const delta=await run("ls -1 && git status --short && head -60 update.sql",next+head);
    expect(restoreOverlap(source,delta!.reason!)).toBe(next+head);
    expect(delta?.reason).toContain(next);
    expect(await run(cmd,"extra\n"+head+tail)).toBeUndefined();
    await disable(root,join(cwd,"docs"));
    expect(await run("head -60 update.sql; git status; ls docs",head+tail)).toBeUndefined();
    for (const invalid of ["cat update.sql; git status; ls $dir", "git status; cat update.sql; ls",
      "cat update.sql; git status; git add .", "cat -- update.sql; git status; ls",
      "cat update.sql; git status; ls; ls; ls", "cat update.sql; git status; ls ../src"])
      expect(fileReadKind(invalid,cwd),invalid).toBeUndefined();
  });
  it("keeps a line count out of source coordinates and restores exact repeats with current metadata", async () => {
    const raw = count + body;
    expect(fileReadKind(command, cwd)).toBe("range");
    expect(await run(command, raw)).toBeUndefined();
    const copy = await run(command, header + raw);
    expect(restoreRead(raw, copy!.reason!)).toBe(header + raw);
    const slice = rows.slice(10, 70).join("");
    const delta = await run("sed -n '11,70p' update.sql", slice);
    expect(delta?.reason).toContain("@@ unchanged update.sql [11..70] @@");
    expect(restoreOverlap(source, delta!.reason!)).toBe(slice);
    expect(await project.stats()).toMatchObject({ commands: 3, duplicate: { folds: 2 },
      auto: { reasons: { read_baseline: 1 } } });
    expect(JSON.stringify(await candidates())).not.toMatch(/SELECT|update\.sql|wc -l|item_number/u);
  });

  it("keeps count padding, exact filename, missing LF and changed lines when a prior file is reused", async () => {
    expect(await run("cat update.sql", body)).toBeUndefined();
    const current = body.replace(rows[22], "SELECT '수정';\r\n");
    await writeFile(join(cwd, path), current);
    const raw = header + "89 ./update.sql\n" + current;
    const delta = (await run("/usr/bin/wc -l './update.sql' &&\n cat update.sql", raw))!.reason!;
    expect(delta).toContain("@@ output 1 @@\n89 ./update.sql\n@@ unchanged update.sql [1..22] @@");
    expect(delta).toContain("@@ new update.sql [23..23] @@\nSELECT '수정';\r\n");
    expect(restoreOverlap(source, delta)).toBe(raw);
    expect(() => restoreOverlap(source, delta.replace("89 ./", "90 ./"))).toThrow();
    expect(() => restoreOverlap(source, delta.replace("output 1", "output 2"))).toThrow();
    expect((await project.stats()).changed).toMatchObject({ folds: 1, before: countTokens(raw), after: countTokens(delta) });
  });

  it("rechecks the entire counted file, including changes outside the visible range", async () => {
    const cmd = "wc -l update.sql && head -60 update.sql";
    const first = rows.slice(0, 60).join("");
    expect(await run(cmd, count + first)).toBeUndefined();
    await writeFile(join(cwd, path), body + "\n");
    const next = "90 update.sql\n" + first;
    const delta = (await run(cmd, next))!.reason!;
    expect(restoreOverlap([{ path, start: 1, text: first }], delta)).toBe(next);
    expect(delta).toContain("90 update.sql\n@@ unchanged update.sql [1..60] @@");
    await writeFile(join(cwd, path), body + "\npassword=outside");
    expect(await run(cmd, next)).toBeUndefined();
    expect((await project.stats()).auto).toMatchObject({ folds: 1, reasons: { read_unverified: 1 } });
  });

  it("preserves variable inspection rows in either order and never promotes them to source lines", async () => {
    const cmd = "rg -n 'SELECT|FROM' docs | head -10 && cat update.sql";
    const previous = "docs/a.sql:15:SELECT customer\n";
    expect(await run(cmd, previous + body)).toBeUndefined();
    const next = "@@ unchanged update.sql [1..3] @@\ndocs/a.sql:18:SELECT account\r\n";
    const delta = (await run(cmd, next + body))!.reason!;
    expect(delta).toContain("@@ output 2 @@\n" + next);
    expect(restoreOverlap(source, delta)).toBe(next + body);
    const prefix = rows.slice(0, 60).join("");
    for (const [side, suffix] of [["git status --short", " M update.sql\n?? docs/a.sql"], ["ls -la", "update.sql\n"],
      ["grep -n SELECT update.sql", "34:SELECT 34 AS item_number;\r\n"], ["wc -l update.sql", count]]) {
      const raw = prefix + suffix;
      const result = await run("head -60 update.sql; " + side, { exit_code: 0, stdout: raw });
      expect(restoreOverlap(source, result!.reason!)).toBe(raw);
    }
    expect(await candidates()).toHaveLength(1);
  });

  it("leaves mismatches, merged boundaries, untrusted results, over-budget reads and excluded operands untouched", async () => {
    const raw = count + body;
    for (const value of ["90 update.sql\n" + body, "89 wrong.sql\n" + body, "warning\n" + raw,
      raw + "\n", raw.slice(2, -2), { output: raw, exit_code: 1 }, { output: raw, exit_code: 0, stderr: "warning" },
      { stdout: raw, exit_code: 0, truncated: true }]) expect(await run(command, value)).toBeUndefined();
    expect(await run(command, raw, { max_output_tokens: countTokens(raw) + 95 })).toBeUndefined();
    expect(await run(command, raw, { workdir: "/elsewhere" })).toBeUndefined();
    expect(await run("cat update.sql && wc -l update.sql", body + count)).toBeUndefined();
    expect(await run("git status && cat update.sql", "unexpected" + body)).toBeUndefined();
    expect(await run("git status && cat update.sql", "password=example\n" + body)).toBeUndefined();
    await symlink(join(cwd, path), join(cwd, "alias.sql"));
    expect(await run("git status && cat alias.sql", body)).toBeUndefined();
    await disable(root, join(cwd, "docs"));
    expect(await run("rg marker docs && cat update.sql", "marker\n" + body)).toBeUndefined();
    expect(await run("cat update.sql && git -C docs status", body)).toBeUndefined();
    expect(await candidates()).toEqual([]);
    expect(await run(command, raw)).toBeUndefined();
    await submit("raw output");
    expect(await run(command, raw)).toBeUndefined();
    expect((await project.stats()).auto).toMatchObject({ folds: 0, reasons: { read_baseline: 1, raw_requested: 1 } });
  });

  it("refuses raw modes, indirect reads, writes, private operands and unbounded or ambiguous pairs", () => {
    for (const cmd of [
      "wc -l update.sql && cat -- update.sql", "wc -l update.sql; sed -n -e '1,80p' update.sql",
      "wc -l wrong.sql && cat update.sql", "wc -l update.sql", "wc -l < update.sql && cat update.sql",
      "wc -l update.sql README.md && cat update.sql", "wc -l $file && cat update.sql",
      "wc -l update.sql | cat update.sql", "wc -l update.sql || cat update.sql", "wc -c update.sql && cat update.sql",
      "rg --pre tool marker docs && cat update.sql", "rg marker ../src && cat update.sql",
      "/project/bin/rg marker docs && cat update.sql", "./git status && cat update.sql",
      "git diff --output=report && cat update.sql", "git status && cat secrets.ts", "cat update.sql && git add .",
      "cat update.sql && git status --raw", "cat update.sql && git -C private status", "cat update.sql && git status > x",
      "cat update.sql && rg marker docs && git status", "wc -l update.sql && cat update.sql; rm update.sql",
    ]) expect(fileReadKind(cmd, cwd), cmd).toBeUndefined();
  });
});
