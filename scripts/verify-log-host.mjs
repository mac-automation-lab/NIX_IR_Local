// Run real shell commands via Codex in the isolated profile from verify-resume.
// Only synthetic inputs and a loopback Responses stub. No upstream provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expandLog } from "../dist/optimize/logCodec.js";
import { countTokens } from "../dist/benchmark/tokens.js";
import { rows, log } from "./diagnostic-sample.mjs";

export function fixture(command) {
  let requests = 0, output, failure;
  const listener = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/responses");
      assert.equal(request.method, "POST");
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) {
        body += chunk;
        assert.ok(body.length <= 2_000_000);
      }
      const { tools, input } = JSON.parse(body);
      const first = ++requests === 1;
      assert.ok(requests <= 2);
      let item;
      if (first) {
        const name = ["exec_command", "shell_command", "shell"].find(n => tools.some(t => t.name === n));
        assert.ok(name, "No supported shell tool in this client.");
        const args = name === "exec_command" ? { cmd: command } :
          { command: name === "shell_command" ? command : ["/bin/sh", "-c", command] };
        item = { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: JSON.stringify(args) };
      } else {
        output = input.find(i => i.type === "function_call_output" && i.call_id === "call_1")?.output;
        assert.equal(typeof output, "string");
        item = { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "OK" }] };
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (type, values) => response.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...values }) + "\n\n");
      const id = "resp_" + requests;
      send("response.created", { response: { id, status: "in_progress", output: [] } });
      send("response.output_item.added", { item: first ? { ...item, arguments: "" } : { ...item, content: [] }, output_index: 0 });
      send("response.output_item.done", { item, output_index: 0 });
      send("response.completed", { response: { id, status: "completed", output: [item] } });
      response.end();
    } catch (err) {
      failure ??= err;
      response.writeHead(400).end();
    }
  });
  return { listener, result() {
    if (failure) throw failure;
    assert.equal(requests, 2);
    return output;
  } };
}

export async function verifyLogs({ auto, runHost, options, version }) {
  await writeFile(join(options.cwd, "diagnostics.log"), log);
  await writeFile(join(options.cwd, "crash.cjs"),
    'function run(){return new TypeError("UNIQUE-42: Cannot read properties of undefined for input array")}\n' +
    "for(let i=0;i<10;i++)console.error(run().stack);process.exitCode=1;\n");
  const error = "ERROR payment failed for invoice 12345 while waiting for validation\n";
  await writeFile(join(options.cwd, "fail.test.cjs"), [
    'require("node:test").test("UNIQUE-42: invoice total mismatch", () => {',
    "  process.stdout.write(" + JSON.stringify(error) + ".repeat(48));",
    '  require("node:assert/strict").equal(11, 12);',
    "});",
  ].join("\n"));
  const bin = join(options.cwd, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  await symlink(fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)), join(bin, "tsc"));
  const declarations = Array.from({ length: 45 }, (_, i) => 'const entry' + i + ': number = "text";');
  declarations.splice(22, 0, "const total = missingInvoiceTotal;");
  await writeFile(join(options.cwd, "main.ts"), declarations.join("\n"));
  for (const key of ["all", "composer", "compression", "optimize"]) assert.equal(auto(key, "on")[key], true);
  const cases = [];
  for (const [command, exitCode, evidence] of [
    ["cat ./diagnostics.log", 0, ["UNIQUE-42", rows[0], rows.at(-1)]],
    ["node crash.cjs", 1, ["UNIQUE-42", "TypeError", "crash.cjs:2:"]],
    ["node --test --test-reporter=tap fail.test.cjs", 1, ["UNIQUE-42", "ERR_ASSERTION", "# fail 1"]],
    ["./node_modules/.bin/tsc --noEmit --pretty false --skipLibCheck main.ts", 2, ["TS2322", "TS2304", "missingInvoiceTotal"]],
  ]) {
    const mock = fixture(command);
    try {
      mock.listener.listen(0, "127.0.0.1");
      await once(mock.listener, "listening");
      const original = await runHost(async ({ call, until, events }) => {
        const start = await call("thread/start", { ...options, ephemeral: true, allowProviderModelFallback: false });
        assert.equal(start.modelProvider, options.modelProvider);
        assert.equal(start.sandbox.type, "readOnly");
        await call("turn/start", { threadId: start.thread.id, input: [
          { type: "text", text: "Analyze these diagnostics for failures.", text_elements: [] },
        ] });
        const end = await until(msg => msg.method === "turn/completed");
        assert.equal(end.params.turn.status, "completed");
        const hooks = events.filter(e => e.method === "hook/completed").map(e => e.params.run.eventName);
        assert.deepEqual(hooks, ["sessionStart", "userPromptSubmit", "postToolUse"]);
        const executions = events.filter(e => e.method === "item/completed" && e.params.item.type === "commandExecution");
        assert.equal(executions.length, 1);
        const item = executions[0].params.item;
        assert.equal(item.exitCode, exitCode);
        return item.aggregatedOutput;
      }, false, mock.listener);
      const wire = mock.result();
      assert.ok(wire.includes("[NIX-IR ") && evidence.every(s => wire.includes(s)), command);
      if (!exitCode) assert.equal(original, log);
      const expanded = expandLog(wire.slice(wire.indexOf("\n") + 1));
      assert.ok(Buffer.from(expanded).equals(Buffer.from(original)));
      const before = countTokens(original), after = countTokens(wire);
      assert.ok(after < before);
      cases.push({ command, exitCode, before, after, roundTrip: true, exitReported: !wire.includes("Exit not reported.") });
    } finally {
      mock.listener.close();
    }
  }
  const stats = auto("stats");
  assert.equal(stats.auto.commands, cases.length);
  assert.equal(stats.auto.folds, cases.length);
  assert.equal(stats.manual.commands, 0);
  for (const key of ["before", "after"])
    assert.equal(stats.auto[key], cases.reduce((n, row) => n + row[key], 0));
  console.log(JSON.stringify({ version, mode: "loopback", modelCalls: 0, encoding: "o200k_base",
    scope: "tool output on following request", cases, auto: stats.auto, manual: stats.manual }, null, 2));
}
