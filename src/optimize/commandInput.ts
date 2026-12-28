import { isSensitive } from "../compress/rules.js";
import { safeReadOperand } from "./focus.js";

type CommandInput = { command: string } | { reason: "command_input_mismatch" | "unsupported_command" | "unsupported_compound" };
const mismatch = { reason: "command_input_mismatch" } as const;
const unsupported = { reason: "unsupported_command" } as const;
const compound = { reason: "unsupported_compound" } as const;
const shell = /^(?:(?:\/usr)?\/bin\/)?(?:sh|bash|zsh)$/u;
// Some host events carry a rendered shell argv instead of an array. Permit
// only the two literal apostrophe escapes inside a single shell argument
// ('\'' and '"'"'). Never decode an expansion or consume extra arguments.
const wrapper = /^(\S+) -l?c (?:'((?:[^']|'\\''|'"'"')+)'|"([^"\\$\x60!]+)")$/u;
const indirect = /^\s*(?:(?:\S*\/)?(?:env|sudo|sh|bash|zsh|dash|fish|ksh|exec|command)(?:\s|$)|[A-Za-z_]\w*\+?=)/u;
const literal = /^[\p{L}\p{M}\p{N}_./:@=,+-]+$/u;
const simpleStage = /^(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail|sed|git|rg|grep|ls|find|fd|sort|uniq|pnpm|npm|yarn|npx|tsc|vitest|jest|node --test|pytest|go|cargo|make)(?:[ \t]|$)/u;

// A single inert path assignment sometimes precedes the actual inspection.
// Do not substitute the path, resolve it, or accept shell expansion anywhere.
function withoutAssignment(text: string): CommandInput {
  const prefix = /^[a-z]=([\w./-]{1,240});[ \t]*/u.exec(text);
  if (!prefix || isSensitive(text)) return compound;
  const parts = prefix[1].split("/");
  if (parts.some(p => !/^\.?[\w-][\w.-]*$/u.test(p) || /^\.(?:ssh|aws|git|codex|npmrc)$|\.(?:pem|p12|pfx|der|key|kdbx)$/iu.test(p)) ||
      !safeReadOperand(parts.map(p => p.replace(/^\./u, "")).join("/"))) return compound;
  const body = text.slice(prefix[0].length);
  if (/[\x60$!=(){}\[\]*?~\\<>#]/u.test(body)) return compound;
  // A quoted rg alternation is one operand, not a pipeline.
  const stages = body.replace(/'[^'\n]*'|"[^"\n]*"/gu, "_").split(/&&|[|;\n]/u);
  if (stages.some(stage => /[&'"]/u.test(stage) || !simpleStage.test(stage.trimStart()))) return compound;
  return { command: body };
}

// A shell argv carries the exact command in one argument. Plain argv can
// only be joined if doing so preserves every literal word boundary.
function unwrap(value: unknown): unknown {
  if (typeof value === "string" && value.length <= 8192) {
    const match = wrapper.exec(value);
    return match && shell.test(match[1]) ? match[2]?.replace(/'\\''|'"'"'/gu, "'") ?? match[3] : value;
  }
  if (!Array.isArray(value) || !value.length || value.length > 64 || typeof value[0] !== "string") return;
  if (shell.test(value[0])) {
    if (value.length === 3 && (value[1] === "-c" || value[1] === "-lc")) return value[2];
    return;
  }
  if (value[1] === "-lc" || value[1] === "-c") return;
  let size = value.length - 1;
  for (const word of value)
    if (typeof word !== "string" || (size += word.length) > 8192 || !literal.test(word)) return;
  return value.join(" ");
}

// Interpret only the host envelope. No shell evaluation, recursive
// unwrapping, trimming, or preference between conflicting aliases.
export function commandInput(input: unknown): CommandInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) return mismatch;
  const fields = input as Record<string, unknown>;
  let command: string | undefined;
  for (const key of ["command", "cmd", "argv"]) {
    if (!Object.hasOwn(fields, key)) continue;
    if (key === "argv" && !Array.isArray(fields[key])) return mismatch;
    const text = unwrap(fields[key]);
    if (typeof text !== "string" || text.length > 8192 || !text.trim() ||
        /[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]/u.test(text) ||
        (command !== undefined && text !== command)) return mismatch;
    command = text;
  }
  if (!command) return mismatch;
  if ("env" in fields || "environment" in fields ||
      ("shell" in fields && (typeof fields.shell !== "string" || !shell.test(fields.shell)))) return unsupported;
  if (/^[a-z]=/u.test(command) && command.includes(";")) return withoutAssignment(command);
  if (indirect.test(command) || /^\S+ -lc(?:\s|$)/u.test(command))
    return /[;&|\n]/u.test(command) ? compound : unsupported;
  return { command };
}

// Optional transport fields never participate in a file fingerprint. Only
// accept their documented scalar shapes, never an extra output stream.
export function validResultMetadata(r: Record<string, unknown>) {
  return (!("chunk_id" in r) || (typeof r.chunk_id === "string" && /^[\w-]{1,128}$/u.test(r.chunk_id))) &&
    (!("wall_time_seconds" in r) || (Number.isFinite(r.wall_time_seconds) && Number(r.wall_time_seconds) >= 0)) &&
    (!("original_token_count" in r) || (Number.isSafeInteger(r.original_token_count) && Number(r.original_token_count) >= 0));
}
