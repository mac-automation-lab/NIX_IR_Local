// Homebrew owns the read-only distribution. Keep builds and permission
// checkpoints in a private versioned directory, never in the keg or a project.
import { spawnSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signingCommand } from "./composer-signing.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { composerVersion } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

// The Formula marker and the Cask archive metadata are distribution-only.
export const payload = ["benchmarks", "macos", "plugins", "scripts", "src", "NOTICE", "package.json",
  "pnpm-lock.yaml", "tsconfig.json", "tsconfig.build.json"];

export function installerArgs([command, ...args]) {
  if (args.length === 0 && command === "setup") return [];
  if (args.length === 0 && ["check", "verify"].includes(command)) return ["--" + command];
  if (args.length === 1 && ["resume", "rollback"].includes(command)
      && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(args[0])) return ["--" + command, ...args];
  throw Error("Usage: nix-ir-local check | setup | verify | resume ID | rollback ID");
}

async function privateDir(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) || await realpath(path) !== path) {
    throw Error("Expected a private user-owned Homebrew workspace.");
  }
}

async function checkSource(source, target, selected) {
  const entries = await readdir(source, { withFileTypes: true });
  if (selected && selected.some(name => !entries.some(entry => entry.name === name))) {
    throw Error("Incomplete Homebrew release.");
  }
  for (const entry of entries) {
    if (selected && !selected.includes(entry.name)) continue;
    const from = join(source, entry.name), to = join(target, entry.name);
    const info = await lstat(to);
    if (entry.isDirectory() && info.isDirectory()) await checkSource(from, to);
    else if (!entry.isFile() || !info.isFile() || !(await readFile(from)).equals(await readFile(to))) {
      throw Error("Homebrew workspace differs from the release. Kept the existing files.");
    }
  }
}

export async function workspace(source, base, version, create, selected) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Invalid release version.");
  const dest = join(base, version);
  if (create) await mkdir(base, { mode: 0o700, recursive: true });
  await privateDir(base);
  try {
    await privateDir(dest);
  } catch (e) {
    if (e.code !== "ENOENT" || !create) throw e;
    const stage = await mkdtemp(join(base, ".stage-"));
    try {
      for (const file of selected ?? await readdir(source)) {
        await cp(join(source, file), join(stage, file), { recursive: true, force: false, errorOnExist: true });
      }
      await rename(stage, dest);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    await privateDir(dest);
  }
  await checkSource(source, dest, selected);
  return dest;
}

async function main() {
  if (process.getuid() === 0) throw Error("Run as a normal macOS user.");
  // Only the formula stages a clean payload. Never recursively copy a checkout.
  if ((await readFile(join(root, ".brew-release"), "utf8")).trim() !== composerVersion) {
    throw Error("Run nix-ir-local from Homebrew.");
  }
  if (process.argv[2] === "signing") {
    console.log(JSON.stringify(await signingCommand(process.argv.slice(3)), null, 2));
    return 0;
  }
  const args = installerArgs(process.argv.slice(2));
  const base = join(homedir(), ".local/share/nix-ir/homebrew");
  // A rollback needs only the installer and the user-owned backup. It
  // must still work after a brew upgrade or removal of a previous build.
  const cwd = ["--check", "--rollback"].includes(args[0]) ? root :
    await workspace(root, base, composerVersion, !args.length, payload);
  const result = spawnSync(process.execPath, [join(cwd, "scripts/install-local.mjs"), ...args], {
    cwd, stdio: "inherit", env: { ...process.env, NIX_IR_BREW: "1" },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (e) {
    console.error(e.code === "ENOENT" ? "Missing Homebrew build. Run nix-ir-local setup first." : e.message);
    process.exitCode = 1;
  }
}
