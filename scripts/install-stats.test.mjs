import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyStats } from "./install-stats.mjs";

// Build the genuine local CLI with pnpm plugin:build before running this suite.
const worker = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const expected = { directHook: true, liveSubmission: false, modelCalls: 0, decision: "block" };

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "install-stats-")));
  const profile = join(base, "profile"), tmp = join(base, "temp"), cwd = join(base, "project-a");
  const env = { HOME: base, CODEX_HOME: join(base, ".codex"), NIX_IR_HOME: profile, TMPDIR: tmp };
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]]);
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(base, { force: true, recursive: true });
  });
  Object.assign(process.env, env);
  for (const path of [tmp, cwd]) await mkdir(path, { mode: 0o700 });
  const run = (args, input = "") => JSON.parse(execFileSync(process.execPath, [worker, ...args], {
    cwd, env: { ...env, NIX_IR_LOCAL_ONLY: "1" }, input, encoding: "utf8", timeout: 15000,
  }));
  for (const flag of ["all", "compression", "optimize"]) run([flag, "on"]);
  return { args: { worker, cwd, threadId: randomUUID() }, run, tmp, profile };
}

test("trusted hook reads project stats in plan mode without recording a submission", async t => {
  const { args, run, profile } = await fixture(t);
  run(["memo", "set"], JSON.stringify({ context: "private project note" }));
  const dir = join(profile, ".v2");
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const path = join(dir, files[0]), prior = await readFile(path);
  assert.deepEqual(await verifyStats(args), { ...expected, mode: "project", threadProvided: true });
  assert.deepEqual(await verifyStats({ ...args, threadId: undefined }),
    { ...expected, mode: "project", threadProvided: false });
  assert.deepEqual(await readFile(path), prior);
  assert.deepEqual(await readdir(dir), files);
});

test("folder exclusions and disabled optimization stay intact after isolated checks", async t => {
  const { args, run, tmp, profile } = await fixture(t);
  const isolated = { ...expected, mode: "isolated", threadProvided: false };
  run(["disable"]);
  assert.deepEqual(await verifyStats(args), isolated);
  assert.equal(run(["status"]).enabled, false);
  run(["reset"]);
  run(["optimize", "off"]);
  assert.deepEqual(await verifyStats(args), isolated);
  assert.equal(run(["status"]).optimize, false);
  assert.deepEqual(await readdir(profile), [".bindings"]);
  assert.deepEqual(await readdir(tmp), []);
});

test("a broken eligible project cannot be reported as an isolated success", async t => {
  const { args, profile, tmp } = await fixture(t);
  await writeFile(join(profile, ".v2"), "invalid state");
  const error = { message: "NIX-IR 통계 로컬 훅 검증에 실패했습니다." };
  await assert.rejects(verifyStats(args), error);
  const link = join(tmp, "auto.cjs");
  await symlink(worker, link);
  await assert.rejects(verifyStats({ ...args, worker: link }), error);
});
