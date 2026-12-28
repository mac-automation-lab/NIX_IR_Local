import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

export interface Counts {
  input: number;
  cached: number;
  output: number;
  total: number;
  uncached: number;
}
// Legacy token_count results retain their original JSON shape.
export type Usage = Counts & { source?: "thread_token_usage"; lastCompleted?: Counts };

const tailLimit = 32 * 1024 * 1024;
const recordLimit = 64 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function trusted(stat: Stats) {
  return stat.uid === process.getuid?.() && !(stat.mode & 0o022);
}

// Check only adjacent date buckets, including timezone boundaries. Duplicate
// names for a thread are ambiguous even if only one is a regular file.
async function rollouts(home: string, date: number, deadline: number) {
  if (!isAbsolute(home)) return;
  const base = resolve(home);
  const root = await lstat(base);
  if (!root.isDirectory() || !trusted(root)) return;
  const sessions = join(await realpath(base), "sessions");
  const found = new Map<string, string | undefined>();
  let budget = 4096;
  for (const offset of [0, -1, 1]) {
    const day = new Date(date + offset * 86_400_000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    let dir = sessions;
    try {
      for (const component of ["", ...day.split("-")]) {
        dir = join(dir, component);
        const stat = await lstat(dir);
        if (!stat.isDirectory() || !trusted(stat)) return;
      }
      const pattern = new RegExp("^rollout-" + day + "T\\d{2}-\\d{2}-\\d{2}-([a-f0-9-]{36})\\.jsonl$", "i");
      for await (const entry of await opendir(dir)) {
        if (--budget < 0 || performance.now() >= deadline) return;
        const id = pattern.exec(entry.name)?.[1].toLowerCase();
        if (!id || !uuid.test(id)) continue;
        found.set(id, found.has(id) || !entry.isFile() ? undefined : join(dir, entry.name));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return found;
}

const creationTime = (id: string) => id[14] === "7"
  ? parseInt(id.replaceAll("-", "").slice(0, 12), 16) : undefined;

function counts(input: number, cached: number, output: number): Counts | undefined {
  const total = input + output;
  if (![input, cached, output, total].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return;
  return { input, cached, output, total, uncached: input - cached };
}

function delta(current: Counts, previous: Counts) {
  return counts(current.input - previous.input, current.cached - previous.cached, current.output - previous.output);
}

function sum(a: Counts, b: Counts) {
  return counts(a.input + b.input, a.cached + b.cached, a.output + b.output);
}

function snapshot(value: unknown) {
  if (!value || typeof value !== "object") throw Error();
  const u = value as Record<string, number>;
  const result = counts(u.input_tokens, u.cached_input_tokens, u.output_tokens);
  if (!result || (u.total_tokens !== undefined && u.total_tokens !== result.total)) throw Error();
  return result;
}

// Match the actual envelope at the start of a line. A quoted token report in a
// prompt or a tool response must never be accepted as a host usage event.
const envelope = /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(compacted|event_msg|token_usage_record)"(?:\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)")?/;
const turnId = /"turn_id"\s*:\s*"([A-Za-z0-9_-]{1,128})"/;
type Completed = { id: string; at: number; responses?: number; shell?: true };
type ParentTurn = Completed & { started: number };
type Child = { thread: string; parent: ParentTurn; seen: Set<string> };
type ChildUsage = Counts & { threads: number; turns: number; responses?: number };
type Model = Counts & { at: number; responses?: number; children?: ChildUsage };

class Reader {
  lastStarted?: string;
  completed?: Completed;
  completedStart?: number;
  readonly childTurns = new Map<string, Counts & { responses?: number }>();
  private native?: Counts;
  private legacy?: Counts;
  private invalidLegacy = false;
  readonly responses = new Set<string>();
  private lastCompleted?: Counts;
  private active?: { id: string; at: number; shell?: true; start?: Counts; turn?: Counts; responses: number; covered: boolean };

  constructor(private readonly sessionId: string, private readonly child?: Child) {}

  private discardLegacy() {
    this.invalidLegacy = true;
    this.legacy = undefined;
    if (!this.native) this.lastCompleted = undefined;
  }

  private record(line: Buffer) {
    const row = JSON.parse(line.toString("utf8"));
    const p = row.payload;
    if (row.type !== "token_usage_record" || !p || typeof p.thread_id !== "string" ||
        typeof p.session_id !== "string") throw Error();
    if (p.thread_id.toLowerCase() !== (this.child?.thread ?? this.sessionId) ||
        p.session_id.toLowerCase() !== this.sessionId) {
      // Unscoped legacy events in a mismatched rollout cannot prove ownership.
      this.discardLegacy();
      return;
    }
    if (this.child) {
      if (this.active?.id !== p.turn_id) return;
      if (p.root_turn_id !== this.child.parent.id || p.turn_id === p.root_turn_id) {
        this.active = undefined;
        return;
      }
    }
    if (typeof p.turn_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(p.turn_id) ||
        typeof p.response_id !== "string" || !p.response_id || p.response_id.length > 256) throw Error();
    if (this.responses.has(p.response_id)) return;
    if (this.child?.seen.has(p.response_id)) throw Error();
    this.responses.add(p.response_id);
    // These are already cumulative, even when the beginning of a long rollout
    // falls outside our read window. Do not sum per-response or legacy counts.
    const thread = snapshot(p.thread_token_usage);
    const turn = snapshot(p.turn_token_usage);
    const unit = snapshot(p.usage);
    if (!delta(thread, turn) || !delta(turn, unit)) throw Error();
    if (this.native && !delta(thread, this.native)) throw Error();
    if (this.active && this.active.id === p.turn_id) {
      if (this.active.turn && !delta(turn, this.active.turn)) throw Error();
      const increment = this.active.turn ? delta(turn, this.active.turn)! : turn;
      this.active.covered &&= increment.input === unit.input && increment.output === unit.output &&
        increment.cached === unit.cached;
      this.active.responses++;
      this.active.turn = turn;
    }
    this.native = thread;
  }

  result(): Usage | undefined {
    const latest = this.native ?? this.legacy;
    if (!latest) return;
    const result: Usage = { ...latest };
    if (this.native) result.source = "thread_token_usage";
    if (this.lastCompleted) result.lastCompleted = this.lastCompleted;
    return result;
  }

  accept(line: Buffer, oversized: boolean) {
    const prefix = line.subarray(0, 512).toString("utf8");
    // Distinguish a missing shell hook from a turn that never ran a shell.
    // Only inspect the call envelope, never a message or a quoted tool result.
    if (this.active && !this.active.shell && !oversized &&
        /^\s*\{[^{}]*"type"\s*:\s*"response_item"/u.test(prefix)) {
      try {
        const call = JSON.parse(line.toString("utf8")).payload;
        if ((call?.type === "function_call" && ["shell","shell_command","exec_command"].includes(call.name)) ||
            (call?.type === "custom_tool_call" && call.name === "exec" && typeof call.input === "string" &&
              /\btools\.exec_command\s*\(/u.test(call.input))) this.active.shell = true;
      } catch { /* A partial record is not positive shell evidence. */ }
    }
    const match = envelope.exec(prefix);
    if (!match) return;
    if (match[1] === "token_usage_record") {
      if (oversized) throw Error();
      return this.record(line);
    }
    const event = match[1] === "compacted" ? "compacted" : match[2];
    // Forked histories can replay parent tasks, token_count and even older
    // session_meta rows. Only child-native counters can close a child task.
    if (this.child) {
      if (event === "token_count") return;
      if (event === "task_started" || event === "task_complete") {
        const p = !oversized && JSON.parse(line.toString("utf8")).payload;
        if (!p || p.type !== event || !p.turn_id || p.turn_id !== turnId.exec(prefix)?.[1] ||
            p.turn_id === this.child.parent.id ||
            (p.root_turn_id !== undefined && p.root_turn_id !== this.child.parent.id) ||
            (p.turn_attribution?.turn_id !== undefined && p.turn_attribution.turn_id !== p.turn_id) ||
            (p.turn_attribution?.root_turn_id !== undefined && p.turn_attribution.root_turn_id !== this.child.parent.id)) {
          this.active = undefined;
          return;
        }
      }
    }
    if (event === "compacted" || event === "context_compacted") {
      // Compaction invalidates subtraction across legacy snapshots. The host's
      // native turn counter is scoped by ID and needs no earlier baseline.
      if (this.active) this.active.start = undefined;
      if (!this.native) this.lastCompleted = undefined;
    } else if (event === "turn_aborted") {
      this.active = undefined;
    } else if (event === "task_started") {
      const id = turnId.exec(prefix)?.[1];
      const at = Date.parse(/^\s*\{\s*"timestamp"\s*:\s*"([^"]+)"/.exec(prefix)?.[1] ?? "");
      this.lastStarted = id;
      this.active = id ? { id, at, start: this.legacy, covered: true, responses: 0 } : undefined;
    } else if (event === "task_complete") {
      const id = turnId.exec(prefix.split('"last_agent_message"', 1)[0])?.[1];
      const task = this.active;
      this.active = undefined;
      this.lastCompleted = undefined;
      this.completed = undefined;
      if (!task || task.id !== id) return;
      const completed = this.native ? task.turn : task.start && this.legacy && delta(this.legacy, task.start);
      if (completed?.total) {
        this.lastCompleted = completed;
        const at = Date.parse(/^\s*\{\s*"timestamp"\s*:\s*"([^"]+)"/.exec(prefix)?.[1] ?? "");
        if (task.turn && at > 0 && at <= Date.now() + 60_000) {
          this.completed = { id: task.id, at, ...(task.shell && {shell:task.shell}), ...(task.covered ? { responses: task.responses } : {}) };
          this.completedStart = task.at;
          if (this.child && task.at >= this.child.parent.started && task.at <= at &&
              at <= this.child.parent.at && !this.childTurns.has(task.id)) {
            this.childTurns.set(task.id, { ...completed, ...(task.covered ? { responses: task.responses } : {}) });
          }
        }
      }
    } else if (event === "token_count" && !this.native && !this.invalidLegacy) {
      try {
        if (oversized) throw Error();
        const row = JSON.parse(line.toString("utf8"));
        const payload = row.payload;
        if (row.type !== "event_msg" || payload?.type !== "token_count") throw Error();
        if (payload.info === null) return; // Rate-limit-only notification.
        const next = snapshot(payload.info?.total_token_usage);
        if (this.legacy && !delta(next, this.legacy)) {
          if (this.active) this.active.start = undefined;
          this.lastCompleted = undefined;
        }
        this.legacy = next;
      } catch {
        // An unsupported fallback should not hide a later native record.
        this.discardLegacy();
      }
    }
  }
}

async function scan(file: FileHandle, size: number, deadline: number, reader: Reader) {
  const block = Buffer.allocUnsafe(256 * 1024);
  const line = Buffer.allocUnsafe(recordLimit);
  let start = Math.max(0, size - tailLimit);
  let skipPartial = start !== 0;
  let length = 0;
  while (start < size) {
    if (performance.now() >= deadline) return;
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - start), start);
    if (!bytesRead) return;
    start += bytesRead;
    const chunk = block.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead;) {
      const nl = chunk.indexOf(10, i);
      const end = nl < 0 ? bytesRead : nl;
      if (!skipPartial && length < recordLimit) block.copy(line, length, i, end);
      length += end - i;
      if (nl < 0) break;
      if (!skipPartial) reader.accept(line.subarray(0, length), length > recordLimit);
      skipPartial = false;
      length = 0;
      i = nl + 1;
    }
  }
  // Codex may still be writing the last line. Use complete records only.
  if (performance.now() < deadline)
    return { usage: reader.result(), turn: reader.lastStarted, completed: reader.completed };
}

async function withRollout<T>(path: string, deadline: number,
  inspect: (file: FileHandle, size: number, deadline: number) => Promise<T>) {
  try {
    if (performance.now() >= deadline || await realpath(path) !== path) return;
    const before = await lstat(path);
    if (!before.isFile() || !trusted(before) || before.nlink !== 1) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !trusted(stat) || stat.nlink !== 1 ||
          before.dev !== stat.dev || before.ino !== stat.ino || await realpath(path) !== path) return;
      return await inspect(file, stat.size, deadline);
    } finally {
      await file.close();
    }
  } catch {
    // Missing, unsupported or ambiguous metrics are never shown as zeros.
    return;
  }
}

async function withSessionFile<T>(sessionId: string, codexHome: string,
  inspect: (file: FileHandle, size: number, deadline: number) => Promise<T>) {
  if (!process.getuid || typeof sessionId !== "string" || !uuid.test(sessionId)) return;
  const deadline = performance.now() + 750;
  const files = await rollouts(codexHome, creationTime(sessionId) ?? Date.now(), deadline).catch(() => undefined);
  const path = files?.get(sessionId.toLowerCase());
  if (path) return withRollout(path, deadline, inspect);
}

/** The last task ID stays in-process, for checking a matching hook receipt. */
export async function sessionSnapshot(sessionId: string, codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  return withSessionFile(sessionId, codexHome, (file, size, deadline) =>
    scan(file, size, deadline, new Reader(sessionId.toLowerCase())));
}

// A child can inherit its parent's entire rollout. Only the first metadata
// row identifies the file. Never follow a path supplied by the transcript.
async function directChild(file: FileHandle, size: number, session: string, thread: string) {
  const head = Buffer.allocUnsafe(Math.min(size, 4096));
  if ((await file.read(head, 0, head.length, 0)).bytesRead !== head.length || !head.includes(session)) return false;
  let bytes = head;
  if (!head.includes(10)) {
    bytes = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return false;
  }
  const end = bytes.indexOf(10);
  if (end < 0) return false;
  const row = JSON.parse(bytes.subarray(0, end).toString("utf8"));
  const p = row.payload;
  const spawn = p?.source?.subagent?.thread_spawn;
  return row.type === "session_meta" && p?.id === thread && p.session_id === session &&
    p.parent_thread_id === session && typeof p.agent_path === "string" &&
    /^\/root\/[A-Za-z0-9_-]{1,128}$/.test(p.agent_path) &&
    (p.thread_source === undefined || p.thread_source === "subagent") &&
    (p.forked_from_id == null || p.forked_from_id === session) &&
    (spawn === undefined || spawn.parent_thread_id === session && spawn.agent_path === p.agent_path);
}

async function childUsage(home: string, session: string, parent: ParentTurn, seen: Set<string>, deadline: number) {
  if (!(parent.started > 0 && parent.started <= parent.at)) return;
  // Use the completion date, not the creation date of a long-lived chat.
  // Share a single deadline across all files and inspect only recent headers.
  const files = await rollouts(home, parent.at, deadline);
  if (!files) return;
  const candidates = [...files.keys()].filter(id => id !== session && files.get(id) &&
    (creationTime(id) ?? 0) <= parent.at + 60_000)
    .sort((a, b) => (creationTime(b) ?? 0) - (creationTime(a) ?? 0)).slice(0, 128);
  let remaining = tailLimit, threads = 0, turns = 0, responses: number | undefined = 0;
  let total = counts(0, 0, 0)!;
  for (const thread of candidates) {
    if (performance.now() >= deadline) return;
    const child = await withRollout(files.get(thread)!, deadline, async (file, size) => {
      // Older children of a long-running chat can contain large inherited
      // histories. Only spend the shared body budget on recently active files.
      if ((await file.stat()).mtimeMs + 60_000 < parent.started) return;
      if (!await directChild(file, size, session, thread)) return;
      remaining -= size;
      if (remaining < 0) return;
      const reader = new Reader(session, { thread, parent, seen });
      if (await scan(file, size, deadline, reader) && (await file.stat()).size === size) return reader;
    });
    if (remaining < 0 || performance.now() >= deadline) return;
    if (!child?.childTurns.size) continue;
    threads++;
    for (const id of child.responses) seen.add(id);
    for (const turn of child.childTurns.values()) {
      const next = sum(total, turn);
      if (!next) return;
      total = next;
      turns++;
      responses = responses !== undefined && turn.responses !== undefined ? responses + turn.responses : undefined;
    }
  }
  if (turns) return { ...total, threads, turns, ...(responses !== undefined && { responses }) };
}

// Keep the native thread counters separate. Only the menu and the last-turn
// section of the stats hook use the inclusive, completed-task measurement.
export async function modelSnapshot(sessionId: string, home = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  return withSessionFile(sessionId, home, async (file, size, deadline) => {
    const session = sessionId.toLowerCase();
    const reader = new Reader(session);
    const current = await scan(file, size, deadline, reader);
    const parent = current?.completed, last = current?.usage?.lastCompleted;
    let model: Model | undefined;
    if (parent && last && current.usage?.source === "thread_token_usage") {
      const bounds = { ...parent, started: reader.completedStart ?? 0 };
      const children = await childUsage(home, session, bounds, reader.responses, deadline).catch(() => undefined);
      const total = children && sum(last, children);
      model = { ...last, at: parent.at, ...(parent.responses && { responses: parent.responses }) };
      if (children && total) {
        const responses = parent.responses && children.responses && parent.responses + children.responses;
        model = { ...total, at: parent.at, children, ...(responses && { responses }) };
      }
    }
    if (current) return { ...current, model };
  });
}

// A forwarded Desktop request can arrive as a tool result without a
// UserPromptSubmit event. Do not infer permission from another turn, an
// arbitrary tool result, a user-supplied tag, or an agent's own transcript.
// Called only for a locally opted-in receiving thread.
export async function delegatedRequest(sessionId: string, turn: string,
  codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  if (!uuid.test(turn) || !uuid.test(sessionId)) return;
  return withSessionFile(sessionId, codexHome, async (file, size, deadline) => {
    async function readPart(offset: number, n: number) {
      const bytes = Buffer.alloc(n);
      if ((await file.read(bytes, 0, n, offset)).bytesRead !== n) throw Error();
      return bytes;
    }
    const head = await readPart(0, Math.min(size, 256 * 1024));
    const nl = head.indexOf(10);
    if (nl < 0) return;
    const meta = JSON.parse(head.subarray(0, nl).toString("utf8"));
    const m = meta.payload;
    if (meta.type !== "session_meta" || m.id !== sessionId || m.session_id !== sessionId ||
        m.thread_source !== "user" || m.source !== "vscode" || !isAbsolute(m.cwd) || m.agent_id) return;
    const offset = Math.max(0, size - 2 * 1024 * 1024);
    const bytes = await readPart(offset, size - offset);
    if (bytes.at(-1) !== 10) return;
    // Only inspect the latest task. Never look through a completion,
    // compaction, a different active turn, or an ambiguous partial record.
    const begin = offset ? bytes.indexOf(10) + 1 : 0;
    let start = -1;
    for (let i = begin; i < bytes.length;) {
      const end = bytes.indexOf(10, i);
      const prefix = bytes.subarray(i, Math.min(i + 512, end)).toString("utf8");
      const match = envelope.exec(prefix);
      if (match?.[2] === "task_started") start = i;
      if (match?.[1] === "compacted" ||
          ["context_compacted", "task_complete", "turn_aborted"].includes(match?.[2] ?? "")) start = -1;
      i = end + 1;
    }
    if (start < 0 || performance.now() > deadline) return;
    const lines = bytes.subarray(start).toString("utf8").trimEnd().split("\n");
    const row = JSON.parse(lines[0]);
    const p = row.payload, a = p.turn_attribution;
    const age = Date.now() - Date.parse(row.timestamp);
    if (!Number.isFinite(age) || age < -60_000 || age > 4 * 60 * 60 * 1000 ||
        p.type !== "task_started" || p.turn_id !== turn || a.turn_id !== turn ||
        a.turn_trigger !== "app_tool_send_message" || a.initiating_agent_path !== null ||
        !uuid.test(p.root_turn_id) || p.root_turn_id === turn ||
        a.parent_turn_id !== p.root_turn_id || a.root_turn_id !== p.root_turn_id) return;
    let context = false;
    let request: { cwd: string; source: string; prompt: string } | undefined;
    for (const line of lines.slice(1)) {
      const entry = JSON.parse(line);
      const data = entry.payload;
      if (entry.type === "turn_context") {
        if (context || data.turn_id !== turn || data.root_turn_id !== p.root_turn_id ||
            data.cwd !== m.cwd || !Array.isArray(data.disabled_plugin_ids) ||
            data.disabled_plugin_ids.includes("nix-ir-local@personal")) return;
        context = true;
      }
      if (entry.type !== "response_item") continue;
      if (data.role === "user") return;
      if (data.type !== "function_call_output" || data.namespace !== "codex_app" ||
          data.name !== "send_message_to_thread") continue;
      const receiver = entry.metadata?.sender_user_messages;
      if (!context || request || data.internal_chat_message_metadata_passthrough?.turn_id !== turn ||
          entry.metadata?.client_authored !== false || receiver?.receiver_turn_id !== turn ||
          !data.id || receiver.receiver_message_id !== data.id || typeof data.output !== "string") return;
      const match = /^<codex_delegation>\n  <source_thread_id>([^<]+)<\/source_thread_id>\n  <input>([^<]{1,32768})<\/input>\n<\/codex_delegation>$/u.exec(data.output);
      if (!match || !uuid.test(match[1]) || match[1] === sessionId ||
          /&(?!(?:amp|lt|gt|quot|apos);)/u.test(match[2])) return;
      const prompt = match[2].replaceAll("&lt;", "<").replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
      if (!prompt.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/u.test(prompt)) return;
      request = { cwd: m.cwd as string, source: match[1], prompt };
    }
    if ((await file.stat()).size === size && performance.now() < deadline) return request;
  });
}

/** Latest local Codex counters for exactly one session. */
export async function usage(sessionId: string, codexHome?: string): Promise<Usage | undefined> {
  return (await sessionSnapshot(sessionId, codexHome))?.usage;
}

// Share the same file validation, bounded parser and child attribution with
// the menu worker. The worker is not imported into the reviewed hook bundle.
export { Reader, scan, withRollout, withSessionFile, childUsage, sum, uuid, trusted, tailLimit, envelope };
export type { ParentTurn, Model };
