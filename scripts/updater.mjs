// Composer launches this bundled module with a fixed verb. Only an explicit
// install action starts a detached process, which survives the app replacement.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withSetupLock } from "./install-approvals.mjs";

const here = fileURLToPath(import.meta.url);
const home = homedir();
const base = join(home, ".local/share/nix-ir");
const store = join(base, "updater");
const plist = join(home, "Applications/NIX-IR Composer.app/Contents/Info.plist");
const repo = "mac-automation-lab/NIX_IR_Local";
const origin = "https://github.com/" + repo + ".git";
const tap = "mac-automation-lab/nix-ir-local";
const recipe = "Casks/nix-ir.rb";
const versionPattern = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;
const digest = data => createHash("sha256").update(data).digest("hex");
const fail = code => { throw Object.assign(Error(code), { reason: code }); };
const busy = ["checking", "updating", "hooks", "access", "verifying"];
const day = 86400000;

export function compare(a, b) {
  if (!versionPattern.test(a) || !versionPattern.test(b)) fail("release");
  const left = a.split("."), right = b.split(".");
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return Math.sign(+left[i] - +right[i]);
  return 0;
}

// Inspect the published Cask as data. Never run Ruby during a check, never
// take a downloader command, executable path or an arbitrary URL from it.
export function parseRelease(text) {
  if (typeof text !== "string" || text.length > 16384 || !text.startsWith('cask "nix-ir" do\n')) fail("release");
  function field(name) {
    const rows = text.split("\n").filter(s => s.trimStart().startsWith(name + " "));
    const result = rows.length === 1 && rows[0].match(/^  \w+ "([^"]+)"$/);
    return result ? result[1] : fail("release");
  }
  const version = field("version"), sha = field("sha256"), url = field("url");
  const commit = url.split("/").at(-1);
  if (!versionPattern.test(version) || !/^[a-f0-9]{64}$/.test(sha) || !/^[a-f0-9]{40}$/.test(commit) ||
      url !== "https://codeload.github.com/" + repo + "/tar.gz/" + commit) fail("release");
  return { version, sha, url, commit, fingerprint: digest(text) };
}

function environment() {
  const dirs = [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin",
    "/usr/bin", "/bin", "/usr/sbin", "/sbin",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    "/Applications/Codex.app/Contents/Resources"];
  return {
    HOME: home, PATH: dirs.join(":"), TMPDIR: tmpdir(), LANG: "en_US.UTF-8",
    USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    GIT_TERMINAL_PROMPT: "0", HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ANALYTICS: "1",
    HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_AUTOREMOVE: "1",
    HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: "1",
  };
}
function run(program, args, reason, timeout = 30000) {
  try {
    return execFileSync(program, args, { encoding:"utf8", cwd:home, env:environment(),
      stdio:["ignore","pipe","pipe"], timeout, maxBuffer: 2 * 1024 * 1024 });
  } catch { fail(reason); }
}
const curl = ["-q", "--proto", "=https", "-fsS", "--connect-timeout", "10"];
function latest() {
  return parseRelease(run("/usr/bin/curl", [...curl, "--max-time", "20", "--max-filesize", "16384",
    "https://raw.githubusercontent.com/" + repo + "/main/" + recipe], "network"));
}
function installed() {
  const read = key => run("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, plist], "requirements").trim();
  if (read("CFBundleIdentifier") !== "lab.mac-automation.nix-ir-composer") fail("requirements");
  const version = read("CFBundleShortVersionString");
  if (!versionPattern.test(version)) fail("requirements");
  return version;
}

function hasApproval(version) {
  const path = join(base, "homebrew", version, ".approval-id");
  if (!existsSync(path)) return false;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.size !== 36) fail("conflict");
  return /^[0-9a-f-]{36}$/.test(readFileSync(path, "utf8"));
}

function brewInstall(prefix, release) {
  const brew = join(prefix, "bin/brew");
  const dir = run(brew, ["--repository", tap], "homebrew").trim();
  if (!dir.startsWith(prefix + "/") || !existsSync(dir)) fail("homebrew");
  const git = (...args) => run("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-C", dir, ...args], "homebrew", 90000).trim();
  const clean = () => !git("status", "--porcelain") && git("branch", "--show-current") === "main" &&
    git("remote", "get-url", "origin") === origin;
  if (!clean()) fail("homebrew");
  // Only refresh this tap, and only fast-forward a clean, official checkout.
  git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/main:refs/remotes/origin/main");
  const target = git("rev-parse", "--verify", "refs/remotes/origin/main");
  if (!/^[a-f0-9]{40}$/.test(target) ||
      digest(git("show", target + ":" + recipe) + "\n") !== release.fingerprint) fail("changed");
  git("merge", "--ff-only", "--quiet", target);
  const path = join(dir, recipe);
  if (!clean() || !lstatSync(path).isFile() || realpathSync(path) !== path ||
      digest(readFileSync(path)) !== release.fingerprint) fail("changed");
  // Homebrew upgrades a named, outdated cask on install. A global update or
  // upgrade can also schedule unrelated formula migrations.
  return [brew, ["install", "--cask", tap + "/nix-ir"]];
}

function directInstall(dir, release) {
  const archive = join(dir, "source.tar.gz");
  run("/usr/bin/curl", [...curl, "--max-time", "100", "--max-filesize", "33554432",
    "--output", archive, release.url], "network", 105000);
  if (digest(readFileSync(archive)) !== release.sha) fail("release");
  const root = join(dir, "NIX_IR_Local-" + release.commit);
  run("/usr/bin/tar", ["-xzf", archive, "-C", dir, "--no-same-owner"], "release");
  const file = join(root, "scripts/nix-ir-setup");
  if (realpathSync(file) !== file || !lstatSync(file).isFile() ||
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")).installerVersion !== release.version) fail("release");
  return ["/bin/bash", [file, "setup"]];
}

export function progress(row) {
  if (row?.status === "waiting" && row.timedOut) return {state:"failed", code:"timeout"};
  if (row?.status === "waiting" && ["hooks","access"].includes(row.phase)) return {state:row.phase};
  if (row?.status === "failed" || row?.status === "conflict") return { state:"failed",
    code:row.status === "conflict" || row.rollback?.conflicts?.length ? "conflict" :
      row.step === "prepare" ? "requirements" : "install" };
  if (row?.step === "plugin:verify") return {state:"verifying"};
  if (row?.step === "composer") return {state:"updating", stage:"install"};
  if (row?.step === "preflight" || row?.step === "backup") return {state:"updating", stage:"prepare"};
  if (typeof row?.step === "string" && row.step.startsWith("pnpm ")) return {state:"updating", stage:"build"};
}

export function verified(row) {
  return row?.status === "verified" && row.hooks === 3 &&
    ["active","paused","disabled","waiting-for-app"].includes(row.composer) &&
    row.stats?.modelCalls === 0 && row.stats.directHook === true && row.stats.decision === "block";
}

async function execute(program, args, report) {
  const child = spawn(program, args, {cwd:home, env:environment(), stdio:["ignore","pipe","pipe"]});
  let proof = false, issue;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    let pending = "";
    stream.on("data", text => {
      const lines = (pending + text).split("\n");
      pending = lines.pop().slice(-8192);
      for (const line of lines) {
        if (!line.startsWith("{") || line.length > 8192) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (verified(row)) proof = true;
        const update = progress(row);
        if (update?.state === "failed") issue = update.code;
        else if (update && !issue) {
          try { report(update); } catch { issue = "install"; }
        }
      }
    });
  }
  const code = await new Promise((ok, reject) => {
    child.once("error", reject);
    child.once("close", ok);
  });
  if (issue || code !== 0) fail(issue || "install");
  if (!proof) fail("verification");
}

async function apply(release, report) {
  const roots = ["/opt/homebrew", "/usr/local"].filter(p => existsSync(join(p, "Caskroom/nix-ir")));
  if (roots.length > 1) fail("homebrew");
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "nix-update-"));
  try {
    const [program, args] = roots.length ? brewInstall(roots[0], release) : directInstall(tmp, release);
    await execute(program, args, report);
    if (roots.length) {
      const listed = run(program, ["list", "--versions", "--cask", "nix-ir"], "verification").trim();
      if (listed !== "nix-ir " + release.version) fail("verification");
    }
  } finally { rmSync(tmp, {recursive:true,force:true}); }
}

function snapshot() {
  const path = join(store, "status.json");
  if (!existsSync(path)) return {};
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid() || file.size > 4096 || file.mode & 0o077) fail("conflict");
  const value = JSON.parse(readFileSync(path, "utf8"));
  return value && typeof value === "object" ? value : {};
}
function publish(value) {
  const file = join(store, randomUUID() + ".tmp");
  writeFileSync(file, JSON.stringify(value), {flag:"wx",mode:0o600});
  renameSync(file, join(store, "status.json"));
  // Don't let the launcher's completion race the first progress snapshot.
  if (process.connected) process.disconnect();
}

export async function update(mode, wanted, { previous, getRelease=latest, getVersion=installed,
  perform=apply, pending=hasApproval, save=publish, now=Date.now } = {}) {
  let local, release;
  const report = status => save({...status, installed:local, version:release?.version,
    fingerprint:release?.fingerprint, at:now(), pid:process.pid});
  if (mode === "daily" && !busy.includes(previous.state) && now() >= previous.at && now()-previous.at < day) return;
  try {
    local = getVersion();
    if (mode === "apply") {
      if (!["available","failed"].includes(previous.state) || previous.version !== wanted ||
          compare(wanted, local) < 0 || (local === wanted && !pending(wanted))) fail("changed");
      release = {version:wanted, fingerprint:previous.fingerprint};
      report({state:"updating",stage:"download"});
      release = getRelease();
      if (release.version !== wanted || release.fingerprint !== previous.fingerprint) fail("changed");
      await perform(release, report);
      local = getVersion();
      if (local !== release.version) fail("verification");
      report({state:"verified"});
    } else {
      report({state:"checking"});
      release = getRelease();
      const order = compare(release.version, local);
      if (order >= 0 && pending(release.version)) report({state:"failed", code:"timeout"});
      else report({state:order > 0 ? "available" : "current"});
    }
  } catch (error) {
    report({state:"failed",code:error.reason || "install"});
    return false;
  }
  return true;
}

async function main([mode, version, ...rest]) {
  if (process.getuid() === 0 || rest.length || !["check","daily","install","apply"].includes(mode) ||
      (["install","apply"].includes(mode) ? !versionPattern.test(version) : version !== undefined)) fail("requirements");
  mkdirSync(store, {recursive:true,mode:0o700});
  const stat = lstatSync(store);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || realpathSync(store) !== store) fail("conflict");
  if (mode === "install") {
    const child = spawn(process.execPath, [here,"apply",version], {
      detached:true, stdio:["ignore","ignore","ignore","ipc"], cwd:home, env:environment(),
    });
    await new Promise((done, error) => {
      child.once("error", error);
      child.once("disconnect", done);
    });
    child.unref();
    return;
  }
  return withSetupLock(join(store,"update.lock"), async () => {
    if (await update(mode, version, {previous:snapshot()}) === false) process.exitCode = 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  main(process.argv.slice(2)).catch(() => { process.exitCode = 1; });
}
