import { VERSION } from "../version.js";
import { once } from "node:events";
import { invokeLocal } from "./local.js";
import { publicError, tools } from "./tools.js";

const serverInfo = { name: "nix-ir-local", version: VERSION };
const capabilities = { tools: {} };
const catalogCache = { ttlMs: 60_000, cacheScope: "private" };
const legacyVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const supportedVersions = ["2026-07-28", ...legacyVersions];
// The largest permitted tool input can take six bytes per JSON-escaped character.
const maxLineBytes = 2 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(id: string | number | null, code: number, message: string, data?: object) {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

async function dispatch(message: unknown) {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return failure(null, -32600, "Invalid request");
  }
  const { id, method, params = {} } = message;
  // Notifications never produce output or invoke a mutating tool.
  if (id === undefined) return;
  if (typeof id !== "string" && (typeof id !== "number" || !Number.isSafeInteger(id))) {
    return failure(null, -32600, "Invalid request");
  }
  if (!isRecord(params)) return failure(id, -32602, "Invalid params");
  const version = isRecord(params._meta) ? params._meta["io.modelcontextprotocol/protocolVersion"] : undefined;
  if (version !== undefined) {
    if (typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(version)) {
      return failure(id, -32602, "Invalid protocol version");
    }
    if (!supportedVersions.includes(version)) {
      return failure(id, -32022, "Unsupported protocol version", { requested: version, supported: supportedVersions });
    }
  }
  // MCP 2026-07-28 distinguishes complete results from requests for more input.
  // Discovery itself can arrive before the client knows the supported versions.
  const modern = method === "server/discover" || version === "2026-07-28";
  const ok = (result: object) => ({
    jsonrpc: "2.0", id,
    result: modern
      ? { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } }
      : result,
  });
  switch (method) {
    case "server/discover":
      return ok({ supportedVersions, capabilities, ...catalogCache });
    case "initialize": {
      const requested = params.protocolVersion;
      if (typeof requested !== "string") return failure(id, -32602, "Missing protocol version");
      const protocolVersion = legacyVersions.includes(requested) ? requested : legacyVersions[0];
      return ok({ protocolVersion, capabilities, serverInfo });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok(modern ? { tools, ...catalogCache } : { tools });
    case "tools/call": {
      const { name, arguments: args = {} } = params;
      if (typeof name !== "string" || !tools.some(tool => tool.name === name) || !isRecord(args)) {
        return failure(id, -32602, "Invalid tool or arguments");
      }
      try {
        const result = await invokeLocal(name, args);
        return ok({ content: [{ type: "text", text: JSON.stringify(result) }] });
      } catch (error) {
        return ok({ isError: true, content: [{ type: "text", text: JSON.stringify(publicError(error)) }] });
      }
    }
    default:
      return failure(id, -32601, "Method not found");
  }
}

async function respond(line: Buffer, oversized: boolean) {
  let response;
  if (oversized) {
    response = failure(null, -32600, "Input too large");
  } else {
    try {
      response = await dispatch(JSON.parse(decoder.decode(line)));
    } catch {
      response = failure(null, -32700, "Parse error");
    }
  }
  if (response && !process.stdout.write(JSON.stringify(response) + "\n")) {
    await once(process.stdout, "drain");
  }
}

async function main() {
  // Frame by bytes before decoding so split UTF-8 characters survive chunk boundaries.
  // Drop an oversized frame through its newline without buffering its remainder.
  const line = Buffer.alloc(maxLineBytes);
  let size = 0;
  let oversized = false;
  for await (const chunk of process.stdin) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (size + end - offset > maxLineBytes) oversized = true;
      if (!oversized) size += chunk.copy(line, size, offset, end);
      if (newline === -1) break;
      await respond(line.subarray(0, size), oversized);
      offset = end + 1;
      size = 0;
      oversized = false;
    }
  }
  if (size || oversized) await respond(line.subarray(0, size), oversized);
}

process.stdout.on("error", error => {
  process.exit(error.code === "EPIPE" ? 0 : 1);
});
main().catch(() => {
  process.exitCode = 1;
});
