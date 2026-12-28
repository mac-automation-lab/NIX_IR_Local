import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkedMcpRuntime } from "./install-mcp.mjs";
import { cacheDir, codexHome } from "./installed-hooks.mjs";

const PATH = dirname(process.execPath) + ":/usr/bin:/bin";
const metadata = {
  PLUGIN_ROOT: cacheDir,
  PLUGIN_DATA: join(codexHome, "plugins/data/agent-plugins", "a".repeat(64)),
};
const portable = { type: "stdio", cwd: cacheDir, args: ["./server.cjs"], command: "node", env: { PATH } };
const check = changes => checkedMcpRuntime({ enabled: true, transport: { ...portable, ...changes } });

test("legacy absolute Node and portable PATH-only launches still work", () => {
  assert.equal(check({ cwd: cacheDir + "/./", command: process.execPath, env: null }).command, process.execPath);
  assert.deepEqual(check({}).env, { PATH });
});

test("desktop host metadata is checked but not forwarded to the smoke test", () => {
  const verified = check({ env: { ...metadata, PATH }, env_vars: [] });
  assert.deepEqual(verified, { cwd: cacheDir, args: ["./server.cjs"], command: "node", env: { PATH } });
});

test("rejects foreign, unpaired or malformed host paths", () => {
  for (const data of [
    { PLUGIN_ROOT: cacheDir }, { PLUGIN_DATA: metadata.PLUGIN_DATA },
    { ...metadata, PLUGIN_ROOT: cacheDir + "-other" },
    { ...metadata, PLUGIN_DATA: metadata.PLUGIN_DATA + "/../" + "b".repeat(64) },
    { ...metadata, PLUGIN_DATA: join(codexHome, "other", "b".repeat(64)) },
    { ...metadata, PLUGIN_DATA: metadata.PLUGIN_DATA.slice(0, -1) },
    { ...metadata, PLUGIN_DATA: null },
  ]) assert.throws(() => check({ env: { PATH, ...data } }), /metadata/);
});

test("rejects command, environment, server, cwd and protocol overrides", () => {
  for (const overrides of [
    { command: "other-node" }, { command: process.execPath }, { cwd: cacheDir + "-other" },
    { args: ["./server.cjs", "--extra"] }, { type: "http" }, { env: [] },
    { env: { ...metadata, PATH: "/tmp:" + PATH } }, { env: { ...metadata } },
    { env: { ...metadata, PATH, NODE_OPTIONS: "--version" } }, { env_vars: ["NODE_OPTIONS"] },
  ]) assert.throws(() => check(overrides));
  assert.throws(() => checkedMcpRuntime({ enabled: false, transport: portable }));
});
