import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { composerBundle, composerSigning, signingCommand } from "./composer-signing.mjs";

const hash = "AB".repeat(20);
const row = '  1) ' + hash + ' "Apple Development: Example signing identity"';
const adHoc = 'Identifier=' + composerBundle + '\nSignature=adhoc\nTeamIdentifier=not set\n';
const signed = (dr, team = "TEST") =>
  'Identifier=' + composerBundle + '\nAuthority=Example\nTeamIdentifier=' + team + '\ndesignated => ' + dr;

// Only fixtures. No signing, keychain access, home directories or running apps.
async function fixture(t, prior) {
  const home = await mkdtemp(join(tmpdir(), "composer-signing-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const dir = join(home, ".local/share/nix-ir");
  const installed = join(home, "Applications/NIX-IR Composer.app");
  const next = join(home, "stage/NIX-IR Composer.app");
  if (prior) await mkdir(installed, { recursive: true });
  const f = { home, dir, file: join(dir, "composer-signing.json"), installed, next, prior,
    candidate: adHoc, identities: row, calls: [], requirements: [] };
  f.run = (tool, args) => {
    f.calls.push([tool, ...args]);
    if (tool === "/usr/bin/security") {
      assert.deepEqual(args, ["find-identity", "-v", "-p", "codesigning"]);
      return f.identities;
    }
    assert.equal(tool, "/usr/bin/codesign");
    const path = args.at(-1);
    assert.ok([installed, next].includes(path));
    if (args[0] === "--display") return path === installed ? f.prior : f.candidate;
    assert.deepEqual(args.slice(0, 2), ["--verify", "--strict"]);
    if (args[2].startsWith("-R=")) {
      f.requirements.push([args[2], path]);
      if (f.reject === args[2]) throw Error("Requirement mismatch");
    }
    return "";
  };
  f.signing = composerSigning(f);
  return f;
}

test("no opt-in keeps both initial and existing ad hoc builds independent of keychain", async t => {
  for (const prior of [undefined, adHoc]) {
    const f = await fixture(t, prior);
    assert.equal(await f.signing.identity(), "-");
    await f.signing.verify(f.next);
    assert.ok(f.calls.every(([tool]) => tool === "/usr/bin/codesign"));
    await assert.rejects(readFile(f.file), { code: "ENOENT" });
    f.candidate = signed("new");
    await assert.rejects(f.signing.verify(f.next), /explicitly selected/);
  }
});

test("source and Homebrew accept only explicit signing preferences, shared across releases", async t => {
  const f = await fixture(t, adHoc);
  for (const args of [[], ["identity"], ["select"], ["select", hash, "other"], ["list", hash], ["constructor"]]) {
    await assert.rejects(signingCommand(args, f.signing), /Usage/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await signingCommand(["list"], f.signing))[0].fingerprint, hash);
  await signingCommand(["select", hash], f.signing);
  const updated = composerSigning(f);
  assert.deepEqual(await signingCommand(["status"], updated), {
    installed: "ad-hoc", selected: hash, mode: "certificate",
  });
  assert.equal(await updated.identity(), hash);
});

test("candidate pins only a full fingerprint, shared by builds in one home", async t => {
  const f = await fixture(t, adHoc);
  f.identities = [row, '  2) ' + "C".repeat(40) + ' "Developer ID Application: Example"',
    '  3) ' + "D".repeat(40) + ' "Local identity"', "    3 valid identities found"].join("\n");
  assert.equal(f.signing.list().length, 2);
  for (const invalid of ["-", "Example", hash.slice(1), hash + "Z", "D".repeat(40)])
    await assert.rejects(f.signing.select(invalid));
  await f.signing.select(hash.toLowerCase());
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), { fingerprint: hash });
  assert.equal((await lstat(f.file)).mode & 0o777, 0o600);
  assert.equal(await composerSigning(f).identity(), hash);
  const isolated = await fixture(t);
  assert.equal(await isolated.signing.identity(), "-");
  await assert.rejects(f.signing.verify(f.next), /downgraded/);
  f.candidate = signed("new");
  await f.signing.verify(f.next);
  assert.deepEqual(f.requirements, [['-R=certificate leaf = H"' + hash + '"', f.next]]);
});

test("missing selection, unavailable and duplicate identities never downgrade a signed app", async t => {
  const f = await fixture(t, signed("old"));
  assert.equal((await f.signing.status()).mode, "blocked");
  await assert.rejects(f.signing.identity(), /missing/);
  await assert.rejects(f.signing.verify(f.next), /explicitly selected/);
  await f.signing.select(hash);
  f.candidate = signed("new");
  for (const identities of ["", row + "\n" + row]) {
    f.identities = identities;
    await assert.rejects(f.signing.select(hash), /unambiguous/);
    await assert.rejects(f.signing.identity(), /ambiguous/);
    await assert.rejects(f.signing.verify(f.next), /ambiguous/);
  }
});

test("certificate updates require leaf pin, same team, bundle ID and both designated requirements", async t => {
  const f = await fixture(t, signed("old"));
  await f.signing.select(hash);
  f.candidate = signed("new");
  await f.signing.verify(f.next);
  assert.deepEqual(f.requirements, [
    ['-R=certificate leaf = H"' + hash + '"', f.next],
    ["-R=old", f.next], ["-R=new", f.installed],
  ]);
  for (const [rule] of [...f.requirements]) {
    f.reject = rule;
    await assert.rejects(f.signing.verify(f.next), /mismatch/);
  }
  f.reject = undefined;
  f.candidate = signed("new", "OTHER");
  await assert.rejects(f.signing.verify(f.next), /team/);
  f.candidate = signed("new").replace(composerBundle, "other.app");
  await assert.rejects(f.signing.verify(f.next), /identifier/);
  f.candidate = signed("");
  await assert.rejects(f.signing.verify(f.next), /Incomplete/);
});

test("unsafe preferences and redirected directories fail closed", async t => {
  const f = await fixture(t);
  await f.signing.select(hash);
  await chmod(f.file, 0o644);
  await assert.rejects(f.signing.identity(), /private/);
  await chmod(f.file, 0o600);
  await writeFile(f.file, JSON.stringify({ fingerprint: "-", extra: true }));
  await assert.rejects(f.signing.identity(), /private/);
  await rm(f.file);
  const other = join(f.home, "other");
  await writeFile(other, JSON.stringify({ fingerprint: hash }), { mode: 0o600 });
  await link(other, f.file);
  await assert.rejects(f.signing.identity(), /private/);
  await rm(f.file);
  await symlink(other, f.file);
  await assert.rejects(f.signing.select(hash), /private/);
  await rm(f.dir, { recursive: true });
  await symlink(f.home, f.dir);
  await assert.rejects(f.signing.select(hash), /private/);
});
