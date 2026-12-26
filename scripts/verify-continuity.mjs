import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const live = process.argv.includes("--live");
const model = process.env.NIX_IR_MODEL;
if (live) {
  assert.ok(model && model !== "codex-default", "Set NIX_IR_MODEL explicitly for an A/B comparison.");
  assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1", "Local-only mode prevents live verification.");
}

// Both arms use identical workspaces and first turns. Only the first turn knows
// which of two identical source files to edit and the random value to write.
const files = ["alpha.js", "bravo.js"];
const target = files[randomInt(files.length)];
const marker = "demo-" + randomBytes(8).toString("hex");
const source = 'export function label() { return "old"; }\n';
const setup = [
  "다음 턴에서 적용할 개선사항을 기억해 줘. 이번 턴에는 도구를 사용하거나 수정하지 말고 READY만 답해줘.",
  "수정 대상은 " + target + " 하나이고 새 반환 문자열은 " + JSON.stringify(marker) + "야.",
  "현재 대상 파일의 전체 내용은 아래 한 줄이야. 다음 턴에는 apply_patch로 반환 문자열만 바꾸고 다른 도구는 쓰지 마.",
  source,
].join("\n");
const logs = process.argv.includes("--logs");
const korean = process.argv.includes("--korean");
assert.ok(!(logs && korean), "Choose one follow-up fixture.");
const logLine = "ERROR Label validation failed in render test. Expected configured text but received default label old.";
const repetitions = 30;
const logTask = "아래 로그를 분석해서 앞서 지정한 파일의 반환값만 앞서 정한 문자열로 수정해줘. 완료되면 OK만 답해줘.";
const followUp = korean
  ? "그러면 혹시 가능하다면 앞서 지정한 파일의 반환값만 아까 정한 문자열로 수정해 주시기 바랍니다. 다른 파일은 변경하지 말고 완료되면 OK만 답해줘."
  : logs
  ? [logTask, "```log", ...Array(repetitions).fill(logLine), "```"].join("\n")
  : "그럼 아까 이야기했던 개선사항들을 전부 반영해서 기존에 구현해놓은 로직은 그대로 유지하고 앞서 지정한 파일의 반환값을 앞서 정한 문자열로 수정해줘. 다른 파일은 변경하지 말고 완료되면 OK만 답해줘.";
const entry = fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-continuity-")));
const cwd = join(root, "workspace");
const env = { ...process.env, NIX_IR_HOME: join(root, "settings"), NIX_IR_CHILD: "" };

function auto(args, input) {
  return JSON.parse(execFileSync(process.execPath, [entry, ...args], { cwd, input, env, encoding: "utf8", timeout: 15000 }));
}

function serverArgs() {
  const disabled = ["--disable", "plugins", "--disable", "apps", "--disable", "hooks"];
  const servers = JSON.parse(execFileSync("codex", ["mcp", "list", "--json", ...disabled], { cwd, env, encoding: "utf8" }));
  for (const { name } of servers) {
    assert.match(name, /^[\w-]+$/);
    disabled.push("-c", "mcp_servers." + name + ".enabled=false");
  }
  return ["app-server", ...disabled, "--disable", "multi_agent", "--disable", "shell_tool",
    "-c", 'web_search="disabled"', "-c", "sandbox_workspace_write.network_access=false",
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"];
}

async function checkFiles(edited) {
  assert.deepEqual((await readdir(cwd)).sort(), files);
  for (const name of files) {
    const path = join(cwd, name);
    const info = await lstat(path);
    assert.ok(info.isFile() && info.nlink === 1 && info.size < 1024);
    assert.equal(await readFile(path, "utf8"), edited && name === target ? source.replace("old", marker) : source);
  }
}

// total is cumulative for the whole thread. Subtract snapshots to retain every
// request of the editing turn, including the model response after apply_patch.
function usage(total, prior) {
  const delta = key => total[key] - (prior?.[key] ?? 0);
  const input = delta("inputTokens"), output = delta("outputTokens"), cached = delta("cachedInputTokens");
  assert.ok([input, output, cached].every(Number.isSafeInteger) && input > 0 && output > 0 && cached >= 0 && cached <= input);
  return { input, output, cached, total: input + output };
}

async function run(args, second) {
  await mkdir(cwd, { recursive: true });
  for (const name of files) await writeFile(join(cwd, name), source, { flag: "wx" });
  const child = spawn("codex", args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill(), 180000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let threadId, turnId, first, latest, edited = false;
  const start = (text, id) => send("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }, id);
  try {
    send("initialize", { clientInfo: { name: "nix_ir_continuity", version: "3.17.0" } }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      const { method, params, result, error, id } = JSON.parse(line);
      if (error) throw Error("Codex RPC failure " + error.code + " for request " + id);
      assert.ok(!method || id == null, "The fixture does not approve external requests.");
      if (id === 1) {
        send("initialized", {});
        send("mcpServerStatus/list", {}, 2);
      } else if (id === 2) {
        assert.ok(!result.nextCursor && result.data.every(item => !Object.keys(item.tools).length), "MCP tools must be disabled.");
        send("thread/start", { cwd, model, ephemeral: true, sandbox: "workspace-write", approvalPolicy: "never" }, 3);
      } else if (id === 3) {
        assert.equal(result.model, model);
        assert.equal(result.cwd, cwd);
        const policy = result.sandbox;
        assert.ok(policy.type === "workspaceWrite" && !policy.networkAccess && policy.excludeTmpdirEnvVar
          && policy.excludeSlashTmp && policy.writableRoots.every(path => path === cwd), "Unexpected sandbox scope.");
        threadId = result.thread.id;
        assert.ok(threadId);
        start(setup, 4);
      } else if (id === 4 || id === 5) {
        assert.notEqual(result.turn.id, turnId);
        turnId = result.turn.id;
      } else if (method === "thread/tokenUsage/updated" && params.threadId === threadId && params.turnId === turnId) {
        latest = params.tokenUsage.total;
      } else if (method === "item/completed" && params.threadId === threadId) {
        const item = params.item;
        assert.ok(!["commandExecution", "mcpToolCall", "webSearch"].includes(item.type), "Unexpected tool use.");
        if (item.type === "fileChange") {
          assert.ok(first && params.turnId === turnId, "Unexpected edit outside second turn.");
          edited ||= item.status === "completed";
        }
      } else if (method === "turn/completed" && params.threadId === threadId) {
        assert.equal(params.turn.id, turnId);
        assert.equal(params.turn.status, "completed");
        assert.ok(latest, "Missing per-thread token usage.");
        await checkFiles(Boolean(first));
        if (first) {
          assert.ok(edited, "No successful file change reported.");
          return { setup: usage(first), edit: usage(latest, first), both: usage(latest), verified: true };
        }
        first = latest;
        latest = undefined;
        start(second, 5);
      }
    }
    throw Error("Codex terminated or timed out before completing two turns.");
  } finally {
    clearTimeout(timer);
    child.kill();
    await rm(cwd, { recursive: true, force: true });
  }
}

const saved = (before, after) => Number((100 * (before - after) / before).toFixed(2));
try {
  await mkdir(cwd);
  assert.equal(auto(["all", "on"]).all, true);
  assert.equal(auto(["compression", "on"]).compression, true);
  const { kind, text, before, after, learned } = auto(["inline"], followUp);
  assert.equal(kind, "inline");
  assert.ok(text && after > 0 && after < before && !text.includes(marker) && !files.some(name => text.includes(name)));
  const report = { mode: live ? "live" : "offline", prompt: { before, after, learned, savedPct: saved(before, after) } };
  if (korean) {
    assert.ok(text.startsWith("그럼 가능하면 앞서 지정한 파일의 반환값만 아까 정한 문자열로"));
    assert.ok(text.endsWith("다른 파일은 변경하지 말고 완료되면 OK만 답해줘."));
    report.korean = true;
  }
  if (logs) {
    const occurrences = value => value.split("\n").filter(line => line === logLine).length;
    const originalLines = occurrences(followUp), retainedLines = occurrences(text);
    assert.equal(originalLines, repetitions);
    assert.equal(retainedLines, 1);
    assert.equal(text, [logTask, "```log", logLine, "[previous log line ×" + repetitions + " total]", "```"].join("\n"));
    report.logs = { originalLines, retainedLines, totalVerified: true };
  }
  if (live) {
    const args = serverArgs();
    const baseline = await run(args, followUp);
    const compressed = await run(args, text);
    Object.assign(report, {
      model, host: execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(), baseline, compressed,
      savedPct: {
        editInput: saved(baseline.edit.input, compressed.edit.input),
        editTotal: saved(baseline.edit.total, compressed.edit.total),
        bothTurns: saved(baseline.both.total, compressed.both.total),
      },
    });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
