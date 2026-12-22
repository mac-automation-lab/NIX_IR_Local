import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const macCLI = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
export const desktopCLI = process.env.CODEX_APP_RUNTIME_CLI_PATH || (existsSync(macCLI) ? macCLI : "codex");
export const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
export const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
export const cacheDir = join(codexHome, "plugins/cache/personal/nix-ir-local", version);

// Use Codex's own trust decision. Never add trust or send a test prompt to an unreviewed hook.
export async function installedHook(directory, codex = "codex") {
  const child = spawn(codex, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
  child.on("error", () => child.stdout.destroy());
  const timer = setTimeout(() => child.kill(), 15000);
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  try {
    send("initialize", {
      clientInfo: { name: "nix_ir_verify", version }, capabilities: { experimentalApi: true },
    }, 1);
    for await (const line of createInterface({ input: child.stdout })) {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        send("initialized", {});
        send("hooks/list", { cwds: [directory] }, 2);
      } else if (msg.id === 2) {
        const row = msg.result?.data?.[0];
        assert.ok(row && !row.errors?.length, "Could not verify the local hooks.");
        const hooks = row.hooks.filter(h => h.pluginId?.startsWith("nix-ir-local@")) ?? [];
        assert.deepEqual(hooks.map(h => h.eventName).sort(), ["postToolUse", "sessionStart", "userPromptSubmit"]);
        assert.ok(hooks.every(h => h.pluginId === "nix-ir-local@personal" &&
          h.sourcePath === join(cacheDir, "hooks/hooks.json")), "Unexpected hook source.");
        if (!hooks.every(h => h.enabled && h.trustStatus === "trusted")) {
          throw Object.assign(Error("Review all three NIX-IR Local hooks in Codex /hooks."), { code: "REVIEW_REQUIRED" });
        }
        return hooks.find(h => h.eventName === "userPromptSubmit");
      }
    }
    throw Error("No hooks/list response from Codex.");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}
