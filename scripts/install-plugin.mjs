import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { codexHome } from "./installed-hooks.mjs";

const name = "nix-ir-local";
const source = fileURLToPath(new URL("../dist/plugins/nix-ir-local/", import.meta.url));
const personal = join(homedir(), "plugins", name);
const catalogDir = join(homedir(), ".agents", "plugins");
const catalog = join(catalogDir, "marketplace.json");
const path = "./plugins/" + name;

async function readJSON(filename) {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

async function writeJSON(filename, value) {
  const temp = filename + "." + randomUUID();
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await rename(temp, filename);
}

async function installSource() {
  const marketplace = await readJSON(catalog) ?? {
    name: "personal", interface: { displayName: "Personal" }, plugins: [],
  };
  if (marketplace.name !== "personal" || !Array.isArray(marketplace.plugins) ||
      marketplace.plugins.filter(p => p.name === name).length > 1) throw Error("Unexpected personal marketplace.");
  const existing = marketplace.plugins.find(p => p.name === name);
  if (existing && (existing.source?.path !== path || existing.source.source !== "local")) {
    throw Error("Existing marketplace entry points to a different plugin.");
  }
  const plugin = await readJSON(join(source, "plugin.json"));
  const folder = await lstat(personal).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (folder) {
    const prior = await readJSON(join(personal, "plugin.json"));
    const extension = prior?.extensions?.["com.openai"];
    if (!folder.isDirectory() || prior?.name !== name || extension?.hooks !== plugin.extensions["com.openai"].hooks ||
        extension?.interface?.displayName !== plugin.extensions["com.openai"].interface.displayName ||
        (prior.repository && !existing)) {
      throw Error("Another plugin already occupies the installation directory.");
    }
  }
  const files = await payload();
  await mkdir(dirname(personal), { recursive: true });
  const stage = await mkdtemp(join(dirname(personal), ".nix-ir-stage-"));
  const next = join(stage, "next"), old = join(stage, "old");
  let moved = false;
  try {
    for (const [key, content] of files) {
      const dst = join(next, key);
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, content, { flag: "wx", mode: 0o600 });
    }
    if (folder) { await rename(personal, old); moved = true; }
    try { await rename(next, personal); }
    catch (error) {
      if (moved) { await rename(old, personal); moved = false; }
      throw error;
    }
    moved = false;
  } finally {
    if (!moved) await rm(stage, { recursive: true, force: true });
  }
  if (!existing) {
    marketplace.plugins.push({
      name, source: { source: "local", path },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: "Productivity",
    });
    await writeJSON(catalog, marketplace);
  }
  return marketplace.name;
}

// Render the exact machine-specific files once for both install and comparison.
async function payload() {
  const files = new Map();
  async function collect(dir) {
    for (const file of await readdir(join(source, dir), { withFileTypes: true })) {
      const key = join(dir, file.name);
      if (file.isDirectory()) await collect(key);
      else if (file.isFile()) files.set(key, await readFile(join(source, key)));
      else throw Error("Invalid plugin payload.");
    }
  }
  await collect("");
  const put = (key, data) => files.set(key, Buffer.from(JSON.stringify(data, null, 2) + "\n"));
  const hookFile = join(source, "hooks", "hooks.json");
  const hooks = await readJSON(hookFile);
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  // Use the Node and Codex directories chosen at install time in desktop shells.
  const cli = execFileSync("/bin/sh", ["-c", "command -v codex"], { encoding: "utf8" }).trim();
  const bin = quote([...new Set([dirname(process.execPath), dirname(cli)])].join(":"));
  for (const [event, mode] of [["UserPromptSubmit","hook"],["PostToolUse","result"],["SessionStart","session"]]) {
    hooks.hooks[event][0].hooks[0].command =
      'PATH=' + bin + ':"$PATH" ' + quote(process.execPath) + ' "$PLUGIN_ROOT/auto.cjs" ' + mode;
  }
  put("hooks/hooks.json", hooks);
  // Desktop app processes may start without the interactive shell's Node version manager.
  for (const file of ["mcp.json", ".mcp.json"]) {
    const config = await readJSON(join(source, file));
    // Portable plugins require a command name and ./-relative paths. Older
    // clients use the compatibility file and accept absolute executable paths.
    const portable = file === "mcp.json";
    Object.assign(config.mcpServers[name], {
      command: portable ? "node" : process.execPath,
      ...(portable && { env: { PATH: dirname(process.execPath) + ":/usr/bin:/bin" } }),
      cwd: "./",
      args: ["./server.cjs"],
    });
    put(file, config);
  }
  return files;
}

// The prior private build used a publisher name and repository URL. Those
// display fields alone should not invalidate the three reviewed executables.
function sameManifest(bytes, expected) {
  function comparable(raw) {
    const manifest = JSON.parse(raw);
    delete manifest.author;
    delete manifest.repository;
    const ui = manifest.extensions?.["com.openai"]?.interface ?? manifest.interface;
    if (ui) delete ui.developerName;
    return manifest;
  }
  return isDeepStrictEqual(comparable(bytes), comparable(expected));
}

export async function pluginMatches(cache) {
  const market = await readJSON(catalog);
  const entries = market?.plugins?.filter(item => item.name === name);
  if (market?.name !== "personal" || entries?.length !== 1 ||
      entries[0].source?.source !== "local" || entries[0].source?.path !== path) return false;
  const files = await payload();
  for (const root of [personal, cache]) {
    for (const [key, bytes] of files) {
      const dst = join(root, key);
      try {
        if (!(await lstat(dst)).isFile()) return false;
        const current = await readFile(dst);
        if (current.equals(bytes)) continue;
        if (!["plugin.json", ".codex-plugin/plugin.json"].includes(key) || !sameManifest(current, bytes)) return false;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    }
  }
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: lockfile } = await import("proper-lockfile");
  execFileSync("codex", ["plugin", "add", "--help"], { stdio: "ignore" });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(catalogDir, { recursive: true });
  const release = await lockfile.lock(catalogDir, { retries: 3 });
  try {
    const marketplace = await installSource();
    execFileSync("codex", ["plugin", "add", name + "@" + marketplace], { stdio: "inherit" });
  } finally {
    await release();
  }
}
