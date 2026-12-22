import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const live = process.argv.includes("--live");
if (live && process.env.NIX_IR_LOCAL_ONLY === "1") throw Error("Local-only mode prevents live verification.");
const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const original = "혹시 가능하시다면 삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.";
const temp = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-submit-")));
const cwd = join(temp, "workspace");
const home = join(temp, "settings");
const env = { ...process.env, NIX_IR_HOME: home, NIX_IR_CHILD: "" };
if (!live) env.NIX_IR_LOCAL_ONLY = "1";

// Resolve the same plugin that the tested host will use. Never modify trust.
async function installed() {
  const child = spawn("codex", ["app-server"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill(), 15000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  try {
    send("initialize", { clientInfo: { name: "nix_ir_submit", version }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      const msg = JSON.parse(line);
      if (msg.error) throw Error("Codex hook discovery failed.");
      if (msg.id === 1) {
        send("initialized", {});
        send("hooks/list", { cwds: [cwd] }, 2);
      } else if (msg.id === 2) {
        const matches = msg.result?.data[0]?.hooks.filter(h =>
          h.enabled && h.pluginId?.startsWith("nix-ir-local@") && h.eventName === "userPromptSubmit");
        assert.equal(matches?.length, 1, "Enable one NIX-IR Local hook in Codex.");
        assert.equal(matches[0].trustStatus, "trusted", "Review NIX-IR Local in Codex /hooks first.");
        return dirname(dirname(matches[0].sourcePath));
      }
    }
    throw Error("No hooks/list response from Codex.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

function run(command, args, input) {
  try {
    return execFileSync(command, args, {
      cwd, env, input, encoding: "utf8", timeout: 130000, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw Error(command === "codex" ? "Codex did not complete the verification turn." : "NIX-IR Local command failed.");
  }
}

function verifyLive(text) {
  const model = env.NIX_IR_MODEL;
  const output = run("codex", ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
    "--disable", "shell_tool", "-c", 'web_search="disabled"',
    ...(model && model !== "codex-default" ? ["--model", model] : []), "--json", "-"], text);
  const events = output.trim().split("\n").map(line => JSON.parse(line));
  const turns = events.filter(event => event.type === "turn.completed");
  assert.equal(turns.length, 1, "Expected a single completed host turn.");
  const { input_tokens: input, output_tokens: outputTokens } = turns[0].usage;
  assert.ok(input > 0 && outputTokens > 0, "The host must answer in its own turn.");
  const answer = events.findLast(e => e.type === "item.completed" && e.item?.type === "agent_message");
  assert.ok(/(?<!\d)180(?!\d)/u.test(answer?.item.text ?? ""), "Expected 180 in the model answer.");
  return { trusted: true, answerVerified: true, usage: { input, output: outputTokens } };
}

try {
  await mkdir(cwd, { mode: 0o700 });
  const plugin = live ? await installed() : fileURLToPath(new URL("../dist/plugins/nix-ir-local/", import.meta.url));
  const manifest = JSON.parse(await readFile(join(plugin, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "nix-ir-local");
  assert.equal(manifest.version, version, "Install the matching NIX-IR Local build.");
  const auto = (args, input) => run(process.execPath, [join(plugin, "auto.cjs"), ...args], input);
  for (const mode of ["all", "compression", "composer", "optimize"]) {
    assert.equal(JSON.parse(auto([mode, "on"]))[mode], true);
  }
  const { kind, text, before, after } = JSON.parse(auto(["inline", "--preview"], original));
  assert.ok(kind === "inline" && text !== original && after > 0 && after < before);

  // Simulate only the Swift ticket. The live receipt must come from the host.
  const dir = join(home, ".composer");
  await mkdir(dir, { mode: 0o700 });
  const id = randomUUID();
  const issued = Date.now();
  await writeFile(join(dir, "ticket.json"), JSON.stringify({ id, issued }), { mode: 0o600, flag: "wx" });
  const receipt = body => id + "." + createHash("sha256").update(id + "\n" + body).digest("hex") + ".ack";
  let result;
  if (live) result = verifyLive(text);
  else {
    const event = { hook_event_name: "UserPromptSubmit", cwd, prompt: text, permission_mode: "default" };
    assert.equal(auto(["hook"], JSON.stringify(event)), "", "The hook must pass through without adding context.");
  }
  const files = await readdir(dir);
  assert.ok(!files.includes(receipt(original)), "An unexpected receipt matched the original.");
  assert.ok(files.includes(receipt(text)), "Missing exact compressed-text receipt.");
  const path = join(dir, receipt(text));
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600);
  const ack = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(Object.keys(ack).sort(), ["at", "id"]);
  assert.ok(ack.id === id && Number.isSafeInteger(ack.at) && ack.at >= issued && ack.at - issued <= 15000);
  console.log(JSON.stringify({ mode: live ? "live" : "offline", version, before, after,
    compressedMatch: true, originalMatch: false, receiptMs: ack.at - issued, ...result }));
} finally {
  await rm(temp, { recursive: true, force: true });
}
