// The agent can run this before pnpm install. Never load dependencies or the
// existing plugin, and never restore paths supplied by the backup manifest.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

const run = promisify(execFile);
const groups = {
  plugin: ["plugin", "cache", "marketplace", "config"],
  flags: ["all", "compress", "composerFlag", "optimize", "noV3"],
  composer: ["composer"],
};
const names = Object.values(groups).flat();

function locations(options) {
  const home = options.home ?? homedir();
  const codex = options.codexHome ?? ((!options.home && process.env.CODEX_HOME) || join(home, ".codex"));
  const nix = options.nixHome ?? ((!options.home && process.env.NIX_IR_HOME) || join(home, ".nix-ir"));
  if (![home, codex, nix].every(isAbsolute)) throw Error("Expected absolute installation directories.");
  const bindings = join(nix, ".bindings");
  const base = join(home, ".nix-ir-install-backups");
  const paths = {
    plugin: join(home, "plugins/nix-ir-local"),
    cache: join(codex, "plugins/cache/personal/nix-ir-local"),
    marketplace: join(home, ".agents/plugins/marketplace.json"),
    config: join(codex, "config.toml"),
    composer: join(home, "Applications/NIX-IR Composer.app"),
    all: join(bindings, "all.json"), compress: join(bindings, "compress.json"),
    composerFlag: join(bindings, "composer.json"), optimize: join(bindings, "optimize.json"),
    noV3: join(bindings, "no-v3.json"),
  };
  const all = [base, ...Object.values(paths)];
  if (all.some((p, i) => all.some((q, j) => i !== j && (p === q || p.startsWith(q + sep))))) {
    throw Error("Overlapping installation paths.");
  }
  return { base, bindings, paths, scope: createHash("sha256").update(JSON.stringify(paths)).digest("hex") };
}

async function stat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Check each existing ancestor before resolving a target or creating a child.
// macOS system symlinks /var and /tmp are allowed, user links are not.
async function checkPath(path) {
  const full = resolve(path);
  let parent = dirname(full);
  while (!await stat(parent)) parent = dirname(parent);
  const expected = process.platform === "darwin" ? parent.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : parent;
  if (await realpath(parent) !== expected) throw Error("Unexpected symlink in installation path.");
}

async function privateDirectory(path, create) {
  await checkPath(path);
  if (create && !await stat(path)) await mkdir(path, { mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw Error("Expected a private, user-owned backup directory.");
  }
}

async function regular(path, info) {
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid()) throw Error("Unsafe installation file.");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const now = await fd.stat();
    if (now.ino !== info.ino || now.dev !== info.dev || now.nlink !== 1) throw Error("Installation file changed.");
    return await fd.readFile();
  } finally { await fd.close(); }
}

// Include empty directories, file names, modes (especially app executables)
// and file bytes. Never descend into links or open special files.
async function fingerprint(path, name) {
  await checkPath(path);
  const root = await stat(path);
  if (!root) return null;
  if (root.isDirectory() !== ["plugin", "cache", "composer"].includes(name)) throw Error("Unexpected item type: " + name);
  const hash = createHash("sha256");
  async function visit(current, relative, info) {
    if (info.uid !== process.getuid()) throw Error("Installation data belongs to a different user.");
    hash.update(JSON.stringify([relative, info.mode]));
    if (info.isDirectory()) {
      for (const file of (await readdir(current)).sort()) {
        const child = join(current, file);
        await visit(child, join(relative, file), await lstat(child));
      }
    } else {
      hash.update(createHash("sha256").update(await regular(current, info)).digest());
    }
  }
  await visit(path, "", root);
  return hash.digest("hex");
}

async function copy(name, from, to, digest) {
  if (name === "composer" && process.platform === "darwin") {
    await run("/usr/bin/ditto", [from, to]);
  } else {
    await cp(from, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
  if (await fingerprint(to, name) !== digest) throw Error("Backup copy did not match source: " + name);
}

async function save(dir, manifest) {
  await privateDirectory(dir, false);
  const temporary = join(dir, randomUUID() + ".part");
  await writeFile(temporary, JSON.stringify(manifest), { mode: 0o600, flag: "wx", flush: true });
  await rename(temporary, join(dir, "manifest.json"));
}

async function read(dir) {
  await privateDirectory(dir, false);
  const file = join(dir, "manifest.json");
  return JSON.parse(await regular(file, await lstat(file)));
}

export async function createBackup(options = {}) {
  const { base, paths, bindings, scope } = locations(options);
  await privateDirectory(base, true);
  const id = randomUUID();
  const dir = join(base, id);
  await mkdir(dir, { mode: 0o700 });
  const before = {};
  for (const name of names) {
    before[name] = await fingerprint(paths[name], name);
    if (before[name]) await copy(name, paths[name], join(dir, name), before[name]);
  }
  await save(dir, { v: 1, scope, bindings: !!await stat(bindings), before, current: { ...before } });
  return openBackup(id, options);
}

// Stage on the same filesystem. If a replacement fails, retain the previous
// target even when an external writer has occupied its original location.
async function restore(name, target, source, before, expected) {
  const current = await fingerprint(target, name);
  if (current === before) return;
  if (current !== expected) throw Error("Concurrent edit.");
  if (!current) await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(dirname(target), ".nix-restore-"));
  const prior = join(stage, "prior");
  const next = join(stage, "next");
  let moved = false;
  try {
    if (before) {
      if (await fingerprint(source, name) !== before) throw Error("Backup integrity failure.");
      await copy(name, source, next, before);
    }
    if (current) {
      await rename(target, prior);
      moved = true;
      if (await fingerprint(prior, name) !== expected) throw Error("Concurrent edit.");
    }
    if (await stat(target)) throw Error("Concurrent creation.");
    if (before) await rename(next, target);
    moved = false;
  } catch (error) {
    if (moved && !await stat(target)) {
      await rename(prior, target);
      moved = false;
    }
    throw error;
  } finally {
    if (!moved) await rm(stage, { recursive: true, force: true });
  }
}

export async function openBackup(id, options = {}) {
  if (typeof id !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw Error("Invalid backup id.");
  const { base, paths, scope, bindings } = locations(options);
  await privateDirectory(base, false);
  const dir = join(base, id);
  const state = await read(dir);
  const valid = s => s === null || (typeof s === "string" && /^[a-f0-9]{64}$/.test(s));
  if (state.v !== 1 || state.scope !== scope || typeof state.bindings !== "boolean" ||
      !names.every(k => valid(state.before[k]) && (valid(state.current[k]) || state.current[k] === "pending"))) {
    throw Error("Malformed backup or different installation location.");
  }
  const check = async () => {
    if (!isDeepStrictEqual(await read(dir), state)) throw Error("Backup changed during installation.");
  };
  return {
    id, dir,
    existed(name) {
      if (name === "bindings") return state.bindings;
      if (!names.includes(name)) throw Error("Unknown backup item.");
      return state.before[name] !== null;
    },
    async track(group, callback) {
      if (!Object.hasOwn(groups, group)) throw Error("Unknown installation group.");
      await check();
      for (const name of groups[group]) {
        if (await fingerprint(paths[name], name) !== state.current[name]) throw Error("Changed before install: " + name);
      }
      // A hard interruption leaves a pending marker. An unobserved change is
      // never guessed to be ours when reopening a backup for rollback.
      for (const name of groups[group]) state.current[name] = "pending";
      await save(dir, state);
      try {
        return await callback();
      } finally {
        const failed = [];
        for (const name of groups[group]) {
          try { state.current[name] = await fingerprint(paths[name], name); }
          catch { failed.push(name); }
        }
        await save(dir, state);
        if (failed.length) throw Error("Unsafe post-install paths: " + failed.join(", "));
      }
    },
    async rollback() {
      await check();
      const restored = [], conflicts = [];
      for (const name of [...names].reverse()) {
        if (state.before[name] === state.current[name]) continue;
        try {
          await restore(name, paths[name], join(dir, name), state.before[name], state.current[name]);
          state.current[name] = state.before[name];
          restored.push(name);
        } catch { conflicts.push(name); }
      }
      // The empty registry itself affects first-install detection. Never
      // remove a pre-existing one, or any new project bindings inside it.
      if (!state.bindings && restored.some(n => groups.flags.includes(n))) {
        await checkPath(bindings);
        await rmdir(bindings).catch(error => {
          if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") conflicts.push("bindings");
        });
      }
      await save(dir, state);
      return { restored, conflicts };
    },
  };
}
