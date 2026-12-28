import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { composerBundle as bundle, composerSigning } from "./composer-signing.mjs";
import { nodeResolution } from "./node-resolution.mjs";
import { build as bundleWorker } from "esbuild";

const mode = process.argv[2];
if (process.platform !== "darwin") throw Error("NIX-IR Composer requires macOS.");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const name = "NIX-IR Composer.app";
const signing = composerSigning();
const installed = join(homedir(), "Applications", name);
const app = join(root, "dist", name);
const auto = join(root, "dist", "plugins", "nix-ir-local", "auto.cjs");
const binary = "Contents/MacOS/NixComposer";
const minimumMacOS = "13.0";
const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { cwd: root, env, stdio: "inherit", timeout: cmd === "/usr/bin/swiftc" ? 180000 : 60000 });
// Composer is independently versioned. A menu update must not invalidate
// the Codex plugin cache or the trust decisions for its three hooks.
const { composerVersion: version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const escapeXML = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function buildIcon(out, swiftOptions) {
  const temp = await mkdtemp(join(tmpdir(), "nix-icon-"));
  try {
    const generator = join(temp, "render");
    const icons = join(temp, "Composer.iconset");
    run("/usr/bin/swiftc", [...swiftOptions, "macos/Skull.swift", "scripts/composer-icon.swift", "-o", generator]);
    run(generator, [icons]);
    run("/usr/bin/iconutil", ["-c", "icns", "-o", join(out, "Resources/Composer.icns"), icons]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function build() {
  const identity = await signing.identity();
  // Keep the executable's deployment target in sync with the bundle even
  // when the build host has a newer SDK or runs Node under Rosetta.
  const { target, compilerVersion } = JSON.parse(execFileSync("/usr/bin/swiftc", ["-print-target-info"], { encoding: "utf8" }));
  const swiftTarget = target.triple.split("-")[0] + "-apple-macosx" + minimumMacOS;
  const swiftOptions = ["-parse-as-library", "-target", swiftTarget];
  // A Swift 6 toolchain still defaults to the Swift 5 language mode.
  // Keep older Command Line Tools usable without retrying failed builds.
  const major = Number(/Swift version (\d+)/.exec(compilerVersion)?.[1]);
  if (!major) throw Error("Could not identify the Swift compiler version.");
  if (major >= 6) swiftOptions.push("-swift-version", "6", "-strict-concurrency=complete");
  console.log("Composer build:", compilerVersion, swiftOptions.join(" "));
  run(process.execPath, ["scripts/build-plugin.mjs"]);
  const out = join(app, "Contents");
  await rm(app, { recursive: true, force: true });
  await mkdir(join(out, "MacOS"), { recursive: true });
  await mkdir(join(out, "Resources"), { recursive: true });
  await buildIcon(out, swiftOptions);
  await bundleWorker({
    entryPoints: [join(root, "scripts/updater.mjs")],
    outfile: join(out, "Resources/updater.mjs"),
    platform: "node", target: "node20", format: "esm", bundle: true,
  });
  // Separate from auto.cjs, which is also the reviewed plugin executable.
  await bundleWorker({
    entryPoints: [join(root, "src/compress/guardedWorker.ts")],
    outfile: join(out, "Resources/composer.cjs"),
    platform: "node", target: "node20", format: "cjs", bundle: true, plugins: [nodeResolution],
  });
  await bundleWorker({
    entryPoints: [join(root, "src/menu/entry.ts")],
    outfile: join(out, "Resources/dashboard.cjs"),
    platform: "node", target: "node20", format: "cjs", bundle: true, plugins: [nodeResolution],
  });
  await bundleWorker({
    entryPoints: [join(root, "src/menu/usageWatch.ts")],
    outfile: join(out, "Resources/usage-watch.cjs"),
    platform: "node", target: "node20", format: "cjs", bundle: true, plugins: [nodeResolution],
  });
  await copyFile(auto, join(out, "Resources", "auto.cjs"));
  await copyFile(join(dirname(auto), "NOTICE"), join(out, "Resources", "NOTICE"));
  const metadata = {
    CFBundleIdentifier: bundle, CFBundleName: "NIX-IR Composer", CFBundlePackageType: "APPL",
    CFBundleExecutable: "NixComposer", CFBundleShortVersionString: version, CFBundleVersion: version,
    CFBundleIconFile: "Composer.icns",
    LSMinimumSystemVersion: minimumMacOS, NixNode: resolve(process.execPath),
    NSAccessibilityUsageDescription: "Codex 작성란에서 Enter를 누를 때 문장을 로컬에서 줄입니다.",
  };
  await writeFile(join(out, "Info.plist"), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    Object.entries(metadata).map(([k, v]) => "<key>" + k + "</key><string>" + escapeXML(v) + "</string>").join("") +
    "<key>LSUIElement</key><true/></dict></plist>\n");
  run("/usr/bin/swiftc", ["-O", ...swiftOptions, "macos/Composer.swift", "macos/Feedback.swift",
    "macos/ComposerGuard.swift", "macos/PauseShortcut.swift", "macos/DraftGuard.swift",
    "macos/Dashboard.swift", "macos/InsightsWindow.swift", "macos/InsightsView.swift", "macos/ToolSavings.swift",
    "macos/Skull.swift", "macos/Runner.swift", "macos/Updates.swift", "macos/Preview.swift", "-o", join(app, binary)]);
  run("/usr/bin/codesign", ["--force", "--sign", identity, app]);
  await signing.verify(app);
}

// Exercise the same signed app / bundled processor boundary as the menu.
// Use private test profiles, not a user's project history or a live hook.
async function verifyDashboard(path, temp, env) {
  const read = () => JSON.parse(execFileSync(join(path, binary), ["--dashboard"], {
    env, encoding: "utf8", timeout: 10000,
  }));
  const empty = read();
  assert.equal(empty.projects, 0);
  assert.equal("lastModel" in empty, false);
  const dir = join(temp, ".v2");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const profile = async (name, stats, lastModel, matched, permits = []) => writeFile(join(dir, name.repeat(64) + ".json"),
    JSON.stringify({ v: 2, notes: {}, permits, stats, lastModel, matched }), { mode: 0o600, flag: "wx" });
  const turn = { input: 400, cached: 380, uncached: 20, output: 65, total: 465, at: Date.now() - 1000 };
  const receipt = { key: "e".repeat(64), expires: turn.at + 60000, delegatedAt: turn.at - 100,
    postAt: turn.at - 50, folded: 1, autoSaved: 120, settled: true };
  await profile("a", {
    auto: { commands: 3, folds: 3, before: 2400, after: 440, repeats: 4, reasons: {} },
    duplicate: { folds: 1, before: 1000, after: 40 },
    changed: { folds: 1, before: 900, after: 300 },
    manual: { commands: 1, folds: 1, before: 500, after: 100, repeats: 7, reasons: {} },
    daily: {}, queries: 0, last: 0,
  }, turn, { turns: 1, total: 465, saved: 120 }, [receipt]);
  assert.deepEqual(read().lastModel, turn);
  await profile("b", { folds: 1, before: 300, after: 50, repeats: 7, queries: 0, last: 0 });
  await profile("c", {});
  const report = read();
  run(join(path, binary), ["--verify-refresh"], env);
  assert.deepEqual([report.projects, report.skipped, report.before, report.after, report.saved, report.folds],
    [2, 1, 3200, 590, 2610, 5]);
  assert.deepEqual([report.logs.saved, report.duplicate.saved, report.changed.saved], [1050, 960, 600]);
  assert.deepEqual([report.auto.folds, report.manual.folds], [3, 1]);
  assert.deepEqual(report.lastModel, turn);
  assert.deepEqual(report.matched, { turns: 1, total: 465, saved: 120 });
  assert.equal(report.rows.length, 2);
  assert.deepEqual(report.rows[0].metrics.matched, report.matched);
  assert.equal(report.rows[1].metrics.matched, undefined);
  assert.equal(report.comparison, undefined);
  const details = (...args) => JSON.parse(execFileSync(process.execPath,
    [join(path,"Contents/Resources/dashboard.cjs"), "--details", ...args], {env,timeout:10000}));
  const all = details(), scoped = details(report.rows[0].id);
  assert.deepEqual([all.projects, all.skipped, all.auto.commands, all.manual.commands], [2,1,3,1]);
  assert.deepEqual(all.breakdown, {
    [report.rows[0].id]: { commands: 3, folds: 3, saved: 1960, count: 0 },
    [report.rows[1].id]: { commands: 0, folds: 0, saved: 0, count: 0 },
  });
  assert.deepEqual([scoped.projects, scoped.skipped, scoped.auto.commands], [1,0,3]);
  assert.deepEqual(scoped.breakdown, {});
  assert.deepEqual(Object.keys(scoped).sort(), ["auto","breakdown","daily","manual","projects","skipped"]);
  console.log("Dashboard aggregate and project detail queries OK");
  const newer = { input: 300, cached: 250, uncached: 50, output: 90, total: 390, at: Date.now(), responses: 3,
    children: { threads: 1, turns: 2, input: 120, cached: 90, uncached: 30, output: 10, total: 130, responses: 2 } };
  await profile("d", { folds: 1, before: 300, after: 50, repeats: 7, queries: 0, last: 0 }, newer,
    undefined, [{ ...receipt, futureField: true }]);
  assert.deepEqual(read().lastModel, newer);
  // Exercise the packaged process pipe, not just in-memory Swift decoding.
  // Project output is larger than a typical pipe buffer.
  const legacy = { folds: 1, before: 300, after: 50, repeats: 7, queries: 0, last: 0 };
  for (let i = 0; i < 150; i++) {
    await writeFile(join(dir, i.toString(16).padStart(12, "0") + "0".repeat(52) + ".json"),
      JSON.stringify({ v: 2, notes: {}, permits: [], stats: legacy }), { mode: 0o600, flag: "wx" });
  }
  const pair = { before: 12000, after: 12900, pairs: 1, at: Date.now() };
  await writeFile(join(temp, ".model-comparison.json"),
    JSON.stringify({ v: 1, scenario: "duplicate", comparison: pair }), { mode: 0o600, flag: "wx" });
  const large = read();
  assert.equal(large.rows.length, 153);
  assert.equal(large.projects, 153);
  assert.deepEqual(large.comparison, pair);
  assert.equal(large.development, undefined);
  assert.equal(large.release, undefined);
  const development = { pairs: 4, before: { uncached: 10000, cached: 50000, output: 500 },
    after: { uncached: 7600, cached: 37000, output: 350 } };
  await writeFile(join(temp, ".development-comparison.json"), JSON.stringify(development),
    { mode: 0o600, flag: "wx" });
  const release = { pairs: 1, before: { uncached: 1000, cached: 3000, output: 100 },
    after: { uncached: 900, cached: 1700, output: 80 } };
  await writeFile(join(temp, ".release-comparison.json"), JSON.stringify(release),
    { mode: 0o600, flag: "wx" });
  const measured = read();
  assert.deepEqual(measured.development, development);
  assert.deepEqual(measured.release, release);
  assert.deepEqual(measured.lastModel, newer);
  assert.deepEqual(measured.rows.find(r => r.id === "d".repeat(12))?.metrics.lastModel, newer);
  assert.ok(measured.rows.every(r => r.metrics.comparison === undefined && r.metrics.development === undefined &&
    r.metrics.release === undefined));
  console.log("Dashboard OK: 153 projects, child usage, scoped counters, legacy comparison, development and release A/B");
}

function verifyProtected(path, env) {
  const original = "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?";
  const shorter = "그럼 아까 말한 두 방법 중 뭐가 나을까?";
  const examples = [
    "https://example.org/a?%20#k", "[링크](https://example.org/a_(b))", "@파일명", "@src/a.ts",
    "#123", "JIRA-456", "[1]", "owner/repo#42", "e1642c0", "[span_0](start_span)",
    "vscode://file/abc.ts", "src/optimize/logs.ts:42:10", "./한글/".normalize("NFD") + "파일.ts",
    "`코드 내용`", "--dry-run", "--abc", "$HOME", "NIX_IR_HOME", "v2.2.0", "54,794", "*.png",
    "12:00:00", "localhost:3000", '"' + original + '"',
  ];
  // Include duplicates and both pair orders. A silent pass on every draft
  // would be safe but not useful, so require actual reductions here.
  const tails = examples.flatMap(a => examples.map(b => "\r\n" + [a, b, a].join(" ")));
  const input = tails.map(tail => JSON.stringify({ text: original + tail, label: "", preview: true })).join("\n");
  const lines = execFileSync(process.execPath, [join(path, "Contents/Resources/composer.cjs")], {
    env, input, encoding: "utf8", timeout: 30000,
  }).trimEnd().split("\n");
  assert.deepEqual(JSON.parse(lines.shift()), { ready: true });
  assert.equal(lines.length, tails.length);
  for (const [index, line] of lines.entries()) {
    const result = JSON.parse(line);
    const expected = shorter + tails[index];
    assert.equal(result.kind, "inline");
    assert.equal(result.text, expected);
    assert.ok(result.before > result.after);
    assert.equal(result.verified, createHash("sha256").update(original + tails[index] + "\0" + expected).digest("hex"));
  }
  console.log("Protected pairs OK:", tails.length, "shorter drafts with identical UTF-8 reference spans");
}

// Exercise the packaged watcher with the same private pipes used by Swift.
// No prompts, notifications or counters from this test reach the live app.
async function verifyUsage(path, temp) {
  const root = join(await realpath(temp), "sync");
  const cwd = join(root, "project-a"), home = join(root, "codex");
  const env = { ...process.env, NIX_IR_HOME: root, CODEX_HOME: home, NIX_IR_LOCAL_ONLY: "1", NIX_IR_CHILD: "", NIX_IR_V3: "1" };
  const day = new Date().toISOString().slice(0,10);
  const dir = join(home, "sessions", ...day.split("-"));
  for (const folder of [cwd, dir]) await mkdir(folder, { recursive: true, mode: 0o700 });
  const resource = name => join(path, "Contents/Resources", name + ".cjs");
  const auto = (args, data) => execFileSync(process.execPath, [resource("auto"), ...args],
    { cwd, env, timeout: 5000, input: data && JSON.stringify(data) });
  for (const mode of ["all", "compression", "optimize"]) auto([mode, "on"]);
  const session_id = randomUUID(), turn_id = randomUUID();
  auto(["hook"], { hook_event_name: "UserPromptSubmit", cwd, session_id, turn_id, prompt: "Review this change." });
  const child = spawn(process.execPath, [resource("usage-watch")], { env, cwd, stdio: ["pipe","pipe","ignore"] });
  const timer = setTimeout(() => child.kill(), 10000);
  let message = "";
  try {
    const exited = new Promise(resolve => child.once("exit", resolve));
    for await (const bytes of child.stdout) {
      message += bytes;
      if (!message.endsWith("\n")) continue;
      if (message === "ready\n") {
        const row = (type,payload) => JSON.stringify({ timestamp:new Date().toISOString(),type,payload })+"\n";
        const usage = { input_tokens:90, cached_input_tokens:55, output_tokens:10, total_tokens:100 };
        await writeFile(join(dir, "rollout-"+day+"T01-02-03-"+session_id+".jsonl"),
          row("session_meta",{id:session_id,session_id,cwd,thread_source:"user"}) +
          row("event_msg",{type:"task_started",turn_id}) + row("turn_context",{turn_id,cwd}) +
          row("token_usage_record",{thread_id:session_id,session_id,turn_id,response_id:"r1",usage,
            turn_token_usage:usage,thread_token_usage:usage}) + row("event_msg",{type:"task_complete",turn_id}),
          {flag:"wx",mode:0o600});
      } else {
        assert.equal(message, "ready\nupdated\n");
        child.stdin.end();
      }
    }
    assert.equal(await exited, 0);
    assert.equal(message, "ready\nupdated\n");
    const report = JSON.parse(execFileSync(join(path,binary), ["--dashboard"], {env,timeout:5000}));
    assert.deepEqual(report.matched, {turns:1,total:100,saved:0});
    assert.deepEqual(report.rows[0].metrics.matched,report.matched);
    console.log("Automatic settlement OK: no follow-up, both menu scopes, EOF shutdown");
  } finally { clearTimeout(timer); child.kill(); }
}

async function verify(path, draft) {
  const temp = await mkdtemp(join(tmpdir(), "nix-composer-"));
  const env = { ...process.env, NIX_IR_HOME: temp, NIX_IR_LOCAL_ONLY: "1" };
  try {
    for (const mode of ["all", "compression", "composer"]) {
      run(process.execPath, [join(path, "Contents/Resources/auto.cjs"), mode, "on"], env);
    }
    run(join(path, binary), ["--verify", ...(draft ? ["--draft"] : [])], env);
    run(join(path, binary), ["--verify-updates"], env);
    verifyProtected(path, env);
    await verifyDashboard(path, temp, env);
    await verifyUsage(path, temp);
    run(join(path, binary), ["--render-menu", temp], env);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function install() {
  await mkdir(dirname(installed), { recursive: true });
  const prior = await lstat(installed).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (prior) {
    const id = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier",
      join(installed, "Contents/Info.plist")], { encoding: "utf8" }).trim();
    if (!prior.isDirectory() || id !== bundle) throw Error("Refusing to replace another app.");
    const running = execFileSync("/bin/ps", ["-A", "-o", "comm="], { encoding: "utf8" });
    if (running.split("\n").includes(join(installed, binary))) throw Error("Quit NIX-IR Composer before updating.");
  }
  const stage = await mkdtemp(join(dirname(installed), ".nix-composer-"));
  const backup = join(stage, "old.app");
  const next = join(stage, name);
  try {
    run("/usr/bin/ditto", [app, next]);
    await signing.verify(next);
  } catch (e) {
    await rm(stage, { recursive: true, force: true });
    throw e;
  }
  if (prior) await rename(installed, backup);
  try {
    await rename(next, installed);
  } catch (e) {
    if (prior) await rename(backup, installed);
    throw e;
  }
  await rm(stage, { recursive: true, force: true });
  console.log("Installed " + installed);
}

if (mode === "build" || mode === "install") {
  if (mode === "install" && process.argv[3] === "--built") {
    // Install the exact signed build shown in the preview.
    await signing.verify(app);
    for (const [key, expected] of [["CFBundleIdentifier", bundle], ["CFBundleShortVersionString", version]]) {
      const value = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :" + key,
        join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
      if (value !== expected) throw Error("Unexpected Composer build.");
    }
  } else await build();
  await verify(app, false);
  if (mode === "install") await install();
} else if (mode === "preview") {
  run(join(app, binary), ["--render-menu", join(root, "dist", "menu")]);
} else if (mode === "verify") {
  const target = process.argv.includes("--installed") ? installed : app;
  await signing.verify(target);
  await verify(target, process.argv.includes("--draft"));
} else {
  throw Error("Use build, preview, install, or verify [--installed] [--draft].");
}
