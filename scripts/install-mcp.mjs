import assert from "node:assert/strict";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { cacheDir, codexHome } from "./installed-hooks.mjs";

// Codex may add host metadata after reading mcp.json. Validate it separately
// from the launch environment and keep the smoke test out of live plugin data.
export function checkedMcpRuntime({ enabled, transport }) {
  assert.ok(enabled === true && transport?.type === "stdio", "Expected an enabled stdio MCP server.");
  const { command, cwd, args, env_vars: inherited } = transport;
  assert.ok(typeof cwd === "string" && isAbsolute(cwd) && resolve(cwd) === resolve(cacheDir),
    "Unexpected MCP plugin location.");
  assert.ok(Array.isArray(args) && args.length === 1 && args[0] === "./server.cjs", "Unexpected MCP arguments.");
  const env = transport.env ?? {};
  assert.ok(typeof env === "object" && !Array.isArray(env) &&
    (inherited == null || (Array.isArray(inherited) && inherited.length === 0)), "Unexpected MCP environment.");

  if (command === process.execPath) {
    assert.ok(Object.keys(env).length === 0, "Unexpected MCP environment.");
    return { command, cwd, args, env: {} };
  }
  const path = dirname(process.execPath) + ":/usr/bin:/bin";
  assert.ok(command === "node" && env.PATH === path, "Unexpected MCP runtime. Use the same Node executable as installation.");
  const { PATH, PLUGIN_ROOT, PLUGIN_DATA, ...other } = env;
  assert.ok(Object.keys(other).length === 0, "Unexpected MCP environment.");
  if (PLUGIN_ROOT !== undefined || PLUGIN_DATA !== undefined) {
    const id = typeof PLUGIN_DATA === "string" ? basename(PLUGIN_DATA) : "";
    assert.ok(PLUGIN_ROOT === cacheDir && /^[a-f0-9]{64}$/.test(id) &&
      PLUGIN_DATA === join(codexHome, "plugins/data/agent-plugins", id), "Unexpected MCP plugin metadata.");
  }
  return { command, cwd, args, env: { PATH } };
}
