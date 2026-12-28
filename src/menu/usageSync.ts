import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { compressionEnabled, optimizationEnabled, v3Enabled } from "../auto/bindings.js";
import { inScope } from "../optimize/resultRoute.js";
import { usageDirectory, active, noteHookHealth, pendingUsage, Project, projectDigest, turnKey } from "../optimize/project.js";
import {
  childUsage, envelope, Reader, scan, sum, tailLimit, trusted, uuid, withRollout,
  type Model, type ParentTurn,
} from "../optimize/usage.js";

function payload(line: Buffer) {
  try { return JSON.parse(line.toString("utf8")).payload; }
  catch { return; }
}

type Pending = Awaited<ReturnType<typeof pendingUsage>>;
type Completion = { key: string; cwd: string; parent: ParentTurn; model: Model };
type Trigger = "composer" | "resume_interrupted_task";

// Collect every eligible completion in a burst, including the one preceding
// an in-flight turn. Never infer a project from the active window or file name.
class Completions extends Reader {
  readonly found: Completion[] = [];
  readonly checks: { key: string; cwd: string; at: number; trigger: Trigger }[] = [];
  private context?: { key: string; cwd?: string; conflict?: boolean; trigger?: Trigger };

  constructor(private session: string, private pending: Pending) { super(session); }

  override accept(line: Buffer, oversized: boolean) {
    const prefix = line.subarray(0, 512).toString("utf8");
    if (this.context && /^\s*\{[^{}]*"type"\s*:\s*"turn_context"/u.test(prefix)) {
      const p = !oversized && payload(line);
      // A refreshed context can reveal plan mode even when the start omitted it.
      if (p?.collaboration_mode?.mode === "plan") this.context.trigger = undefined;
      if (!p || p.turn_id !== this.lastStarted || typeof p.cwd !== "string" ||
          !isAbsolute(p.cwd) || p.cwd.length > 4096 || /[\p{Cc}]/u.test(p.cwd) ||
          (this.context.cwd && this.context.cwd !== p.cwd) ||
          p.disabled_plugin_ids?.includes("nix-ir-local@personal")) this.context.conflict = true;
      else this.context.cwd = p.cwd;
      return;
    }
    const event = envelope.exec(prefix)?.[2];
    // The shared reader can extract counters from oversized historical rows.
    // Never let a torn start/end with an intact ID authorize a new write.
    if (event === "task_started" || event === "task_complete") {
      const p = !oversized && payload(line);
      if (!p || p.type !== event || typeof p.turn_id !== "string" ||
          (event === "task_complete" && this.lastStarted !== p.turn_id)) {
        this.context = undefined;
        return;
      }
    }
    super.accept(line, oversized);
    if (event === "task_started") {
      const key = turnKey({ session_id: this.session, turn_id: this.lastStarted });
      const task = payload(line);
      const attribution = task.turn_attribution;
      const trigger = attribution?.turn_id === task.turn_id && task.root_turn_id === task.turn_id &&
        (attribution.turn_trigger === "composer" || attribution.turn_trigger === "resume_interrupted_task") &&
        task.collaboration_mode_kind !== "plan" ? attribution.turn_trigger : undefined;
      this.context = key && (this.pending.has(key) || trigger) ? { key, trigger } : undefined;
    } else if (event === "turn_aborted") this.context = undefined;
    else if (event === "task_complete") {
      const context = this.context;
      this.context = undefined;
      const end = this.completed, started = this.completedStart;
      if (!context?.cwd || context.conflict || !end || !started || started > end.at) return;
      if (context.trigger && end.shell && end.at > Date.now()-14_400_000)
        this.checks.push({ key: context.key, cwd: context.cwd, at: end.at, trigger: context.trigger });
      const receipt = this.pending.get(context.key);
      if (!receipt) return;
      const usage = this.result();
      if (end.at < receipt.since || end.at > receipt.expires ||
          usage?.source !== "thread_token_usage" || !usage.lastCompleted) return;
      this.found.push({ key: context.key, cwd: context.cwd, parent: { ...end, started },
        model: { ...usage.lastCompleted, at: end.at, ...(end.responses && { responses: end.responses }) } });
    }
  }
}

async function safeDirectory(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && trusted(info) && await realpath(path) === path;
}

// Resumed conversations keep their original creation directory. Discover only
// canonical date buckets and reject duplicate IDs, links and unsafe owners.
async function candidates(home: string) {
  const files = new Map<string, string | undefined>();
  async function visit(path: string, depth: number) {
    if (!await safeDirectory(path)) return;
    const entries = await readdir(path, { withFileTypes: true });
    for (const e of entries) {
      if (depth < 3) {
        if (e.isDirectory() && (depth ? /^\d{2}$/ : /^\d{4}$/).test(e.name))
          await visit(join(path, e.name), depth + 1);
        continue;
      }
      const m = /^rollout-(\d{4}-\d\d-\d\d)T\d\d-\d\d-\d\d-([a-f0-9-]{36})\.jsonl$/i.exec(e.name);
      if (!m || !uuid.test(m[2]) || !path.endsWith("/" + m[1].replaceAll("-", "/"))) continue;
      const id = m[2].toLowerCase();
      files.set(id, files.has(id) || !e.isFile() ? undefined : join(path, e.name));
    }
  }
  if (isAbsolute(home) && await safeDirectory(home)) await visit(join(home, "sessions"), 0);
  return files;
}

async function primary(file: FileHandle, size: number, session: string) {
  const head = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
  const { bytesRead } = await file.read(head, 0, head.length, 0);
  const end = head.subarray(0, bytesRead).indexOf(10);
  if (end < 0) return false;
  const { type, payload: p } = JSON.parse(head.subarray(0, end).toString("utf8"));
  return type === "session_meta" && p?.id === session && p.session_id === session &&
    !p.agent_id && !p.parent_thread_id && !p.source?.subagent && p.thread_source !== "subagent";
}

// Only reparse the bounded native window when a new complete line could
// close a task. Never keep an unfinished line or prompt in the cursor.
async function additions(file: FileHandle, size: number, offset: number) {
  const block = Buffer.allocUnsafe(128 * 1024);
  let cursor = Math.max(offset, size - tailLimit), marker = false;
  let start = cursor;
  while (start < size) {
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - start), start);
    if (!bytesRead) throw Error("Short read");
    const data = block.subarray(0, bytesRead);
    marker ||= data.includes('"task_complete"');
    const nl = data.lastIndexOf(10);
    if (nl >= 0) cursor = start + nl + 1;
    start += bytesRead;
    if (start < size && bytesRead > 16) start -= 16;
  }
  return { cursor, marker };
}

type Cursor = { inode: number; size: number; modified: number; cursor: number };
export class UsageSync {
  private cursors = new Map<string, Cursor>();
  private known = new Set<string>();
  constructor(private root: string, private home: string, private stopped = () => false) {
    if (isAbsolute(home)) this.home = resolve(home);
  }

  private async settle(session: string, reader: Completions, pending: Pending) {
    let changed = false, retry = false;
    // A missing or unreadable health indicator must not block accounting.
    for (const {key,cwd,at,trigger} of reader.checks.slice(-48).reverse()) {
      if (this.stopped()) break;
      const binding = await active(this.root,cwd).catch(() => undefined);
      if (binding && await inScope(this.root,binding,cwd).catch(() => false)) {
        const updated = await noteHookHealth(this.root,binding,key,at,trigger).catch(() => false);
        changed ||= updated;
      }
    }
    for (const { key, cwd, parent, model } of reader.found) {
      const receipt = pending.get(key);
      if (!receipt) continue;
      if (this.stopped()) break;
      if (model.at > Date.now()) { retry = true; continue; }
      const binding = await active(this.root, cwd).catch(() => { retry = true; });
      if (!binding || projectDigest(binding) !== receipt.profile) continue;
      const children = await childUsage(this.home, session, parent, reader.responses, performance.now() + 1500);
      if (children) {
        const total = sum(model, children);
        if (!total) continue;
        Object.assign(model, total, { children,
          responses: model.responses && children.responses && model.responses + children.responses });
      }
      if (!await v3Enabled(this.root) || !isDeepStrictEqual(binding, await active(this.root, cwd))) continue;
      if (this.stopped()) break;
      await new Project(this.root, binding).rememberModel(key, model, parent.shell);
      pending.delete(key);
      changed = true;
    }
    return { changed, retry };
  }

  async reconcile() {
    if (!await compressionEnabled(this.root) || !await optimizationEnabled(this.root) ||
        !await v3Enabled(this.root)) {
      this.cursors.clear();
      this.known.clear();
      return false;
    }
    const pending = await pendingUsage(this.root);
    let since = Infinity, added = Infinity, changed = false;
    const known = new Set(pending.keys());
    for (const [key, p] of pending) {
      // On launch recover still-retained receipts by completion time. Old
      // aborted turns must not cause ongoing reads of unrelated sessions.
      if (this.known.has(key) && p.expires + 60_000 < Date.now()) {
        pending.delete(key);
        continue;
      }
      since = Math.min(since, p.since);
      if (!this.known.has(key)) added = Math.min(added, p.since);
    }
    this.known = known;
    // Monitor recent completions even when a skipped input hook left no
    // pending receipt. Existing cursors avoid rescanning unchanged sessions.
    since = Math.min(since, Date.now()-14_400_000);
    const files = await candidates(this.home);
    for (const id of this.cursors.keys()) if (!files.get(id)) this.cursors.delete(id);
    for (const [session, path] of files) {
      if (this.stopped()) break;
      if (!path) continue;
      const st = await lstat(path).catch(() => undefined);
      if (!st || st.mtimeMs + 1000 < since) continue;
      const old = this.cursors.get(session);
      const resume = old && old.inode === st.ino && old.size <= st.size && old.modified + 1000 < added;
      if (resume && old.size === st.size && old.modified === st.mtimeMs) continue;
      const offset = resume && old.size < st.size ? old.cursor : 0;
      const read = await withRollout(path, performance.now() + 1500, async (file, size, deadline) => {
        if (size !== st.size || (await file.stat()).ino !== st.ino) return;
        if (!await primary(file, size, session)) return { cursor: 0 };
        const { cursor, marker } = await additions(file, size, offset);
        if (!marker) return { cursor };
        const reader = new Completions(session, pending);
        if (await scan(file, size, deadline, reader) && (await file.stat()).size === size) return { cursor, reader };
      });
      if (!read) { this.cursors.delete(session); continue; }
      try {
        if (read.reader) {
          const result = await this.settle(session, read.reader, pending);
          changed ||= result.changed;
          if (result.retry) { this.cursors.delete(session); continue; }
        }
        this.cursors.set(session, { inode: st.ino, size: st.size, modified: st.mtimeMs, cursor: read.cursor });
      } catch { this.cursors.delete(session); } // retry transient conflicts on the next pass
    }
    return changed;
  }
}

// One serialized queue for the whole application. Recover missed notifications
// after wake, a directory appearing late, or a filesystem watcher restart.
export function watchUsage(root: string, home: string, update: () => void) {
  const service = new UsageSync(root, home, () => stopped);
  const watchers = new Map<string, FSWatcher>();
  let busy = false, again = false, stopped = false, timer: NodeJS.Timeout | undefined;
  function schedule() {
    if (stopped || timer) return;
    timer = setTimeout(run, 300);
  }
  async function run() {
    timer = undefined;
    if (stopped) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      for (const path of [join(home, "sessions"), await usageDirectory(root), join(root, ".bindings")]) {
        if (watchers.has(path) || !await safeDirectory(path) || stopped) continue;
        try {
          const watcher = watch(path, { recursive: path === join(home, "sessions") }, schedule);
          watchers.set(path, watcher);
          watcher.on("error", () => { watcher.close(); watchers.delete(path); });
        } catch { /* The periodic pass also works without file events. */ }
      }
      if (!stopped && await service.reconcile() && !stopped) update();
    } catch { /* Never emit file names, conversation data or errors to the menu pipe. */ }
    finally {
      busy = false;
      if (again) { again = false; schedule(); }
    }
  }
  const fallback = setInterval(schedule, 20_000);
  void run();
  return () => {
    stopped = true;
    clearInterval(fallback);
    clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
  };
}
