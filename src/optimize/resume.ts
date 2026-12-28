import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { canFold } from "./logs.js";
import { uuid, withSessionFile } from "./usage.js";

export type ResumeProof = { cwd: string; previous: string; started: number; interrupted: number; resumed: number };

// Read only local host envelopes. A summary, a tool output and a nested copy
// of an old transcript can never identify a continuation.
export async function recoveryRequest(session: string, turn: string,
  home = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  if (!uuid.test(session) || !uuid.test(turn)) return;
  return withSessionFile(session, home, async (file, size, deadline): Promise<ResumeProof | DirectProof | undefined> => {
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    const end = head.subarray(0, (await file.read(head, 0, head.length, 0)).bytesRead).indexOf(10);
    if (end < 0) return;
    const meta = JSON.parse(head.subarray(0, end).toString("utf8"));
    const m = meta.payload;
    if (meta.type !== "session_meta" || m.id !== session || m.session_id !== session ||
        m.thread_source !== "user" || m.parent_thread_id || m.agent_id ||
        !["vscode", "cli"].includes(m.source) || !isAbsolute(m.cwd)) return;
    const offset = Math.max(0, size - 8 * 1024 * 1024);
    const bytes = Buffer.alloc(size - offset);
    if ((await file.read(bytes, 0, bytes.length, offset)).bytesRead !== bytes.length || bytes.at(-1) !== 10) return;
    // Only the immediate predecessor may be used. Stop at a torn or
    // ambiguous boundary even if an earlier task would be a valid match.
    const starts: number[] = [];
    for (let at = offset ? bytes.indexOf(10) + 1 : 0; at < bytes.length;) {
      const nl = bytes.indexOf(10, at);
      if (nl < at || performance.now() >= deadline) return;
      const prefix = bytes.subarray(at, Math.min(nl, at + 512)).toString("utf8");
      if (/^\s*\{[^{}]*"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"task_started"/u.test(prefix))
        starts.push(at);
      at = nl + 1;
    }
    const last = starts.at(-1);
    if (last === undefined) return;
    const start = JSON.parse(bytes.subarray(last, bytes.indexOf(10, last)).toString("utf8")).payload;
    if (start.turn_id !== turn) return;
    if (start.turn_attribution?.turn_trigger === "composer") {
      const direct = directProof(bytes, last, turn, m.cwd, deadline);
      if (direct && (await file.stat()).size === size && performance.now() < deadline) return direct;
      return;
    }
    if (starts.length < 2) return;
    let previous = "", started = 0, interrupted = 0, resumed = 0;
    let priorContext = false, context = false, originalUser = false, continuation = false;
    let policy: unknown;
    for (let at = starts[starts.length - 2]; at < bytes.length;) {
      const nl = bytes.indexOf(10, at);
      if (nl < at || performance.now() >= deadline) return;
      const line = bytes.subarray(at, nl).toString("utf8");
      at = nl + 1;
      // Tool output and compaction text are not authorization evidence.
      // Parse only the small envelopes needed for proof where possible.
      if (/^\s*\{[^{}]*"type"\s*:\s*"(?:token_usage_record|world_state)"/u.test(line)) continue;
      const row = JSON.parse(line), p = row.payload;
      const time = Date.parse(row.timestamp);
      if (!Number.isFinite(time) || !p || row.type === "session_meta") return;
      if (row.type === "event_msg") {
        if (p.type === "task_started") {
          const a = p.turn_attribution;
          if (!uuid.test(p.turn_id) || p.turn_id !== p.root_turn_id || a?.turn_id !== p.turn_id ||
              a.root_turn_id !== p.turn_id || a.parent_turn_id !== null || a.initiating_agent_path !== null ||
              p.collaboration_mode_kind === "plan") return;
          if (!previous) {
            if (p.turn_id === turn || !["composer","resume_interrupted_task"].includes(a.turn_trigger)) return;
            previous = p.turn_id;
            continuation = a.turn_trigger === "resume_interrupted_task";
            started = time;
          } else {
            if (!interrupted || resumed || p.turn_id !== turn || a.turn_trigger !== "resume_interrupted_task" ||
                time < interrupted || time - interrupted > 4 * 3600_000) return;
            resumed = time;
          }
        } else if (p.type === "turn_aborted") {
          if (!priorContext || interrupted || resumed || p.turn_id !== previous || p.root_turn_id !== previous ||
              p.reason !== "interrupted" || time < started) return;
          interrupted = time;
        } else if (p.type === "task_complete" || p.type === "user_message" && interrupted) return;
      } else if (row.type === "turn_context") {
        const id = resumed ? turn : previous;
        if (!id || p.turn_id !== id || p.root_turn_id !== id || p.cwd !== m.cwd ||
            !Array.isArray(p.disabled_plugin_ids) || p.disabled_plugin_ids.includes("nix-ir-local@personal") ||
            p.collaboration_mode?.mode === "plan") return;
        const current = [p.approval_policy, p.permission_profile, p.sandbox_policy];
        if (resumed) {
          if (context || !isDeepStrictEqual(policy, current)) return;
          context = true;
        } else {
          if (priorContext || interrupted) return;
          policy = current;
          priorContext = true;
        }
      } else if (row.type === "compacted") {
        const r = p.resume_metadata;
        if (interrupted && (!resumed || r?.last_started_turn_id !== turn ||
            r.turn_attribution?.turn_id !== turn || r.turn_attribution.turn_trigger !== "resume_interrupted_task")) return;
      } else if (row.type === "response_item" && p.role === "user") {
        if (!priorContext || interrupted || originalUser || continuation || p.type !== "message" ||
            p.internal_chat_message_metadata_passthrough?.turn_id !== previous ||
            p.content?.length !== 1 || p.content[0].type !== "input_text") return;
        const prompt = p.content[0].text;
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32768 || prompt.includes("\ufffd") ||
            prompt.trimStart().startsWith("<") || !canFold(prompt)) return;
        originalUser = true;
      }
    }
    const now = Date.now();
    if (!context || !resumed || (!originalUser && !continuation) || resumed > now + 1000 ||
        now - started > 4 * 3600_000 || (await file.stat()).size !== size || performance.now() >= deadline) return;
    return { cwd: m.cwd, previous, started, interrupted, resumed };
  });
}

export async function resumedRequest(session: string, turn: string, home?: string) {
  const proof = await recoveryRequest(session, turn, home);
  return proof && "previous" in proof ? proof : undefined;
}

type DirectProof = { cwd: string; started: number; verify: boolean };

// The active native task is the sole source of this proof. A matching string
// in an assistant message, tool output or summary is never a user submission.
// Reject ambiguous input and re-check on subsequent result callbacks.
function directProof(bytes: Buffer, at: number, turn: string, cwd: string, deadline: number): DirectProof | undefined {
  const now = Date.now();
  let started = 0, context = false, input = false, verify = false;
  while (at < bytes.length) {
    const nl = bytes.indexOf(10, at);
    if (nl < at || performance.now() >= deadline) return;
    const row = JSON.parse(bytes.subarray(at, nl).toString("utf8"));
    at = nl + 1;
    const p = row.payload, time = Date.parse(row.timestamp);
    if (!p || !Number.isFinite(time) || time < started || time > now + 1000) return;
    if (!started) {
      const a = p.turn_attribution;
      if (row.type !== "event_msg" || p.type !== "task_started" || p.turn_id !== turn || p.root_turn_id !== turn ||
          a?.turn_id !== turn || a.root_turn_id !== turn || a.turn_trigger !== "composer" ||
          a.parent_turn_id !== null || a.initiating_agent_path !== null || p.collaboration_mode_kind !== "default" ||
          time > now || now - time >= 4 * 3600_000) return;
      started = time;
    } else if (row.type === "session_meta" || row.type === "compacted") return;
    else if (row.type === "event_msg") {
      if (["task_started","task_complete","turn_aborted","user_message"].includes(p.type)) return;
    } else if (row.type === "turn_context") {
      if (context || p.cwd !== cwd || p.turn_id !== turn || p.root_turn_id !== turn ||
          !Array.isArray(p.disabled_plugin_ids) || p.disabled_plugin_ids.includes("nix-ir-local@personal") ||
          p.collaboration_mode?.mode === "plan") return;
      context = true;
    } else if (row.type === "response_item" && p.role === "user") {
      if (!context || p.type !== "message" || p.internal_chat_message_metadata_passthrough?.turn_id !== turn ||
          !Array.isArray(p.content) || p.content.length !== 1 || p.content[0]?.type !== "input_text") return;
      const text = p.content[0].text;
      if (typeof text !== "string" || !text.trim() || text.length > 32768 || text.includes("\ufffd") ||
          !canFold(text)) return;
      // Question replies are checked in full, including the quoted question.
      // Never take a forwarded prompt or an extra steering message as consent.
      if (input) {
        if (!text.trimStart().startsWith("<send_user_message_question_reply>")) return;
      } else {
        if (text.trimStart().startsWith("<")) return;
        verify = /^\[NIX-IR verify\](?=\s|$)/u.test(text);
        input = true;
      }
    }
  }
  return input ? { cwd, started, verify } : undefined;
}
