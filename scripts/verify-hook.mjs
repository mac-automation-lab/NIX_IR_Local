import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { installedHook } from "./installed-hooks.mjs";

const dir = await mkdtemp(join(tmpdir(), "nix-ir-host-"));
const live = process.argv.includes("--live");
const compare = process.argv.includes("--compare");
const general = process.argv.includes("--general") || compare;
const env = { ...process.env, NIX_IR_HOME: dir, NIX_IR_CHILD: "" };
if (!live && !general) env.NIX_IR_LOCAL_ONLY = "1";

// A zero outer usage alone could also mean that the nested invocation failed.
// Check the feedback shown by the desktop protocol and the actual answer.
async function verifyAnswer(prompt, expected, sourcePath, compressed = true) {
  const child = spawn("codex", ["app-server"], { cwd: dir, env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill(), 130000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  try {
    send("initialize", {
      clientInfo: { name: "nix_ir_verify", version: "3.12.0" }, capabilities: { experimentalApi: true },
    }, 1);
    let feedback, usage, answer;
    const model = compare ? env.NIX_IR_MODEL : undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      const msg = JSON.parse(line);
      assert.ok(!msg.error, "Codex app-server request failed.");
      if (msg.id === 1) {
        send("initialized", {});
        send("thread/start", { cwd: dir, ephemeral: true, approvalPolicy: "never", sandbox: "read-only", model }, 2);
      } else if (msg.id === 2) {
        if (compare) assert.equal(msg.result.model, model);
        send("turn/start", { threadId: msg.result.thread.id, input: [{ type: "text", text: prompt, text_elements: [] }] }, 3);
      } else if (msg.method === "hook/completed" && msg.params.run.sourcePath === sourcePath &&
          msg.params.run.eventName === "userPromptSubmit") {
        const run = msg.params.run;
        if (!compressed) {
          assert.notEqual(run.status, "blocked");
          continue;
        }
        assert.equal(run.status, "blocked");
        feedback = run.entries.find(entry => entry.kind === "feedback")?.text;
        assert.match(feedback, /학습 표현 [1-9]\d*개 · 별도 Codex 실사용 [1-9]\d* 토큰/);
        assert.match(feedback.split("\n\n").slice(1).join("\n"), expected);
      } else if (msg.method === "thread/tokenUsage/updated") {
        usage = msg.params.tokenUsage.total;
        if (compressed) assert.equal(usage.totalTokens, 0);
      } else if (msg.method === "item/completed" && msg.params.item.type === "agentMessage") {
        answer = msg.params.item.text;
      } else if (msg.method === "turn/completed") {
        assert.equal(msg.params.turn.status, "completed");
        if (!compressed) {
          assert.match(answer, expected);
          assert.ok(usage?.inputTokens > 0 && usage.outputTokens > 0);
          const { inputTokens: input, outputTokens: output, cachedInputTokens: cached } = usage;
          return { input, output, cached, total: input + output };
        }
        assert.equal(answer, undefined);
        assert.ok(feedback);
        return feedback.split("\n")[0];
      }
    }
    throw Error("No answer from the installed hook.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

try {
  if ((live || general) && env.NIX_IR_LOCAL_ONLY === "1") throw Error("NIX_IR_LOCAL_ONLY=1 prevents live testing.");
  if (compare && (!env.NIX_IR_MODEL || env.NIX_IR_MODEL === "codex-default")) {
    throw Error("Set NIX_IR_MODEL to use the same explicit model in both arms.");
  }
  const hook = await installedHook(dir);
  const entry = join(dirname(hook.sourcePath), "..", "auto.cjs");
  const initial = { be: [{ id: "listTodos", op: "get", tbl: "todos", lim: 20 }] };
  const auto = (...args) => JSON.parse(execFileSync(process.execPath, [entry, ...args], { cwd: dir, env, encoding: "utf8" }));
  auto("all", "on");
  const active = auto("status");
  assert.equal(active.automatic, true);
  assert.equal(active.ready, false);
  const file = join(dir, active.project + ".json");

  async function check(prompt, rev, limit) {
    const output = execFileSync("codex", [
      "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "-",
    ], {
      cwd: dir, env, input: prompt, encoding: "utf8", timeout: 130000, stdio: ["pipe", "pipe", "pipe"],
    });
    const events = output.trim().split("\n").map(line => JSON.parse(line));
    const usage = events.find(event => event.type === "turn.completed")?.usage;
    assert.equal(usage?.input_tokens, 0);
    assert.equal(usage.output_tokens, 0);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.r, rev);
    assert.equal(saved.i.be[0].lim, limit);
    return { rev, limit, outerUsage: usage };
  }

  const created = await check("NIX-IR 가져오기 " + JSON.stringify(initial), 1, 20);
  const local = await check("Todo 조회 개수를 20개에서 10개로 바꿔줘", 2, 10);
  let statistics;
  if (!live && !general) {
    auto("compression", "on");
    auto("composer", "on");
    auto("optimize", "on");
    statistics = await check("이번 대화 토큰 사용량 보여줘", 2, 10);
    assert.equal(auto("stats").queries, 1);
  }
  const model = live ? await check("Todo 조회 개수를 절반으로 줄여줘", 3, 5) : undefined;
  let answers, comparison;
  if (general) {
    const style = "답변은 최대 1문장으로 작성해 주세요.";
    const question = "삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.\n" + style;
    const code = ["아래 함수의 반환값을 설명해 주세요.", "`".repeat(3) + "js",
      "function answer() { return 6 * 7; }", "`".repeat(3), style].join("\n");
    const before = await readFile(file, "utf8");
    const examples = [[question, /180\s*(?:°|도)/u], [code, /\b42\b/u]];
    const baseline = [];
    if (compare) {
      assert.equal(auto("compression", "status").compression, false);
      for (const [text, expected] of examples) {
        baseline.push(await verifyAnswer(text, expected, hook.sourcePath, false));
      }
    }
    assert.equal(auto("compression", "on").compression, true);
    // These two observations have no token savings and make no model calls.
    for (const text of [question, code]) assert.deepEqual(auto("ask", text), { kind: "pass", forwarded: false });
    assert.equal(auto("learning", "status").learned, 0);
    answers = [];
    for (const [text, expected] of examples) answers.push(await verifyAnswer(text, expected, hook.sourcePath));
    if (compare) {
      const original = baseline.reduce((sum, row) => sum + row.total, 0);
      const isolated = answers.reduce((sum, header) => sum + Number(header.match(/실사용 (\d+) 토큰/)[1]), 0);
      comparison = {
        model: env.NIX_IR_MODEL, host: execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(),
        baseline, original, isolated, savedPct: Number((100 * (1 - isolated / original)).toFixed(2)),
      };
    }
    assert.equal(auto("learning", "status").learned, 1);
    assert.equal(await readFile(file, "utf8"), before);
  }
  assert.equal(auto("disable").enabled, false);
  assert.equal(auto("reset").project, active.project);
  console.log(JSON.stringify({ trusted: true, automatic: true, created, local, statistics, model, answers, comparison,
    expectedInnerCalls: Number(live) + (answers?.length ?? 0) }));
} finally {
  await rm(dir, { recursive: true, force: true });
}
