// Optional transport check. No live credentials, no real model, no edits.
// Capture only booleans, never persist a request or any profile data.
import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { cacheDir, codexHome, version } from "./installed-hooks.mjs";

function respond(res, index, text) {
  const id = "resp_" + index;
  const message = { id: "msg_" + index, type: "message", role: "assistant" };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const event = (type, fields) => res.write("event: " + type + "\ndata: " +
    JSON.stringify({ type, ...fields }) + "\n\n");
  event("response.created", { response: { id, status: "in_progress", output: [] } });
  event("response.output_item.added", { item: { ...message, content: [] }, output_index: 0 });
  event("response.output_item.done", {
    item: { ...message, content: [{ type: "output_text", text }] }, output_index: 0,
  });
  event("response.completed", { response: { id, status: "completed", output: [message] } });
  res.end();
}

export async function loopbackPair({ root, arm, settings, sample, containsEvidence }, run) {
  const home = join(root, arm);
  const dir = join(home, "plugins/cache/personal/nix-ir-local", version);
  await mkdir(home, { mode: 0o700 });
  const config = await readFile(join(codexHome, "config.toml"), "utf8");
  const blocks = config.split(/(?=^\[)/m).filter(s => s.startsWith('[plugins."nix-ir-local@personal"]') ||
    s.startsWith('[hooks.state."nix-ir-local@personal:hooks/hooks.json:'));
  assert.equal(blocks.length, 4, "Review NIX-IR Local in Codex first.");
  await writeFile(join(home, "config.toml"), blocks.join("\n"), { mode: 0o600, flag: "wx" });
  await cp(cacheDir, dir, { recursive: true });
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
      const { input } = JSON.parse(body);
      const i = requests++;
      assert.ok(i < sample.prompts.length);
      const texts = input.flatMap(m => Array.isArray(m.content) ? m.content.map(c => c.text ?? "") : []);
      assert.ok(texts.some(text => text.includes(sample.prompts[i])), "Prompt missing on wire.");
      const edit = i === sample.prompts.length - 1;
      assert.equal(containsEvidence(texts.join("\n")), edit && arm === "optimized" && !!sample.hidden.length,
        "Expected the targeted source to reach only the intended request.");
      respond(res, i, edit ? "OK" : "READY");
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root, CODEX_HOME: home,
    NIX_IR_HOME: settings, NIX_IR_LOCAL_ONLY: "1", NIX_IR_V3: arm === "optimized" ? "1" : "0",
    NO_PROXY: "127.0.0.1", ALL_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9" };
  const provider = "nix_ir_loopback";
  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const url = "http://127.0.0.1:" + listener.address().port + "/v1";
    const result = await run({ dir, env, options: { model: "nix-ir-offline", modelProvider: provider,
      allowProviderModelFallback: false },
      args: ["--disable", "api_key_model_discovery", "--disable", "remote_plugin",
        "-c", 'model_provider="' + provider + '"', "-c", "model_providers." + provider + '={ name="Loopback", ' +
        'base_url="' + url + '", wire_api="responses", request_max_retries=0, stream_max_retries=0 }'] });
    assert.equal(requests, sample.prompts.length);
    return { ...result, localRequests: requests, wireVerified: true };
  } catch (error) {
    throw failure ?? error;
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
}
