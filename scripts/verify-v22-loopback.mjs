// Disposable Codex profile, one local SSE server and no upstream provider.
// Only the three previously reviewed hook records and plugin are copied.
import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { cacheDir, codexHome, version } from "./installed-hooks.mjs";

function shell(tools, command) {
  const name = ["exec_command", "shell_command", "shell"].find(n => tools.some(t => t.name === n));
  assert.ok(name, "Missing shell tool.");
  const args = name === "exec_command" ? { cmd: command, max_output_tokens: 12000 } :
    { command: name === "shell_command" ? command : ["/bin/sh", "-c", command] };
  return { type: "function_call", name, arguments: JSON.stringify(args) };
}

function send(response, i, item) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const event = (type, fields) => response.write("event: " + type + "\ndata: " +
    JSON.stringify({ type, ...fields }) + "\n\n");
  const id = "resp_" + i;
  const initial = item.type === "function_call" ? { arguments: "" } : { content: [] };
  event("response.created", { response: { id, status: "in_progress", output: [] } });
  event("response.output_item.added", { item: { ...item, ...initial }, output_index: 0 });
  event("response.output_item.done", { item, output_index: 0 });
  event("response.completed", { response: { id, status: "completed", output: [item] } });
  response.end();
}

export async function withProvider({ root, arm, settings, command, before, after, target, control }, runHost) {
  const home = join(root, arm);
  const dir = join(home, "plugins/cache/personal/nix-ir-local", version);
  await mkdir(home, { mode: 0o700 });
  const config = await readFile(join(codexHome, "config.toml"), "utf8");
  const blocks = config.split(/(?=^\[)/m).filter(s => s.startsWith('[plugins."nix-ir-local@personal"]') ||
    s.startsWith('[hooks.state."nix-ir-local@personal:hooks/hooks.json:'));
  assert.equal(blocks.length, 4, "Review NIX-IR Local in Codex first.");
  await writeFile(join(home, "config.toml"), blocks.join("\n"), { mode: 0o600, flag: "wx" });
  await cp(cacheDir, dir, { recursive: true });
  const targetPath = join(root, "workspace", target);
  const reads = [];
  const expected = control ? 2 : 3;
  let requests = 0, failure;
  const listener = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/responses");
      assert.equal(req.method, "POST");
      let body = "";
      for await (const bytes of req.setEncoding("utf8")) {
        body += bytes;
        assert.ok(body.length < 2_000_000);
      }
      const { tools, input } = JSON.parse(body);
      const i = ++requests;
      assert.ok(i <= expected);
      if (i > 1) {
        const result = input.find(x => x.type === "function_call_output" && x.call_id === "call_" + (i - 1));
        assert.equal(typeof result?.output, "string");
        reads.push(result.output);
      }
      // The offline provider has no edit tool. Change the fixture from
      // this harness only after the first read reached the next request.
      if (i === 2) {
        assert.ok(reads[0].includes(before["catalog.ts"]), "First tool output was incomplete.");
        assert.ok(await readFile(targetPath, "utf8") === before[target]);
        await writeFile(targetPath, after[target]);
      }
      const item = i === expected
        ? { id: "msg_" + i, type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }
        : { id: "fc_" + i, call_id: "call_" + i, ...shell(tools, command) };
      send(res, i, item);
    } catch (err) {
      failure ??= err;
      res.writeHead(400).end();
    }
  });
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root, CODEX_HOME: home,
    NIX_IR_HOME: settings, NIX_IR_LOCAL_ONLY: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    NO_PROXY: "127.0.0.1", ALL_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9" };
  const provider = "nix_ir_loopback";
  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const url = "http://127.0.0.1:" + listener.address().port + "/v1";
    return await runHost({ dir, env, options: { model: "nix-ir-offline", modelProvider: provider,
      allowProviderModelFallback: false },
      args: ["--disable", "api_key_model_discovery", "--disable", "remote_plugin",
        "-c", 'model_provider="' + provider + '"', "-c", "model_providers." + provider + '={ name="Loopback", ' +
        'base_url="' + url + '", wire_api="responses", request_max_retries=0, stream_max_retries=0 }'],
      verify(feedback) {
        assert.equal(requests, expected);
        assert.equal(reads.length, control ? 1 : 2);
        if (!control) {
          if (feedback.length) assert.ok(reads[1] === feedback[0], "Feedback was not forwarded intact.");
          else assert.ok(reads[1].includes(after["catalog.ts"]), "Second tool output was incomplete.");
        }
        return { localRequests: requests, wireVerified: true, editSource: "fixture" };
      },
    });
  } catch (error) {
    throw failure ?? error;
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
}
