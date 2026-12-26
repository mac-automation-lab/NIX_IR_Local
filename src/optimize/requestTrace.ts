import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import ranks from "js-tiktoken/ranks/o200k_base";
import { countTokens, encoding } from "../benchmark/tokens.js";
import type { Counts } from "./usage.js";

type Fields = Record<string, unknown>;
type Tool = "full" | "range" | "search" | "check" | "shell" | "exec" | "edit" | "agent" | "other";
type Output = {
  tool: Tool; matched: boolean; failed: boolean; duplicate: boolean;
  bytes: number | null; tokens: number | null; oversized: boolean | null;
};
export type RequestTrace = {
  encoding: typeof encoding; partial: boolean; duplicateResponses: number;
  unmatchedCalls: number; trailingOutputs: number;
  requests: { index: number; usage: Counts; outputs: Output[] }[];
};
const fields = (x: unknown) => x && typeof x === "object" && !Array.isArray(x) ? x as Fields : undefined;
const id = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
const integer = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

function counts(value: unknown): Counts | undefined {
  const u = fields(value);
  const input = u?.input_tokens, cached = u?.cached_input_tokens, output = u?.output_tokens;
  if (!integer(input) || !integer(cached) || !integer(output) || cached > input ||
      !integer(input + output) || (u?.total_tokens !== undefined && u.total_tokens !== input + output)) return;
  return { input, cached, uncached: input - cached, output, total: input + output };
}

const dimensions = ["cached", "uncached", "output"] as const;
const failed = (p: Fields) => p.is_error === true || p.isError === true || p.success === false || p.timed_out === true ||
  [p.exit_code, p.exitCode].some(code => typeof code === "number" && code !== 0) ||
  (typeof p.status === "string" && /^(?:failed|error|cancelled|canceled|aborted|incomplete)$/u.test(p.status));
const header = /^(?:Chunk ID: [\w-]{1,128}\r?\n)?(?:Wall time: [\d.]+ seconds\r?\n)?(?:Exit code: |Process exited with code )(-?\d{1,6})(?:\r?\n|$)/u;

// Only classify literal command prefixes. Never evaluate a script, expand
// operands, follow a path, or report unrecognized tool/namespace strings.
function classify(p: Fields): Tool {
  const name = p.name;
  if (name === "apply_patch" || name === "edit_file") return "edit";
  if (name === "search_files" || name === "grep_files") return "search";
  if (name === "spawn_agent" || name === "send_message" || name === "wait_agent") return "agent";
  if (typeof name !== "string" || !["Bash", "shell", "shell_command", "exec_command", "exec", "read_file"].includes(name)) return "other";
  const fallback = name === "exec" ? "exec" : name === "read_file" ? "other" : "shell";
  let args = fields(p.arguments);
  if (typeof p.arguments === "string" && p.arguments.length <= 8192) {
    try { args = fields(JSON.parse(p.arguments)); } catch { return fallback; }
  }
  if (name === "read_file") return !args ? "other" : args.limit !== undefined || args.offset !== undefined ? "range" : "full";
  let cmd = args?.cmd ?? args?.command;
  if (Array.isArray(cmd) && cmd.length === 3 && cmd[1] === "-lc") cmd = cmd[2];
  if (name === "exec" && typeof p.input === "string" && p.input.length <= 8192) {
    // Desktop custom_tool_call. Recognize only a single direct invocation.
    const match = /^\s*(?:text\(\(?)?await tools\.exec_command\(\{\s*["']?cmd["']?\s*:\s*(?:"([^"\\\r\n]+)"|'([^'\\\r\n]+)')\s*\}\)\)?(?:\.output)?\)?;?\s*$/u.exec(p.input);
    cmd = match?.[1] ?? match?.[2];
  }
  if (typeof cmd !== "string" || cmd.length > 4096 || /[;&\r\n$<>\x60]/u.test(cmd)) return fallback;
  const s = cmd.trim().replace(/^\/(?:usr\/)?bin\//u, "");
  if (/^(?:rg|grep|git grep|find|fd)\s/u.test(s)) return "search";
  if (/^(?:head|tail|sed -n)\s|^cat .+ \| (?:head|tail)\b/u.test(s)) return "range";
  if (/^cat [^|]+$/u.test(s)) return "full";
  if (/^(?:(?:pnpm|npm|yarn) (?:-s )?(?:run |exec )?|npx )?(?:test|build|lint|typecheck|tsc|vitest|jest|eslint|pytest|go test|cargo test|node --test)\b/u.test(s)) return "check";
  return fallback;
}

const pieces = new RegExp(ranks.pat_str, "gu");
class Meter {
  private remaining = 512 * 1024;
  private work = 8 * 1024 * 1024;
  private seen = new Set<string>();

  measure(value: unknown, result: Output) {
    const parts: string[] = [];
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value) && value.length && value.length <= 128) {
      for (const part of value) {
        const item = fields(part);
        if (!item || !["input_text", "output_text", "text"].includes(item.type as string) || typeof item.text !== "string") return;
        parts.push(item.text);
      }
    } else return;
    const exit = header.exec(parts[0]);
    if (exit && Number(exit[1]) !== 0) result.failed = true;
    const bytes = result.bytes = parts.reduce((n, s) => n + Buffer.byteLength(s), 0);
    if (bytes > 128 * 1024 || bytes > this.remaining) return;
    this.remaining -= bytes;
    // js-tiktoken merges within each pre-tokenization piece in quadratic
    // time. Decline pathological inputs instead of counting clipped text.
    for (const text of parts) {
      if (/[\ud800-\udfff]/u.test(text)) return;
      for (const [piece] of text.matchAll(pieces)) {
        const n = Buffer.byteLength(piece);
        if (n > 512 || (this.work -= n * n) < 0) return;
      }
    }
    // Count each text item as recorded, including any textual host wrapper.
    // The turn-local fingerprint never leaves this meter.
    const hash = createHash("sha256");
    let tokens = 0;
    for (const part of parts) {
      tokens += countTokens(part);
      hash.update(part.length + ":").update(part);
    }
    result.tokens = tokens;
    result.oversized = tokens > 2048;
    const key = hash.digest("hex");
    result.duplicate = this.seen.has(key);
    if (bytes) this.seen.add(key);
  }
}

type Call = { tool: Tool; at: number; custom: boolean; failed: boolean };
type Native = { usage: Counts; thread: Counts; turn: Counts };

/** Read one already-authorized completed primary turn in rollout order.
 * A gap in native usage makes request attribution ambiguous. Tool-only
 * omissions are explicit and never change the host counters. */
export function traceRequests(rows: readonly unknown[], threadId: string, turnId: string): RequestTrace | undefined {
  if (!id(threadId) || !id(turnId) || !Array.isArray(rows) || rows.length > 65536) return;
  const trace: RequestTrace = { encoding, partial: false, duplicateResponses: 0, unmatchedCalls: 0, trailingOutputs: 0, requests: [] };
  const meter = new Meter(), calls = new Map<string, Call>(), seen = new Set<string>();
  const responses = new Map<string, Native>();
  let active = false, complete = false, prior: Native | undefined;
  let pending: Output[] = [], early: Output[] = [], tools = 0;
  for (const raw of rows) {
    const row = fields(raw), p = fields(row?.payload);
    if (!row || !p) return;
    const event = row.type === "event_msg" ? p.type : undefined;
    if (event === "task_started") {
      if (active || (complete && p.turn_id === turnId)) return;
      active = p.turn_id === turnId;
    }
    if (!active) continue;
    const owners = [p.turn_id, fields(p.turn_attribution)?.turn_id, fields(p.internal_chat_message_metadata_passthrough)?.turn_id];
    if (owners.some(owner => owner !== undefined && owner !== turnId) ||
        row.type === "compacted" || event === "context_compacted" || event === "turn_aborted") return;
    if (event === "task_complete") {
      if (p.turn_id !== turnId) return;
      active = false;
      complete = true;
    }
    if (row.type === "token_usage_record") {
      if (p.thread_id !== threadId || p.session_id !== threadId || p.turn_id !== turnId || !id(p.response_id)) return;
      const usage = counts(p.usage), thread = counts(p.thread_token_usage), turn = counts(p.turn_token_usage);
      if (!usage || !thread || !turn) return;
      const record = { usage, thread, turn }, duplicate = responses.get(p.response_id);
      if (duplicate) {
        if (!isDeepStrictEqual(record, duplicate)) return;
        trace.duplicateResponses++;
        continue;
      }
      if (responses.size >= 1024 || dimensions.some(k => thread[k] < turn[k] ||
          turn[k] - (prior?.turn[k] ?? 0) !== usage[k] || (prior && thread[k] - prior.thread[k] !== usage[k]))) return;
      responses.set(p.response_id, record);
      prior = record;
      trace.requests.push({ index: responses.size, usage, outputs: pending });
      pending = early;
      early = [];
    }
    if (row.type !== "response_item") continue;
    if ((p.thread_id !== undefined && p.thread_id !== threadId) ||
        (p.session_id !== undefined && p.session_id !== threadId)) return;
    const key = p.call_id;
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      if (++tools > 4096) return;
      if (!id(key)) { trace.unmatchedCalls++; continue; }
      if (seen.has(key)) return;
      seen.add(key);
      if (!id(p.name)) trace.partial = true;
      calls.set(key, { at: responses.size, tool: classify(p), failed: failed(p), custom: p.type === "custom_tool_call" });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      if (++tools > 4096) return;
      const call = id(key) ? calls.get(key) : undefined;
      if (call && call.custom !== (p.type === "custom_tool_call_output")) return;
      if (id(key)) calls.delete(key);
      const result: Output = { tool: call?.tool ?? "other", matched: !!call, failed: !!call?.failed || failed(p),
        duplicate: false, bytes: null, tokens: null, oversized: null };
      meter.measure(p.output, result);
      if (!call || result.tokens === null) trace.partial = true;
      // Calls are emitted before their issuing response's native usage.
      // An early result cannot have been input to that same response.
      (call?.at === responses.size ? early : pending).push(result);
    }
  }
  if (!complete || !prior?.turn.total) return;
  trace.unmatchedCalls += calls.size;
  trace.trailingOutputs = pending.length + early.length;
  trace.partial ||= !!(trace.unmatchedCalls || trace.trailingOutputs);
  return trace;
}
