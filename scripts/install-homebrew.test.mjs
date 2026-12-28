import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installerArgs, workspace } from "./homebrew.mjs";

test("brew CLI passes only supported installer commands and backup IDs", () => {
  const id = "00000000-1111-2222-3333-444444444444";
  assert.deepEqual(installerArgs(["setup"]), []);
  for (const action of ["check", "verify"]) assert.deepEqual(installerArgs([action]), ["--" + action]);
  for (const action of ["resume", "rollback"]) assert.deepEqual(installerArgs([action,id]), ["--" + action,id]);
  for (const bad of [[], ["setup","--force"], ["resume","../other"], ["rollback"], ["approve"]]) {
    assert.throws(() => installerArgs(bad));
  }
});

test("brew copy keeps checkpoints, isolates releases and rejects replaced source and links", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "nix-brew-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "source"), base = join(dir, "private");
  await mkdir(src);
  await writeFile(join(src, "test.js"), "original");
  await assert.rejects(workspace(src,base,"1.0.0",false));
  const dest = await workspace(src,base,"1.0.0",true);
  await writeFile(join(dest,"checkpoint"), "keep");
  assert.equal(await workspace(src,base,"1.0.0",false),dest);
  assert.equal(await workspace(src,base,"1.0.0",true),dest);
  assert.equal(await readFile(join(dest,"checkpoint"),"utf8"),"keep");
  await writeFile(join(dest,"test.js"),"edited");
  await assert.rejects(workspace(src,base,"1.0.0",true),/differs/);
  assert.equal(await readFile(join(dest,"test.js"),"utf8"),"edited");
  assert.equal(await readFile(join(src,"test.js"),"utf8"),"original");
  assert.notEqual(await workspace(src,base,"1.0.1",true),dest);
  await symlink(src,join(base,"1.0.2"));
  await assert.rejects(workspace(src,base,"1.0.2",true),/private user/);
  await assert.rejects(workspace(src,base,"../1.0.2",true));
});

test("formula and cask reuse the same build without wrapper metadata", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "nix-shared-")));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const src = join(dir, "src"), base = join(dir, "private");
  await mkdir(src);
  await writeFile(join(src, "script"), "original");
  await writeFile(join(src, ".brew-release"), "1.0.0");
  const dest = await workspace(src, base, "1.0.0", true, ["script"]);
  await assert.rejects(readFile(join(dest, ".brew-release")), { code:"ENOENT" });
  await writeFile(join(src, ".brew-release"), "other");
  assert.equal(await workspace(src, base, "1.0.0", false, ["script"]), dest);
  await assert.rejects(workspace(src, base, "1.0.0", false, ["absent"]), /Incomplete/);
  await writeFile(join(src, "script"), "updated");
  await assert.rejects(workspace(src, base, "1.0.0", true, ["script"]), /differs/);
});
