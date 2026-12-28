import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EDIT_TEXT, TODO } from "../benchmark/fixtures.js";

function rpc(id: number | string | undefined, method: string, params?: object) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
}

function call(id: number | undefined, name: string, args: object) {
  return rpc(id, "tools/call", { name, arguments: args });
}

const initialize = rpc(0, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "nix-ir-test", version: "1.0.0" },
}) + rpc(undefined, "notifications/initialized");

async function exchange(...chunks: (string | Buffer)[]) {
  const root = await mkdtemp(join(tmpdir(), "nix-ir-stdio-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/stdio.ts"], {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, NIX_IR_HOME: root, NIX_IR_AUTO_LEARN: "0" },
    timeout: 4500,
  });
  try {
    let output = "";
    let diagnostics = "";
    let writeFailure: Error | undefined;
    child.stdin.on("error", error => { writeFailure = error; });
    child.stdout.setEncoding("utf8").on("data", text => { output += text; });
    child.stderr.setEncoding("utf8").on("data", text => { diagnostics += text; });
    const closed = once(child, "close");
    for (const chunk of chunks) child.stdin.write(chunk);
    child.stdin.end();
    const [code] = await closed;
    expect(code, diagnostics).toBe(0);
    expect(writeFailure).toBeUndefined();
    expect(diagnostics).not.toContain("sample@example.com");
    return output.trimEnd().split("\n").map(line => JSON.parse(line));
  } finally {
    if (child.exitCode === null) child.kill();
    await rm(root, { recursive: true, force: true });
  }
}

describe("local MCP stdio", () => {
  it("handles the legacy handshake, tool discovery, updates and conflicts in order", async () => {
    const create = { project: "todo", format: "ir", json: JSON.stringify(TODO) };
    const request = { project: "todo", rev: 1, text: EDIT_TEXT };
    const [init, list, first, changed, stale, read] = await exchange(
      initialize,
      rpc("catalog", "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } }),
      call(undefined, "nix_create", create),
      call(1, "nix_create", create),
      call(2, "nix_request", request),
      call(3, "nix_request", request),
      call(4, "nix_read", { project: "todo", format: "ir" }),
    );
    expect(init).toMatchObject({
      jsonrpc: "2.0", id: 0,
      result: {
        protocolVersion: "2025-06-18", capabilities: { tools: {} },
        serverInfo: { name: "nix-ir-local", version: "3.28.0" },
      },
    });
    expect(list.id).toBe("catalog");
    expect(init.result).not.toHaveProperty("resultType");
    expect(list.result).not.toHaveProperty("resultType");
    expect(list.result).not.toHaveProperty("ttlMs");
    expect(first.result).not.toHaveProperty("resultType");
    expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "nix_apply", "nix_convert", "nix_create", "nix_read", "nix_request",
    ]);
    expect(JSON.parse(first.result.content[0].text).rev).toBe(1);
    expect(JSON.parse(changed.result.content[0].text)).toEqual({
      rev: 2, changes: [{ target: "listTodos", set: { lim: 10 } }],
    });
    expect(stale.result.isError).toBe(true);
    expect(JSON.parse(stale.result.content[0].text).code).toBe("REV_CONFLICT");
    expect(JSON.parse(read.result.content[0].text).ir.be[0].lim).toBe(10);
  });

  it("discriminates all modern results, including tool execution failures", async () => {
    const meta = {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "local-client", version: "1.0.0" },
      },
    };
    const request = { ...meta, name: "nix_convert" };
    const json = '{"be":[{"op":"get","tbl":"todos","lim":20}]}';
    const replies = await exchange(
      rpc(1, "server/discover"),
      rpc(2, "tools/list", meta),
      rpc(3, "tools/call", { ...request, arguments: { mode: "decode", json } }),
      rpc(4, "tools/call", { ...request, arguments: { mode: "decode", json: "{" } }),
      rpc(5, "ping", meta),
    );
    expect(replies).toHaveLength(5);
    for (const reply of replies) {
      expect(reply.result).toMatchObject({
        resultType: "complete",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "nix-ir-local", version: "3.28.0" } },
      });
    }
    const [discovery, list, answer, rejected] = replies;
    for (const catalog of [discovery, list]) {
      expect(catalog.result).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });
    }
    expect(answer.result).not.toHaveProperty("ttlMs");
    expect(discovery.result.capabilities).toEqual({ tools: {} });
    expect(list.result.tools).toContainEqual(expect.objectContaining({ name: "nix_convert" }));
    expect(JSON.parse(answer.result.content[0].text).spec.be[0]).toEqual({
      operation: "get", table: "todos", limit: 20, auth: true,
    });
    expect(rejected.result.isError).toBe(true);
    expect(JSON.parse(rejected.result.content[0].text).code).toBe("INVALID_JSON");
  });

  it("handles stateless discovery and resynchronizes after broken UTF-8 or an oversized frame", async () => {
    const versionKey = "io.modelcontextprotocol/protocolVersion";
    const meta = { _meta: { [versionKey]: "2026-07-28" } };
    const convert = Buffer.from(call(5, "nix_convert", { mode: "terms", json: '["조회","목록"]' }));
    const split = convert.indexOf("조회") + 1;
    const results = await exchange(
      rpc(1, "server/discover", meta),
      rpc(2, "tools/list", { _meta: { [versionKey]: "2099-01-01" } }),
      Buffer.from([0xff, 10]),
      "{" + " ".repeat(2 * 1024 * 1024) + "\n",
      rpc(3, "unknownMethod"),
      call(4, "unknownTool", {}),
      convert.subarray(0, split), convert.subarray(split),
      call(6, "nix_request", { project: "todo", rev: 0, text: "sample@example.com" }),
      rpc(7, "ping").replace("\n", "\r\n"),
    );
    expect(results).toHaveLength(9);
    expect(results[0].result.supportedVersions).toContain("2026-07-28");
    expect(results.slice(1, 6).map(item => item.error.code)).toEqual([-32022, -32700, -32600, -32601, -32602]);
    expect(JSON.parse(results[6].result.content[0].text)).toEqual({ terms: ["get", "lst"] });
    expect(results[7].result.isError).toBe(true);
    expect(JSON.stringify(results)).not.toContain("sample@example.com");
    expect(results[8]).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });
});

it("keeps the V3.19 discovery bytes stable across hook-only changes", async () => {
  const { tools } = await import("../host/tools.js");
  // Updating the public tool contract requires reviewing prefix stability.
  expect(createHash("sha256").update(JSON.stringify(tools)).digest("hex"))
    .toBe("8fa2ae554a977559c92281ab1bf2ab8e96f0b00d38db770b898cd600219bdbf4");
});
