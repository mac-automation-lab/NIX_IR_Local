// Enable all local projects explicitly on activation. During installation
// respect the previous choices. No new trust grants or thread resumption.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, desktopCLI, installedHook, version } from "./installed-hooks.mjs";

import { plan, coverage } from "./hook-status.mjs";

const action = plan(process.argv.slice(2));
const personal = join(homedir(), "plugins/nix-ir-local");
const dist = fileURLToPath(new URL("../dist/plugins/nix-ir-local/", import.meta.url));
const entry = join(personal, "auto.cjs");
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [entry, ...args], {
  encoding: "utf8", timeout: 10000, stdio: "pipe",
}));
const expected = await readFile(join(dist, "auto.cjs"));
for (const dir of [dist, personal, cacheDir]) {
  const manifest = JSON.parse(await readFile(join(dir, "plugin.json"), "utf8"));
  assert.ok(manifest.name === "nix-ir-local" && manifest.version === version, "Run pnpm plugin:install first.");
  const worker = join(dir, "auto.cjs");
  assert.ok(await realpath(worker) === worker && expected.equals(await readFile(worker)), "Worker mismatch. Reinstall first.");
}
const hooks = await readFile(join(personal, "hooks/hooks.json"));
assert.ok(hooks.equals(await readFile(join(cacheDir, "hooks/hooks.json"))), "Hook definitions do not match the installed copy.");
try {
  await installedHook(process.cwd(), desktopCLI);
} catch {
  // An update may require a new content review. Do not run even the status
  // command from this installation until the desktop CLI confirms trust.
  console.log(JSON.stringify({
    version, status: "review-required", reloadRequested: false,
    advice: "Codex에서 NIX-IR Local 훅 3개의 신뢰 상태를 확인한 뒤 pnpm -s plugin:activate를 실행하세요.",
  }));
  process.exit(action.install ? 0 : 1);
}

const settings = ["composer", "compression", "optimize", "all"];
const before = cli("status");
if (action.enable) for (const key of settings) {
  if (before[key] !== true) assert.equal(cli(key, "on")[key], true);
}
const status = cli("status");
if (action.enable) assert.ok(settings.every(key => status[key] === true));
if (action.apply) cli("split-usage");
const reload = action.apply && status.all && status.optimize && status.compression;
const { lastTurn } = cli("doctor");
const workerChangedAt = Math.floor((await stat(join(cacheDir, "auto.cjs"))).ctimeMs);
const refresh = spawnSync(process.execPath, [
  fileURLToPath(new URL("./refresh-hooks.mjs", import.meta.url)), ...(reload ? ["--apply"] : []),
], { encoding: "utf8", timeout: 50000, stdio: "pipe" });
const daemon = refresh.stdout?.trim() ? JSON.parse(refresh.stdout) : { status: "unavailable" };
console.log(JSON.stringify({
  version, trustedHooks: 3, settings: { ...Object.fromEntries(settings.map(k => [k, status[k]])), ...cli("v3","status") },
  currentFolderEnabled: status.enabled, lastTurn, daemon,
  currentThread: coverage({
    enabled: status.enabled && status.compression && status.optimize,
    thread: process.env.CODEX_THREAD_ID, lastTurn, daemon, workerChangedAt,
  }),
}, null, 2));
// A missing shared daemon is normal for a desktop-only setup.
if (refresh.status !== 0 && daemon.status !== "daemon-or-installation-unavailable") process.exitCode = 1;
