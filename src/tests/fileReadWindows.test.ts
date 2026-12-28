import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disable, setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { fileReadKind, observeConcat, observeRead, reduceRead, restoreRead, snapshotOutput } from "../optimize/fileReads.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import { restoreOverlap } from "../optimize/overlap.js";
import { active, Project } from "../optimize/project.js";

const path = "src/주문 내역/items.ts", quoted = "'" + path + "'";
const rows = Array.from({ length: 120 }, (_, i) => "export const order" + (i + 1) + " = " + i + ";\r\n");
const part = (start = 1, end = rows.length) => rows.slice(start - 1, end).join("");
const ids = { session_id: "read-window", turn_id: "range-check" };
let base: string, cwd: string, root: string, file: string;
const event = (command: string, tool_response: unknown, input = {}) => ({
  cwd, ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command, ...input }, tool_response,
});
async function verified(command: string, output: string) {
  const read = await observeRead(event(command, output), cwd);
  if (!read || "reason" in read) throw Error(command + " was rejected " + read?.reason);
  return read;
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nix-windows-")));
  cwd = join(base, "workspace");
  root = join(base, "state");
  file = join(cwd, path);
  await mkdir(join(cwd, "src/주문 내역"), { recursive: true, mode: 0o755 });
  await writeFile(file, part(), { mode: 0o644 });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("literal file windows", () => {
  it("maps chained filters to the same underlying file coordinates, including continued pipelines", async () => {
    const body = part(21, 90);
    const first = await verified("sed -n '21,90p' " + quoted, body);
    for (const command of [
      "tail -n+21 " + quoted + " | head -n70",
      "head --lines=90 " + quoted + " | tail --lines 70",
      "\t/usr/bin/cat\t\"./src/./주문 내역/items.ts\"|tail -n +21|head -70\n",
      "cat '" + file + "' |\n  sed -n '21, 90p' ",
      "/usr/bin/sed  -n  '10,100p'  " + quoted + " | sed -n 12,81p",
      "sed -n '21,$p' " + quoted + " | /usr/bin/head --lines=70",
      "tail --lines=+11 " + quoted + " | sed -n '11,80p'",
    ]) {
      expect(fileReadKind(command, cwd), command).toBe("range");
      expect(await verified(command, body)).toMatchObject({
        key: first.key, span: { path, start: 21, end: 90 }, parts: [{ path, start: 21, size: 70 }],
      });
    }
    expect(fileReadKind("cat " + quoted + "\n/bin/cat README.md", cwd)).toBe("full");
    expect(await observeRead(event("head -90 " + quoted + "|tail -70", part(20, 89)), cwd))
      .toEqual({ reason: "read_unverified" });
  });

  it("counts from actual EOF, including an unterminated final row and a single numbered line", async () => {
    const final = "last row ".repeat(30);
    await writeFile(file, part(1, 119) + final);
    const body = part(51, 119) + final;
    const command = "head -n200 " + quoted + "|tail -n70";
    expect((await verified(command, body)).span).toMatchObject({ start: 51, end: 200 });
    expect((await verified("sed -n '120p' " + quoted, final)).span).toMatchObject({ start: 120, end: 120 });
    expect((await verified("sed -n '$p' " + quoted, final)).span).toMatchObject({ start: 120 });
    expect(await observeRead(event(command, body + "\n"), cwd)).toEqual({ reason: "read_unverified" });
  });

  it("checks every path and byte in mixed multiline requests without accepting extra shell syntax", async () => {
    await writeFile(join(cwd, "a.ts"), part(1, 20));
    const command = "  /bin/cat\ta.ts\t'./a.ts' &&\n  tail -n+61 " + quoted + " | head -30;\ncat " + quoted + "\n";
    const body = part(1, 20) + part(1, 20) + part(61, 90) + part();
    const accept = vi.fn(async (_path: string) => true);
    const result = await observeConcat(event(command, body), undefined, cwd, accept);
    expect(result).toMatchObject({ inspection: true, text: body });
    expect(accept.mock.calls.flat()).toEqual(["a.ts", "a.ts", path, path]);
    expect(await observeConcat(event(command, body.slice(1)), undefined, cwd, accept))
      .toEqual({ reason: "read_unverified" });
    expect(await observeConcat(event(command, body), undefined, cwd, async p => p !== path))
      .toEqual({ reason: "read_unverified" });
    expect(await observeConcat(event("cat -- a.ts a.ts", body), ["a.ts", "a.ts"], cwd, accept)).toBeUndefined();
  });

  it("keeps raw modes, unbounded filters, expansions, traversal and alternate inputs ineligible", async () => {
    for (const cmd of [
      "cat -- a.ts | head -n20", "sed -n -e '1,20p' a.ts", "cat a.ts|sed -n -e '1,20p'",
      "cat a.ts | head", "cat a.ts | tail -f", "cat a.ts | head --lines=0", "cat a.ts|head -n-8",
      "cat a.ts b.ts|head -n8", "head -n10 a.ts | tail -n5 extra.ts", "cat a.ts | tail -80 > out.ts",
      "cat a.ts | head -20 || cat b.ts", "cat a.ts | head -1 | head -1 | head -1",
      "cat a.ts | sed -n '1,20p;w /tmp/x'", 'sed -n "1,$p" a.ts', "sed -n 1,$p a.ts",
      "tail -n+30 $(pwd)/a.ts | head -20", "head -n20 src/./../a.ts", "cat 'src/./secrets.ts'",
      "cat src//a.ts", "head -n10 'src/credentials.json'", "cat a.ts\nrm b.ts", "cat a.ts; ;cat b.ts",
      "cat a.ts |\ncat b.ts", "cat a.ts\r\ncat b.ts", "cat 'a.ts|head -10'", "cat 'a.ts'junk.ts",
      "cat a.ts || true", "cat /tmp/a.ts", "cd src && cat a.ts", "cat a.ts && ".repeat(8) + "cat b.ts",
      "cat " + Array(17).fill("a.ts").join(" "),
    ]) expect(fileReadKind(cmd, cwd), cmd).toBeUndefined();

    const command = "cat " + quoted + " | head -n80";
    await writeFile(file, part() + ["PASSWORD", "outside-window"].join("="));
    expect(await observeRead(event(command, part(1, 80)), cwd)).toEqual({ reason: "read_unverified" });
    await symlink(file, join(cwd, "alias.ts"));
    expect(await observeRead(event("head -n80 alias.ts", part(1, 80)), cwd)).toEqual({ reason: "read_unverified" });
  });
});

const early = "Exit code: 0\nWall time: 0.1 seconds\nOutput:\n";
const recent = "Chunk ID: call-b\r\nWall time: 0.23 seconds\r\nProcess exited with code 0\r\nOutput:\r\n";

describe("completed shell result headers", () => {
  it("checks structured transport metadata and rejects incomplete or ambiguous bodies", async () => {
    const command = "cat " + quoted;
    const output = part();
    const response = { output, chunk_id: "call-2", exit_code: 0, wall_time_seconds: 0.1, original_token_count: countTokens(output) };
    const check = (extra: object) => observeRead(event(command, { ...response, ...extra }), cwd);
    expect(await check({})).toMatchObject({ text: output, snapshot: (await verified(command, output)).snapshot });
    for (const fields of [{ chunk_id: {} }, { session_id: 123 }, { extra: output }, { wall_time_seconds: -1 },
      { original_token_count: null }, { original_token_count: 0.5 }])
      expect(await check(fields)).toEqual({ reason: "parse_error" });
    expect(await check({ original_token_count: 0 })).toEqual({ reason: "truncated" });
    expect(await check({ stdout: "lost" })).toEqual({ reason: "conflicting_output_fields" });
  });

  it("round-trips the current result with its own metadata and counts both complete wire strings", async () => {
    const command = "tail -n+21 " + quoted + " | head -n70";
    const body = part(21, 90);
    const first = await verified(command, early + body);
    expect(first.snapshot.lines).toHaveLength(70);
    expect(first.snapshot).toEqual((await verified(command, body)).snapshot);
    const next = body.replace(rows[44], "changed\r\n");
    await writeFile(file, part().replace(body, next));
    const changed = await reduceRead(await verified(command, recent + next), first.snapshot);
    if ("reason" in changed) throw Error(changed.reason);
    expect(changed.feedback.startsWith(recent + "NIX-IR file changed")).toBe(true);
    expect(changed.feedback).toContain("@@ -43,5 +43,5 @@");
    expect(changed.before).toBe(countTokens(recent + next));
    expect(changed.after).toBe(countTokens(changed.feedback));
    expect(restoreRead(early + body, changed.feedback)).toBe(recent + next);
    expect(await observeRead(event(command, recent + next, { max_output_tokens: countTokens(recent + next) + 95 }), cwd))
      .toEqual({ reason: "truncated" });
  });

  it("retains status on exact inspections and rejects incomplete, duplicated or conflicting markers", async () => {
    const body = part(1, 60), cmd = "ls -1";
    const inspect = (raw: unknown) => snapshotOutput(event(cmd, raw), [cmd]);
    const counted = "Process exited with code 0\nOriginal token count: " + countTokens(body) + "\nOutput:\n";
    const first = await inspect("Exit code: 0\n" + body);
    const next = await inspect(counted + body);
    if ("reason" in first || "reason" in next) throw Error("Expected a verified result");
    const same = await reduceRead(next, first.snapshot);
    if ("reason" in same) throw Error(same.reason);
    expect(restoreRead("Exit code: 0\n" + body, same.feedback)).toBe(counted + body);
    expect(same.feedback.startsWith(counted + "NIX-IR identical output ")).toBe(true);
    for (const bad of [
      recent + early + body, recent.replace("code 0", "code 2") + body,
      recent.replace("Output:\r\n", "") + body, early.replace("0.1", "bad") + body,
      recent + body + "Process running with session ID 99\n", "Output:\n" + body, recent + "  Exit code: 1\n" + body,
      recent.replace("call-b", ["ghp", "synthetic"].join("_")) + body, counted + body.slice(15), recent + "tokens truncated\n" + body,
      { exit_code: 0, stdout: recent + body }, { exit_code: 0, output: body, stderr: "failure" },
    ]) expect(await inspect(bad)).toHaveProperty("reason");
  });

  it("uses body coordinates for overlaps and still enforces nested exclusions and raw requests", async () => {
    for (const enable of [setAll, setCompression, setOptimization]) await enable(root, true);
    const submit = (prompt: string) => submitted(root, { cwd, ...ids, hook_event_name: "UserPromptSubmit", prompt });
    const run = (cmd: string, raw: string) => lifecycle(root, "result", event(cmd, raw));
    const first = early + part(1, 80), next = recent + part(21, 90);
    const command = "tail -n+21 " + quoted + " | head --lines=70";
    await submit("Review the edits.");
    expect(await run("head -n80 " + quoted, first)).toBeUndefined();
    const delta = await run(command, next);
    expect(delta?.reason?.startsWith(recent + "NIX-IR file overlap")).toBe(true);
    expect(restoreOverlap([{ path, start: 1, text: first }], delta!.reason!)).toBe(next);
    await disable(root, join(cwd, "src"));
    expect(await run(command, next)).toBeUndefined();
    await submit("raw output");
    expect(await run(command, next)).toBeUndefined();
    const project = new Project(root, (await active(root, cwd))!);
    expect((await project.stats()).auto).toMatchObject({ folds: 1, before: countTokens(next), after: countTokens(delta!.reason!),
      reasons: { read_baseline: 1, read_unverified: 1, raw_requested: 1 } });
    const dir = join(root, ".v2");
    const state = await readFile(join(dir, (await readdir(dir)).find(name => name.endsWith(".json"))!), "utf8");
    expect(state).not.toMatch(/order30|call-b|Wall time|items\.ts|주문 내역/u);
  });
});
