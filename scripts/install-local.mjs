// Only Node built-ins until the frozen dependency install has completed.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createBackup, openBackup } from "./install-backup.mjs";
import { pluginMatches } from "./install-plugin.mjs";
import { cacheDir, codexHome, desktopCLI, installedHook } from "./installed-hooks.mjs";
import { verifyStats } from "./install-stats.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = join(homedir(), "Applications", "NIX-IR Composer.app");
const built = join(root, "dist", "NIX-IR Composer.app");
const binary = join(app, "Contents/MacOS/NixComposer");
const worker = join(cacheDir, "auto.cjs");
const notify = data => console.log(JSON.stringify(data));
const hookMessage = "Codex /hooks에서 NIX-IR Local의 UserPromptSubmit, PostToolUse, SessionStart 세 항목의 실행 경로와 동작을 검토하고 신뢰 여부를 결정하세요.";
const accessMessage = "시스템 설정 → 개인정보 보호 및 보안 → 손쉬운 사용(Device Control and Data Access)에서 ~/Applications/NIX-IR Composer.app만 확인하고 허용하세요.";

// No process output, environment values or config contents in the agent log.
function run(program, args, timeout = 60000) {
  const result = spawnSync(program, args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, timeout,
  });
  if (result.error || result.status !== 0) {
    const key = result.stderr?.match(/\bERR_PNPM_[A-Z_]+\b|\bTS\d{4}\b|\bE(?:ACCES|NOENT|PERM|NOSPC|TIMEDOUT)\b/)?.[0];
    const reason = result.error?.code || key || result.signal || "exit " + result.status;
    const command = program === process.execPath ? "node " + args[0].split("/").at(-1) :
      program.split("/").at(-1) + " " + (args[0] === "-s" ? args[1] : args[0]);
    throw Error(command + " (" + reason + ")");
  }
  return result.stdout.trim();
}

function preflight() {
  if (process.platform !== "darwin" || Number(run("sw_vers", ["-productVersion"]).split(".")[0]) < 13)
    throw Error("macOS 13 이상이 필요합니다.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20 || major === 20 && minor < 11) throw Error("Node.js 20.11 이상이 필요합니다.");
  if (process.getuid() === 0) throw Error("일반 사용자 계정으로 실행하세요.");
  if (!isAbsolute(codexHome) || process.env.NIX_IR_HOME && resolve(process.env.NIX_IR_HOME) !== join(homedir(), ".nix-ir"))
    throw Error("CODEX_HOME은 절대 경로, Composer 저장 위치는 기본값이어야 합니다.");
  const pnpm = run("pnpm", ["--version"]);
  if (!/^10\./.test(pnpm)) throw Error("pnpm 10이 필요합니다.");
  run("git", ["--version"]);
  run("xcrun", ["--find", "swiftc"]);
  run("codex", ["plugin", "add", "--help"]);
  run(desktopCLI, ["app-server", "--help"]);
  notify({ step: "preflight", macOS: run("sw_vers", ["-productVersion"]), node: process.versions.node, pnpm,
    pluginExists: existsSync(join(homedir(), "plugins/nix-ir-local")), composerExists: existsSync(app) });
}

function prepare() {
  for (const args of [["install", "--frozen-lockfile"], ["-s", "typecheck"], ["-s", "test"],
    ["-s", "build"], ["-s", "composer:build"], ["-s", "setup:test"]]) {
    notify({ step: "pnpm " + args.join(" ") });
    run("pnpm", args, 600000);
  }
}

async function pluginReady() {
  if (!await pluginMatches(cacheDir)) return false;
  const { installed } = JSON.parse(run("codex", ["plugin", "list", "-m", "personal", "--json"]));
  const entry = installed.find(p => p.pluginId === "nix-ir-local@personal");
  if (entry?.enabled === false) throw Error("기존에 비활성화한 플러그인을 유지했습니다. Codex에서 활성화 여부를 확인하세요.");
  return !!entry?.installed && entry.enabled === true;
}

function appReady() {
  if (!existsSync(app)) return false;
  if (run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", join(app, "Contents/Info.plist")])
      !== "lab.mac-automation.nix-ir-composer") throw Error("설치 경로에 다른 앱이 있습니다.");
  run("/usr/bin/codesign", ["--verify", "--strict", app]);
  return spawnSync("/usr/bin/diff", ["-qr", built, app], { stdio: "ignore" }).status === 0;
}

function running() {
  const rows = run("/bin/ps", ["-A", "-o", "pid=,comm="]).split("\n");
  return rows.map(row => /^\s*(\d+)\s+(.+)$/.exec(row)).find(row => row?.[2] === binary)?.[1];
}

async function stop() {
  const pid = running();
  if (!pid) return;
  if (run("/bin/ps", ["-p", pid, "-o", "comm="]) !== binary) throw Error("Composer 프로세스가 변경됐습니다.");
  process.kill(Number(pid), "SIGTERM");
  for (let i = 0; i < 20; i++) {
    await delay(150);
    if (!running()) return;
  }
  throw Error("Composer가 종료되지 않았습니다.");
}

async function status() {
  for (let i = 0; i < 10; i++) {
    if (running()) {
      const text = run(binary, ["--status"]).split("\n")[0];
      if (text.includes("권한 필요") || text.includes("메뉴 막대의 ")) return "access";
      if (text.includes("작동 중")) return "active";
      if (text.includes("ChatGPT 대기 중")) return "waiting-for-app";
      if (text.includes("일시 정지")) return "paused";
      if (text.includes("설정 꺼짐")) return "disabled";
    }
    await delay(500);
  }
  throw Error("Composer 연결 또는 로컬 처리기 상태를 확인할 수 없습니다.");
}

async function trusted() {
  try { await installedHook(process.cwd(), desktopCLI); return true; }
  catch (error) { if (error.code === "REVIEW_REQUIRED") return false; throw error; }
}

function enableFresh() {
  // Keep the independent question route off even during first installation.
  for (const mode of ["composer", "optimize", "compression", "all"]) {
    if (JSON.parse(run(process.execPath, [worker, mode, "on"]))[mode] !== true) throw Error("초기 설정 실패");
  }
}

async function save(backup, state) {
  const next = join(backup.dir, "state-" + process.pid + ".tmp");
  await writeFile(next, JSON.stringify(state), { flag: "wx", mode: 0o600, flush: true });
  await rename(next, join(backup.dir, "state.json"));
}

const actions = {
  prepare, pluginReady, appReady, trusted, enableFresh, status, running, stop,
  start: () => run("/usr/bin/open", [app]),
  installPlugin: () => run(process.execPath, ["scripts/install-plugin.mjs"], 120000),
  installApp: () => run("pnpm", ["-s", "composer:install", "--built"], 180000),
  verifyPlugin: () => run("pnpm", ["-s", "plugin:verify"], 180000),
  verifyApp: () => run("pnpm", ["-s", "composer:verify", "--installed"], 180000),
  splitUsage: () => run(process.execPath, [worker, "split-usage"]),
  stats: () => verifyStats({ worker, cwd: process.cwd(), threadId: process.env.CODEX_THREAD_ID }),
};

async function revert(backup, state, ops) {
  if (state.appStarted) await ops.stop();
  const result = await backup.rollback();
  if (state.wasRunning && state.appChanged && !result.conflicts.includes("composer") && !ops.running()) ops.start();
  state.phase = result.conflicts.length ? "conflict" : "restored";
  await save(backup, state);
  return result;
}

// A pending permission is a checkpoint, never success. Resume does not grant
// trust, edit the OS permission database or rebuild a reviewed application.
export async function install(backup, state, ops = actions) {
  let step = "prepare";
  async function waitFor(phase, message) {
    state.phase = phase;
    await save(backup, state);
    const resume = process.env.NIX_IR_BREW === "1" ? "nix-ir-local resume " : "node scripts/install-local.mjs --resume ";
    return { status: "waiting", phase, message, resume: resume + backup.id };
  }
  try {
    if (state.phase === "new") {
      await ops.prepare();
      step = "plugin";
      if (!await ops.pluginReady()) await backup.track("plugin", ops.installPlugin);
    }
    step = "verify-plugin-source";
    if (!await ops.pluginReady()) throw Error("설치 패키지와 Codex 캐시가 일치하지 않습니다.");
    step = "hook-review";
    if (!await ops.trusted()) return await waitFor("hooks", hookMessage);
    if (state.phase !== "access") {
      step = "composer";
      if (!ops.appReady()) {
        state.wasRunning = !!ops.running();
        state.appChanged = true;
        await save(backup, state);
        if (state.wasRunning) await ops.stop();
        await backup.track("composer", ops.installApp);
      }
      step = "initial-settings";
      if (state.fresh && !state.initialized) {
        await backup.track("flags", ops.enableFresh);
        state.initialized = true;
      }
    }
    step = "verify-composer-source";
    if (!ops.appReady()) throw Error("서명된 Composer 빌드가 변경됐습니다.");
    if (!ops.running()) {
      ops.start();
      state.appStarted = true;
      await save(backup, state);
    }
    step = "accessibility";
    const composer = await ops.status();
    if (composer === "access") return await waitFor("access", accessMessage);
    step = "plugin:verify";
    await ops.verifyPlugin();
    step = "composer:verify";
    await ops.verifyApp();
    step = "stats";
    const stats = await ops.stats();
    step = "split-usage";
    await ops.splitUsage?.();
    state.phase = "verified";
    await save(backup, state);
    return { status: "verified", hooks: 3, composer, settings: state.fresh ? "initial" : "preserved",
      stats, next: "실제 대화 확인은 사용자가 같은 작성란에 NIX-IR 통계만 입력합니다." };
  } catch (error) {
    const rollback = await revert(backup, state, ops);
    return { status: "failed", step, cause: safeReason(error), rollback };
  }
}

function safeReason(error) {
  // Never include raw command stderr, environment variables or config values.
  const message = String(error.message).split("\n")[0];
  if (message.length < 160 && !/[\\\/@=]|[A-Za-z0-9_-]{34}/.test(message)) return message;
  return error.code || "경로·권한 또는 설치 대상 검사 실패";
}

async function main(args) {
  const [mode, id] = args;
  if (args.length > 2 || !(args.length === 0 || args.length === 1 && ["--check", "--verify"].includes(mode)
      || args.length === 2 && ["--resume", "--rollback"].includes(mode))) throw Error("설치 명령 인수를 확인하세요.");
  if (mode !== "--rollback") preflight();
  if (mode === "--check") return { status: "ready" };
  if (mode === "--verify") {
    if (!await pluginReady() || !appReady()) throw Error("로컬 빌드와 설치본을 확인하세요.");
    if (!await trusted()) return { status: "waiting", message: hookMessage };
    await actions.verifyPlugin();
    await actions.verifyApp();
    const composer = await status();
    if (composer === "access") return { status: "waiting", message: accessMessage };
    return { status: "verified", composer, hooks: 3, stats: await actions.stats() };
  }
  const backup = id ? await openBackup(id) : await createBackup();
  notify({ step: "backup", id: backup.id, directory: "~/.nix-ir-install-backups/" + backup.id });
  const state = id ? JSON.parse(await readFile(join(backup.dir, "state.json"), "utf8")) : {
    phase: "new", fresh: !["bindings", "plugin", "composer", "cache"].some(name => backup.existed(name)),
  };
  if (mode === "--rollback") {
    if (state.phase === "restored") return { status: "restored" };
    const result = await revert(backup, state, actions);
    return { status: state.phase, ...result };
  }
  if (id && !["hooks", "access"].includes(state.phase)) throw Error("대기 상태의 설치만 재개할 수 있습니다.");
  await save(backup, state);
  return install(backup, state);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv.slice(2));
    notify(result);
    process.exitCode = result.status === "waiting" ? 2 : ["failed", "conflict"].includes(result.status) ? 1 : 0;
  } catch (error) {
    notify({ status: "failed", cause: safeReason(error) });
    process.exitCode = 1;
  }
}
