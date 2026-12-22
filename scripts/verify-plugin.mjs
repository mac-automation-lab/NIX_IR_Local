import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cacheDir } from "./installed-hooks.mjs";

const config = JSON.parse(execFileSync("codex", ["mcp", "get", "nix-ir-local", "--json"], { encoding: "utf8" }));
assert.equal(config.enabled, true);
assert.equal(config.transport.type, "stdio");
const { command, cwd, args, env } = config.transport;
assert.equal(resolve(cwd), resolve(cacheDir), "Unexpected MCP plugin location.");
assert.deepEqual(args, ["./server.cjs"]);
assert.ok((command === process.execPath && !Object.keys(env ?? {}).length) ||
  (command === "node" && Object.keys(env ?? {}).length === 1 &&
   env.PATH === dirname(process.execPath) + ":/usr/bin:/bin"), "Unexpected MCP runtime.");
const manifest = JSON.parse(await readFile(join(cwd, "plugin.json"), "utf8"));
assert.equal(manifest.version, JSON.parse(await readFile("package.json", "utf8")).version);
const hookFile = manifest.extensions["com.openai"].hooks;
assert.equal(hookFile, "./hooks/hooks.json");
const { hooks } = JSON.parse(await readFile(join(cwd, hookFile), "utf8"));
assert.match(hooks.UserPromptSubmit[0].hooks[0].command, /auto\.cjs" hook$/);
assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "SessionStart", "UserPromptSubmit"]);
assert.match(hooks.PostToolUse[0].hooks[0].command, /auto\.cjs" result$/);
assert.match(hooks.SessionStart[0].hooks[0].command, /auto\.cjs" session$/);
// macOS tmpdir can be under /var, while the actual process cwd is under
// /private/var. Submit the physical path as the desktop host does.
const root = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-installed-")));
const project = "verify";

function exchange(messages) {
  const handshake = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ];
  const calls = messages.map(([name, data], i) => ({
    id: i + 3, method: "tools/call", params: { name, arguments: data },
  }));
  const input = [...handshake, ...calls].map(m => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n";
  const response = execFileSync(command, args, {
    cwd, input, encoding: "utf8", timeout: 12000,
    env: { ...process.env, ...env, NIX_IR_HOME: root, NIX_IR_AUTO_LEARN: "1" },
  });
  const [init, list, ...answers] = response.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(init.result.serverInfo.name, "nix-ir-local");
  assert.equal(init.result.serverInfo.version, manifest.version);
  assert.deepEqual(list.result.tools.map(t => t.name).sort(),
    ["nix_apply", "nix_convert", "nix_create", "nix_read", "nix_request"]);
  return answers.map(({result}) => JSON.parse(result.content[0].text));
}

function auto(argv, event, overrides = {}) {
  const output = execFileSync(process.execPath, [join(cwd, "auto.cjs"), ...argv], {
    cwd: root, input: typeof event === "string" ? event : event && JSON.stringify(event), encoding: "utf8", timeout: 8000,
    env: { ...process.env, NIX_IR_HOME: root, NIX_IR_CHILD: "", NIX_IR_LOCAL_ONLY: "1", ...overrides },
  });
  return output === "" ? undefined : JSON.parse(output);
}

try {
  const json = JSON.stringify({ be: [{ id: "list", op: "get", tbl: "todos", lim: 20 }] });
  const [initial, changed, pending] = exchange([
    ["nix_create", { project, json, format: "ir" }],
    ["nix_request", { project, rev: 1, text: "조회 개수를 20개에서 10개로 바꿔줘" }],
    ["nix_request", { project, rev: 2, text: "조회 개수를 작은 화면에 어울리게 조절해줘" }],
  ]);
  assert.equal(initial.rev, 1);
  assert.equal(changed.changes[0].set.lim, 10);
  assert.equal(pending.kind, "model");

  // Restart the installed server to verify the persisted proposal and revision.
  const patch = { rev: 2, changes: [{ target: "list", set: { lim: 8 } }] };
  const [saved, read, rejected] = exchange([
    ["nix_apply", { project, rev: 2, proposal: pending.proposal, json: JSON.stringify(patch) }],
    ["nix_read", { project, format: "spec" }],
    ["nix_convert", { mode: "validate", json: '{"be":[{"op":"get","tbl":"todos","auth":false}]}' }],
  ]);
  assert.equal(saved.rev, 3);
  assert.equal(read.spec.be[0].auth, true);
  assert.equal(read.spec.be[0].limit, 8);
  assert.equal(rejected.code, "AUTH_REQUIRED");
  const file = JSON.parse(await readFile(join(root, project + ".json"), "utf8"));
  assert.deepEqual(file, { v: 4, r: 3, i: { be: [{ id: "list", op: "get", tbl: "todos", lim: 8 }] } });
  const hook = (prompt, permission_mode = "default") => auto(["hook"], {
    hook_event_name: "UserPromptSubmit", cwd: root, prompt, permission_mode,
  });
  const edit = "조회 개수를 8개에서 6개로 바꿔줘";
  assert.equal(hook(edit), undefined);
  assert.equal(auto(["enable", project]).enabled, true);
  assert.equal(auto(["status"]).project, project);
  assert.equal(hook("변경 내역을 설명해줘"), undefined);
  assert.match(hook(edit, "plan").reason, /READ_ONLY/);
  const committed = hook(edit);
  assert.equal(committed.decision, "block");
  assert.match(committed.reason, /r4.*local.*모델 호출 0회/);
  assert.match(hook(edit).reason, /r4.*ask/);
  assert.match(hook("조회 개수를 절반으로 줄여줘").reason, /LOCAL_ONLY/);
  assert.match(hook("NIX-IR 현재 상태 보여줘").reason, /최대 6개/);
  const [verified] = exchange([["nix_read", { project, format: "spec" }]]);
  assert.equal(verified.rev, 4);
  assert.equal(verified.spec.be[0].limit, 6);
  const style = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
  const question = "스택과 큐의 차이를 설명해줘.";
  const prompt = [question, style, style].join("\n");
  assert.equal(auto(["compression", "status"]).compression, false);
  assert.equal(auto(["compression", "on"]).compression, true);
  assert.equal(auto(["preview", prompt]).text.trimEnd(), question + "\n" + style);
  assert.equal(hook(prompt), undefined); // NIX_IR_LOCAL_ONLY
  assert.deepEqual(auto(["learning", "status"]), { entries: 0, learned: 0 });
  // Only the fake executable is on PATH. Verify the actual bytes piped to the child.
  await writeFile(join(root, "codex"), "#!" + process.execPath + "\n" + `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    assert.equal(process.env.NIX_IR_CHILD, "1");
    assert.ok(process.argv.includes("read-only") && process.argv.includes("--ephemeral"));
    assert.ok(process.argv.includes("--ignore-user-config") && process.argv.at(-1) === "-");
    const prompt = fs.readFileSync(0, "utf8");
    fs.appendFileSync(process.env.NIX_IR_HOME + "/calls", JSON.stringify(prompt) + "\\n");
    if (process.env.FAIL) process.exit(1);
    console.log(JSON.stringify({item:{type:"agent_message",text:"OK"}}));
    console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:12, output_tokens:3}}));
  `, { mode: 0o700 });
  const simulate = (turn_id, extra = {}, flags = {}) => auto(["hook"], {
    hook_event_name: "UserPromptSubmit", cwd: root, prompt, session_id: "test", turn_id, ...extra,
  }, { PATH: root, NIX_IR_LOCAL_ONLY: "", FAIL: "", ...flags });
  assert.equal(simulate("x", { images: ["photo"] }), undefined);
  assert.equal(simulate("x", { prompt: "이전 코드를 수정해줘." }), undefined);
  for (const id of ["a", "b", "c"]) {
    const result = simulate(id);
    assert.equal(result.decision, "block");
    assert.match(result.reason, /독립 질문.*실사용 15 토큰\n\nOK$/);
  }
  assert.deepEqual(auto(["learning", "status"]), { entries: 1, learned: 1 });
  assert.match(simulate("d", {}, { FAIL: "1" }).reason, /중복 전송/);
  const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n").map(s => JSON.parse(s).trimEnd());
  const first = question + "\n" + style;
  const learned = auto(["preview", prompt]).text.trimEnd();
  assert.ok(learned.length < first.length);
  assert.deepEqual(calls, [first, first, learned, learned]);
  assert.deepEqual(auto(["learning", "forget"]), { entries: 0, learned: 0 });
  // In composer mode even an eligible independent question must reach the
  // original thread. Stopping the Mac helper must never trigger a second call.
  assert.equal(auto(["composer", "status"]).composer, false);
  assert.equal(auto(["composer", "on"]).composer, true);
  assert.equal(simulate("same"), undefined);
  const contextual = "그럼 아까 이야기했던 개선사항들을 전부 반영해서 기존에 구현해놓은 로직은 그대로 유지하고 앞서 지정한 파일만 수정해줘.";
  const candidate = auto(["inline", "--preview"], contextual);
  assert.equal(candidate.kind, "inline");
  assert.ok(candidate.before > candidate.after && candidate.text.includes("앞서 지정한 파일만"));
  assert.equal(simulate("same-file", { prompt: candidate.text }), undefined);
  assert.equal((await readFile(join(root, "calls"), "utf8")).trim().split("\n").length, 4);
  assert.deepEqual(auto(["learning", "status"]), { entries: 0, learned: 0 });
  assert.match(hook("NIX-IR 현재 상태 보여줘").reason, /최대 6개/);
  assert.equal(auto(["composer", "off"]).composer, false);
  assert.equal(auto(["optimize", "on"]).optimize, true);
  assert.equal(simulate("optimizer-without-composer"), undefined);
  assert.equal((await readFile(join(root, "calls"), "utf8")).trim().split("\n").length, 4);
  for (const input of [Buffer.from([0x80, 0x00, 0xff]), Buffer.alloc(1100000, 0x78)]) {
    const output = execFileSync(process.execPath, [join(cwd, "auto.cjs"), "logs"], {
      cwd: root, env: { ...process.env, NIX_IR_HOME: root, NIX_IR_LOCAL_ONLY: "1" }, input, maxBuffer: 1200000,
    });
    assert.ok(output.equals(input));
  }
  // Exercise both channels through the installed worker in this isolated profile.
  const ids = { cwd: root, session_id: "v21", turn_id: "verify" };
  assert.equal(auto(["hook"], { ...ids, hook_event_name: "UserPromptSubmit", prompt: "Review the build" }), undefined);
  const trace = Array.from({ length: 50 }, (_, i) =>
    "ERROR src/checkout.ts:" + (i + 1) + ":7 failed to validate the product catalog\n").join("");
  const post = tool_response => auto(["result"], {
    ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "cat trace.log" }, tool_response,
  });
  assert.equal(post({ exit_code: 0, stdout: trace + "unique A\n", output: trace + "unique B\n" }), undefined);
  const replacement = post({ exit_code: 0, stdout: trace });
  assert.equal(replacement.decision, "block");
  assert.match(replacement.reason, /checkout\.ts:1:7.*\[NIX-IR copy lines .*checkout\.ts:50:7/s);
  const manual = execFileSync(process.execPath, [join(cwd, "auto.cjs"), "logs"], {
    cwd: root, env: { ...process.env, NIX_IR_HOME: root, NIX_IR_LOCAL_ONLY: "1" }, input: trace, encoding: "utf8",
  });
  assert.ok(replacement.reason.endsWith(manual));
  const stats = auto(["stats", "--project", root]);
  assert.equal(stats.auto.commands, 2);
  assert.equal(stats.auto.folds, 1);
  assert.equal(stats.auto.reasons.conflicting_output_fields, 1);
  assert.equal(stats.manual.folds, 1);
  assert.equal(stats.manual.reasons.parse_error, 1);
  assert.equal(stats.manual.reasons.oversized, 1);
  assert.ok(stats.auto.saved > 0 && stats.manual.saved > stats.auto.saved);
  assert.match(hook("NIX-IR 통계").reason, /자동 2건.*conflicting_output_fields 1.*수동 3건/s);
  assert.match(hook("NIX-IR 통계 추이").reason, /\d{4}-\d\d-\d\d/);
  const inspect = () => auto(["result"], {
    ...ids, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls -la" },
    tool_response: Array.from({ length: 80 }, (_, i) => "example-file-" + i + ".ts\n").join(""),
  });
  assert.equal(inspect(), undefined);
  assert.match(inspect().reason, /^NIX-IR identical output /);
  assert.equal(auto(["stats"]).duplicate.folds, 1);
  assert.equal(auto(["optimize", "off"]).optimize, false);
  assert.equal(auto(["compression", "off"]).compression, false);
  assert.equal(simulate("e"), undefined);
  assert.equal(auto(["disable"]).enabled, false);
  assert.equal(hook(edit), undefined);
  console.log("NIX-IR Local OK: 5 MCP tools, restart, compact JSON, AUTH_REQUIRED, hook I/O, simulated compression, composer pass-through, learning/reset, project on/off, revision 4, lossless logs, conflicts, auto/manual stats and daily trends");
} finally {
  await rm(root, { recursive: true, force: true });
}
