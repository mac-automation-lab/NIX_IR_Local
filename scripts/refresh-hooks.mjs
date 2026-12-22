// The shared daemon cannot see desktop sessions hosted by a separate stdio
// process. Never load/resume a thread, read messages, or grant hook trust.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import WebSocket from "ws";

const home = process.env.CODEX_HOME || join(homedir(), ".codex");
const thread = process.env.CODEX_THREAD_ID;
const config = join(home, "config.toml");
const cache = join(home, "plugins/cache/personal/nix-ir-local");
const events = ["postToolUse", "sessionStart", "userPromptSubmit"];
const args = process.argv.slice(2);
const apply = args.length === 1 && args[0] === "--apply";
const report = {
  scope: "daemon-only", desktopStdioCovered: false, mode: apply ? "apply" : "check",
  reloadScope: "all-loaded-user-config", policyParityVerified: false,
  currentThreadLoaded: false, currentThreadCovered: false,
  projects: null, staleBefore: null, previousVersion: null, missingHooks: null,
  loaded: null, stale: null, requested: false, reloaded: false,
};

class Refused extends Error {}
function requireSafe(ok, code) {
  if (!ok) throw new Refused(code);
}

async function owned(path, type, mask = 0o022) {
  const info = await lstat(path);
  requireSafe(info[type]() && info.uid === process.getuid() && !(info.mode & mask), "unsafe-location");
  if (type === "isFile") requireSafe(info.nlink === 1 && info.size > 0, "unsafe-file");
  return info;
}

async function smallFile(path) {
  const initial = await owned(path, "isFile");
  requireSafe(initial.size <= 1024 * 1024, "file-limit");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const unchanged = info => ["dev", "ino", "size", "ctimeMs", "mode", "nlink", "uid"].every(k => initial[k] === info[k]);
    requireSafe(unchanged(await fd.stat()), "changed-file");
    const bytes = Buffer.alloc(initial.size);
    requireSafe((await fd.read(bytes, 0, bytes.length, 0)).bytesRead === bytes.length && unchanged(await fd.stat()), "changed-file");
    return bytes;
  } finally {
    await fd.close();
  }
}

async function installation(version) {
  let dir = home;
  for (const component of ["plugins", "cache", "personal", "nix-ir-local", version, "hooks"]) {
    dir = join(dir, component);
    await owned(dir, "isDirectory");
  }
  const installed = JSON.parse(await smallFile(join(dirname(dir), "plugin.json")));
  requireSafe(installed.name === "nix-ir-local" && installed.version === version, "version-mismatch");
  await owned(join(dirname(dir), "auto.cjs"), "isFile");
  await owned(join(dir, "hooks.json"), "isFile");
  return join(dir, "hooks.json");
}

async function endpoint() {
  requireSafe(isAbsolute(home) && await realpath(home) === home, "unsafe-home");
  await owned(home, "isDirectory");
  const control = join(home, "app-server-control");
  await owned(control, "isDirectory");
  const entry = join(control, "app-server-control.sock");
  const link = await lstat(entry);
  requireSafe(link.uid === process.getuid() && (link.isSocket() || link.isSymbolicLink()), "unsafe-link");
  // Codex may link to a private per-user socket directory in /private/tmp.
  const socket = await realpath(entry);
  await owned(dirname(socket), "isDirectory", 0o077);
  const info = await owned(socket, "isSocket", 0o077);
  const url = new URL("ws+unix://" + socket + ":/");
  requireSafe(!socket.includes(":") && url.pathname === socket + ":/" && !url.host, "unsafe-socket");
  return { url: url.href, device: info.dev, inode: info.ino };
}

// At most one RPC outstanding. Ignore notifications, never answer requests
// (including approvals), and never echo remote errors or identifiers.
async function connect(url, run) {
  const ws = new WebSocket(url, { handshakeTimeout: 2500, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  let sequence = 0, pending;
  const timer = setTimeout(() => ws.terminate(), 45_000);
  const stop = () => pending?.reject(new Refused("daemon-disconnected"));
  ws.on("close", stop).on("error", stop);
  ws.on("message", (bytes, binary) => {
    try {
      if (binary) throw Error();
      const msg = JSON.parse(bytes);
      if (msg.id == null && typeof msg.method === "string") return;
      if (msg.method || !pending || msg.id !== sequence || msg.error || !msg.result) throw Error();
      pending.resolve(msg.result);
    } catch {
      pending?.reject(new Refused("unexpected-response"));
      ws.terminate();
    }
  });
  async function call(method, params) {
    requireSafe(ws.readyState === WebSocket.OPEN, "daemon-disconnected");
    let timeout;
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        timeout = setTimeout(() => reject(new Refused("rpc-timeout")), 3000);
        ws.send(JSON.stringify({ method, params, id: ++sequence }));
      });
    } finally {
      clearTimeout(timeout);
      pending = undefined;
    }
  }
  try {
    await once(ws, "open");
    return await run(call, () => ws.send(JSON.stringify({ method: "initialized", params: {} })));
  } finally {
    clearTimeout(timer);
    ws.terminate();
  }
}

async function loaded(call) {
  const ids = new Set();
  const cursors = new Set();
  let cursor;
  // A daemon can have multiple pages of loaded projects. Never reload from
  // a partial snapshot, including when the server returns a cursor cycle.
  for (;;) {
    const { data, nextCursor } = await call("thread/loaded/list", { limit: 64, cursor });
    requireSafe(Array.isArray(data) && data.length <= 64, "invalid-thread-list");
    for (const id of data) {
      requireSafe(typeof id === "string" && id.length && id.length <= 128 && !ids.has(id), "invalid-thread-list");
      ids.add(id);
    }
    if (nextCursor === null) return [...ids].sort();
    requireSafe(typeof nextCursor === "string" && nextCursor.length > 0 && !cursors.has(nextCursor), "invalid-thread-list");
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
}

async function list(call, params, sourcePath) {
  const { data } = await call("hooks/list", params);
  requireSafe(Array.isArray(data) && data.length === 1, "ambiguous-environment");
  const { cwd, hooks, warnings, errors } = data[0];
  requireSafe(isAbsolute(cwd) && resolve(cwd) === cwd && (!params.cwds || cwd === params.cwds[0]) &&
    Array.isArray(hooks) && same(warnings, []) && same(errors, []), "ambiguous-hooks");
  const own = [], other = [];
  for (const hook of hooks) {
    requireSafe(hook.environmentId == null, "other-environment");
    if (!hook.pluginId?.startsWith("nix-ir-local@")) {
      other.push(hook);
      continue;
    }
    requireSafe(hook.pluginId === "nix-ir-local@personal" && hook.source === "plugin" && hook.enabled === true &&
      hook.trustStatus === "trusted" && hook.handlerType === "command" && !hook.isManaged &&
      typeof hook.currentHash === "string" && hook.currentHash.length > 0 &&
      events.includes(hook.eventName) && !own.some(h => h.eventName === hook.eventName), "unverified-hook");
    // A trusted older version can be stale. A different marketplace or
    // source cannot be fixed safely by a global reload.
    const version = dirname(dirname(hook.sourcePath)).split("/").pop();
    requireSafe(/^\d+\.\d+\.\d+$/.test(version) &&
      hook.sourcePath === join(cache, version, "hooks/hooks.json"), "unexpected-source");
    own.push(hook);
  }
  if (params.cwds) requireSafe(own.length === 3 && own.every(h => h.sourcePath === sourcePath), "installation-not-ready");
  return { cwd, own, other };
}

// Desktop 0.179 lists hash/contentHash for a directory but only hash on a
// loaded thread. Compare the command hash when that's all the thread exposes.
// Both lists must already pass Codex's own trust and source checks. Never
// discard a content hash when both sides report one.
function equivalent(live, expected) {
  if (live.length !== expected.length) return false;
  return live.every(h => {
    const fresh = expected.find(f => f.eventName === h.eventName);
    if (!fresh) return false;
    if (same(h, fresh)) return true;
    return /^sha256:[0-9a-f]{64}$/u.test(h.currentHash) &&
      /^sha256:[0-9a-f]{64}\/sha256:[0-9a-f]{64}$/u.test(fresh.currentHash) &&
      fresh.currentHash.startsWith(h.currentHash + "/") && same(h, { ...fresh, currentHash: h.currentHash });
  });
}

async function inspect(call, version) {
  const source = await installation(version);
  const ids = await loaded(call);
  const fresh = new Map([[process.cwd(), await list(call, { cwds: [process.cwd()] }, source)]]);
  const threads = new Map(), stale = [];
  for (const threadId of ids) {
    const hooks = await list(call, { threadId }, source);
    const { cwd } = hooks;
    if (!fresh.has(cwd)) fresh.set(cwd, await list(call, { cwds: [cwd] }, source));
    const expected = fresh.get(cwd);
    requireSafe(same(hooks.other, expected.other), "unrelated-hooks-changed");
    if (!equivalent(hooks.own, expected.own)) stale.push(threadId);
    threads.set(threadId, hooks);
  }
  requireSafe(same(ids, await loaded(call)), "threads-changed");
  return { ids, fresh, threads, stale };
}

function summarize(state) {
  report.loaded = state.ids.length;
  report.stale = state.stale.length;
  report.projects = new Set([...state.threads.values()].map(row => row.cwd)).size;
  if (report.staleBefore === null) {
    report.staleBefore = state.stale.length;
    report.missingHooks = state.stale.filter(id => state.threads.get(id).own.length !== events.length).length;
    report.previousVersion = state.stale.filter(id => {
      const { cwd, own } = state.threads.get(id);
      return own.some(h => h.sourcePath !== state.fresh.get(cwd).own[0].sourcePath);
    }).length;
  }
  report.currentThreadLoaded = state.ids.includes(thread);
  report.currentThreadCovered = report.currentThreadLoaded && !state.stale.includes(thread);
}

async function fingerprint() {
  return createHash("sha256").update(await smallFile(config)).digest("hex");
}

async function main() {
  requireSafe(args.length === 0 || apply, "invalid-arguments");
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  requireSafe(/^\d+\.\d+\.\d+$/.test(version), "invalid-version");
  const host = await endpoint();
  return connect(host.url, async (call, initialized) => {
    const hello = await call("initialize", {
      clientInfo: { name: "nix_ir_refresh", version }, capabilities: { experimentalApi: true, requestAttestation: false },
    });
    requireSafe(hello.codexHome === home && same(host, await endpoint()), "wrong-daemon");
    initialized();
    const digest = apply && await fingerprint();
    const before = await inspect(call, version);
    summarize(before);
    if (!before.ids.length) return "no-loaded-threads";
    if (!before.stale.length) return "already-current";
    if (!apply) return "stale";

    // This RPC affects every loaded thread on this daemon. Re-check trust,
    // unrelated hooks, configuration, thread list, and socket immediately.
    requireSafe(same(before, await inspect(call, version)) && same(host, await endpoint()) &&
      digest === await fingerprint(), "preflight-changed");
    report.requested = true;
    const result = await call("config/batchWrite", { edits: [], reloadUserConfig: true });
    requireSafe(result.status === "ok" && result.filePath === config && !result.overriddenMetadata &&
      digest === await fingerprint(), "config-not-verified");
    const after = await inspect(call, version);
    requireSafe(same(before.ids, after.ids) && same(before.fresh, after.fresh) &&
      before.ids.every(id => before.threads.get(id).cwd === after.threads.get(id).cwd), "postflight-changed");
    summarize(after);
    requireSafe(report.stale === 0, "still-stale");
    report.reloaded = true;
    return "reloaded";
  });
}

try {
  report.status = await main();
} catch (error) {
  report.status = error instanceof Refused ? error.message : "daemon-or-installation-unavailable";
  if (report.requested) report.currentThreadCovered = false;
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
