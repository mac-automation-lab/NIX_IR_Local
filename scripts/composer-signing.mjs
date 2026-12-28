// A local opt-in shared by checkout, cask and menu updates. Never pick a
// signing key from the project, the current shell or the order of the list.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const composerBundle = "lab.mac-automation.nix-ir-composer";
const fingerprint = value => typeof value === "string" && /^[a-fA-F0-9]{40}$/.test(value);
const optional = path => lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
const codesign = "/usr/bin/codesign";

function macTool(tool, args) {
  const result = spawnSync(tool, args, {
    encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LANG: "C", LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) throw Error("Composer signature or signing identity check failed.");
  // codesign writes most of its display data to stderr.
  return result.stdout + "\n" + result.stderr;
}

function signature(run, app) {
  run(codesign, ["--verify", "--strict", app]);
  const info = run(codesign, ["--display", "--verbose=4", "-r-", app]);
  const id = /^Identifier=(.+)$/m.exec(info)?.[1];
  if (id !== composerBundle) throw Error("Unexpected Composer signing identifier.");
  if (/^Signature=adhoc$/m.test(info)) return { mode: "ad-hoc" };
  const requirement = /^designated => (.+)$/m.exec(info)?.[1];
  const team = /^TeamIdentifier=(.+)$/m.exec(info)?.[1];
  if (!team || team === "not set" || !requirement || !/^Authority=.+$/m.test(info)) throw Error("Incomplete Composer signature.");
  return { mode: "certificate", team, requirement };
}

export function composerSigning({ home = homedir(), run = macTool } = {}) {
  const installed = join(home, "Applications", "NIX-IR Composer.app");
  const dir = join(home, ".local/share/nix-ir");
  const file = join(dir, "composer-signing.json");
  const unsafe = () => Error("Expected a private user-owned composer-signing.json in a safe directory.");

  async function checkParents(create) {
    let path = await realpath(home);
    for (const part of [".local", "share", "nix-ir"]) {
      path = join(path, part);
      if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw unsafe();
    }
  }

  async function read() {
    const entry = await optional(file);
    if (!entry) return;
    await checkParents(false);
    if (!entry.isFile()) throw unsafe();
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) ||
          info.nlink !== 1 || info.size > 256) throw unsafe();
      const value = JSON.parse(await handle.readFile("utf8"));
      if (!fingerprint(value?.fingerprint) || Object.keys(value).length !== 1) throw unsafe();
      return value.fingerprint.toUpperCase();
    } finally { await handle.close(); }
  }

  function list() {
    const output = run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
    return [...output.matchAll(/^\s*\d+\) ([0-9a-fA-F]{40}) "(.+)"\s*$/gm)]
      .map(([, hash, name]) => ({ fingerprint: hash.toUpperCase(), name }))
      // The upgrade check requires an Apple team. Don't offer local
      // self-signed or installer certificates as application identities.
      .filter(({ name }) => /^(?:Apple Development|Apple Distribution|Developer ID Application|Mac Developer|3rd Party Mac Developer Application): .+/u.test(name));
  }

  function available(hash) {
    return list().filter(row => row.fingerprint === hash).length === 1;
  }

  async function select(value) {
    if (!fingerprint(value)) throw Error("Specify a full 40-hex certificate fingerprint.");
    const hash = value.toUpperCase();
    if (!available(hash)) throw Error("Select one valid, unambiguous code signing identity.");
    await checkParents(true);
    await read(); // Refuse to overwrite an unsafe existing preference.
    const temp = join(dir, ".signing-" + randomUUID());
    try {
      await writeFile(temp, JSON.stringify({ fingerprint: hash }) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return { selected: hash };
  }

  async function current() {
    const prior = await optional(installed);
    if (!prior) return { mode: "none" };
    if (!prior.isDirectory()) throw Error("Unexpected Composer install path.");
    return signature(run, installed);
  }

  async function status() {
    const selected = await read();
    const prior = await current();
    const blocked = selected ? !available(selected) : prior.mode === "certificate";
    return { installed: prior.mode, selected: selected ?? null,
      mode: blocked ? "blocked" : selected ? "certificate" : "ad-hoc" };
  }

  async function identity() {
    const state = await status();
    if (state.mode === "blocked") throw Error("Composer signing identity missing or ambiguous. Check composer-signing.mjs status and select.");
    return state.selected ?? "-";
  }

  async function verify(app) {
    const selected = await read();
    const prior = await current();
    const next = signature(run, app);
    if (!selected) {
      if (prior.mode === "certificate" || next.mode === "certificate")
        throw Error("A signed Composer update requires an explicitly selected identity.");
      return;
    }
    if (next.mode !== "certificate" || !available(selected))
      throw Error("Composer signing identity missing, ambiguous or downgraded.");
    const requireSignature = (path, requirement) => run(codesign, ["--verify", "--strict", "-R=" + requirement, path]);
    requireSignature(app, 'certificate leaf = H"' + selected + '"');
    if (prior.mode !== "certificate") return; // First migration may require macOS consent.
    if (next.team !== prior.team) throw Error("Composer signing team changed.");
    requireSignature(app, prior.requirement);
    requireSignature(installed, next.requirement);
  }

  return { list, select, status, identity, verify };
}

export async function signingCommand([action, ...args], signing = composerSigning()) {
  if (!(["status", "list"].includes(action) && !args.length || action === "select" && args.length === 1))
    throw Error("Usage: signing status | list | select <40HEX>");
  return signing[action](...args);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== "darwin" || process.getuid() === 0) throw Error("Use a normal macOS user account.");
    console.log(JSON.stringify(await signingCommand(process.argv.slice(2)), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
