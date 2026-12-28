import { commandInput, validResultMetadata } from "./commandInput.js";
import { inspectionMode, parseReadOnly } from "./readOnlyOutput.js";
import { isSensitive } from "../compress/rules.js";
import { expandRelease, packRelease, protectedRelease, releaseDirectories, releaseProfile, type Release } from "./release.js";
import { expandLog, isDiagnosticLine, packLog } from "./logCodec.js";
import { listingCommand, packListing } from "./listing.js";
import { compoundCommand, type Compound } from "./compound.js";
import { compoundRows, pushResult, recognizedRows } from "./compoundRows.js";
import { packVitest } from "./compoundVitest.js";
import { nodeChecks, nodeResultPaths, packNodeTap, type NodeChecks } from "./nodeTap.js";
import { packStatusStat } from "./compoundGit.js";
import { bareRows, extendedCommand, rowPattern, type ToolKind } from "./toolRows.js";
import type { SkipReason } from "./project.js";

type Skip = { reason: SkipReason };
type Packed = { body: string; repeats: number };
type Size = { before: number; after: number };
export type Reduction = Packed & Size & { feedback: string };
const skip = (reason: SkipReason): Skip => ({ reason });
export const maxLogLength = 196608;

// Validate the entire original, including any lines that the codec would not
// touch. Refuse reserved syntax, broken Unicode, known truncation and secrets.
function screen(text: string, kind?: Command, release?: Release, command=""): Skip | undefined {
  if (text.length > maxLogLength) return skip("oversized");
  if (/(?:output truncated|truncated output|lines omitted|characters truncated|tokens truncated|bytes truncated)/iu.test(text))
    return skip("truncated");
  if (/[\ud800-\udfff]/u.test(text)) return skip("parse_error");
  if (text.includes("[NIX-IR ") || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r(?!\n)|\S{1024}/u.test(text))
    return skip("unsafe_output");
  if (release) {
    if (text.includes("↳")) return skip("unsafe_output");
    if (!protectedRelease(text,release,command)) return skip("sensitive_detected");
    if (/^(?:fatal:|error:|.*\[rejected\]|.*failed to push)/imu.test(text)) return skip("unsafe_output");
    return;
  }
  if (isSensitive(text)) return skip("sensitive_detected");
  const statusStat = typeof kind === "object" && kind.kinds.has("status") && kind.kinds.has("diff");
  if (text.length < (statusStat ? 1000 : 1200)) return skip("short_log");
}

// Decode only the serialized body that will actually be sent. No access to
// a side table of source rows, normalization cache, or original values here.
function verified(text: string, kind?: Command): Packed | Skip {
  let candidate: Packed | undefined;
  try {
    if (kind === "listing") {
      candidate = packListing(text); // Verifies the serialized path list itself.
      if (!candidate) return skip("no_exact_repeat");
    } else {
      candidate = packLog(text, typeof kind === "object" ? compoundRows(kind) : kind && rowPattern(kind));
      if (typeof kind === "object" && kind.kinds.has("status") && kind.kinds.has("diff")) {
        const git = packStatusStat(text);
        if (git && (!candidate || git.body.length < candidate.body.length)) candidate = git;
      }
      if (typeof kind === "object" && kind.kinds.has("test")) {
        const tests = packVitest(candidate?.body ?? text);
        if (tests) candidate = { body: tests.body, repeats: tests.repeats + (candidate?.repeats ?? 0) };
      }
      if (!candidate) return skip("no_exact_repeat");
      const expanded = expandLog(candidate.body);
      if (expanded !== text || !Buffer.from(expanded).equals(Buffer.from(text))) return skip("roundtrip_mismatch");
    }
  } catch {
    return skip("roundtrip_mismatch");
  }
  const minimum = typeof kind === "object" ? 500 : 1000;
  if (candidate.body.length > text.length * 0.8 || text.length - candidate.body.length < minimum)
    return skip("below_threshold");
  return candidate;
}

export function reduceLog(text: string): Packed | undefined {
  try {
    const result = screen(text) ?? verified(text);
    if (!("reason" in result)) return result;
  } catch { /* no replacement on a codec error */ }
}

export async function measured(original: string, candidate: string) {
  const { countTokens } = await import("../benchmark/tokens.js");
  const before = countTokens(original);
  const after = countTokens(candidate);
  return before - after >= 128 ? { before, after } : undefined;
}

export async function evaluateManual(text: string): Promise<Packed & Size | Skip> {
  try {
    const result = screen(text) ?? verified(text);
    if ("reason" in result) return result;
    const size = await measured(text, result.body);
    return size ? { ...result, ...size } : skip("below_threshold");
  } catch { return skip("parse_error"); }
}

// A desktop clarification reply echoes the assistant's question, which
// can mention reproducing an issue even when the answer asks for no logs.
// Only unwrap the exact structured reply. Keep sensitive-data detection on
// the full envelope and keep an ambiguous yes/no tied to its question.
function clarificationAllowsFold(text: string) {
  const match = /^<send_user_message_question_reply>\s*(\[[\s\S]+\])\s*<\/send_user_message_question_reply>$/u.exec(text);
  if (!match) return false;
  try {
    const rows: unknown = JSON.parse(match[1]);
    if (!Array.isArray(rows) || !rows.length) return false;
    return rows.every(row => {
      if (!row || typeof row !== "object" || Object.keys(row).length !== 3 ||
        typeof row.answer !== "string" || !row.answer.trim() || typeof row.question !== "string" || !row.question.trim() ||
        typeof row.questionItemId !== "string") return false;
      const id: unknown = JSON.parse(row.questionItemId);
      if (!Array.isArray(id) || id.length !== 3 || id[0] !== "request_user_input_async" ||
        typeof id[1] !== "string" || !/^call_[a-zA-Z0-9_-]+$/u.test(id[1]) || !Number.isSafeInteger(id[2]) || id[2] < 0) return false;
      // A short confirmation can adopt a request in the question. Keep
      // direct requests, but ignore a past-tense diagnostic in the preamble.
      const question = row.question.replace(
        /(?:현상|문제|오류|상황|증상|동작)(?:을|를)? *재현(?:했습니다|했어요|됐습니다|됐어요)/gu, "확인했습니다");
      // The host echoes the whole confirmation. A declarative sentence about
      // preserving settings is not an instruction to reproduce tool output.
      // Only ignore complete, known subjects here, never the user's answer.
      const request = question
        .replace(/(^|[.!?]\s+)기존\s+훅(?:\s*3개)?(?:과|과\s+기존|와)\s+통계(?:는|를)\s+그대로\s+(?:유지합니다|둡니다)\.(?=\s|$)/gu, "$1설정 확인.")
        .replace(
        /(^|[.!?,]\s+)(?:기존\s+)?(?:Composer와\s+)?(?:손쉬운\s+사용\s+|앱\s+|훅\s+)?(?:권한|설정)(?:은|는|을|를)\s+그대로\s+(?:유지합니다|둡니다)\.(?=\s|$)/gu, "$1설정 확인.")
        .replace(/(^|[.!?,]\s+)(?:명령을 대신 실행하거나\s+)?원문을 (?:따로|별도로) 저장하지 않습니다\.(?=\s|$)/gu, "$1저장 안내.");
      return plainAllowsFold(row.answer) && plainAllowsFold(request);
    });
  } catch { return false; }
}

export function canFold(prompt: string) {
  const text = prompt.trim();
  if (!text.startsWith("<send_user_message_question_reply")) return plainAllowsFold(prompt);
  return !isSensitive(text) && clarificationAllowsFold(text);
}

// Match a question about a past decision, not a request to make that
// decision. Keep the rest of the message subject to every raw-output rule.
function decisionMentions(text: string) {
  return text
    // A missing hook record is a diagnostic subject. Keep any separate
    // no-omission instruction, even when both occur in the same sentence.
    .replace(/(^|[\s(])(?:입력|결과|제출) *훅 *기록(?:이|의)? *누락(?=(?:되는|된|됐던|된다는)? *(?:원인|이유|문제|현상|오류))/gu, "$1훅 상태")
    .replace(/(^|[\s(])왜\s+[“"'‘`]?원문\s*유지[”"'’`]?(?=(?:로|라고)\s*(?:판정|분류|표시|처리)(?:된|됐|되었|했|되나요|되는지))/gu, "$1왜 상태")
    .replace(/(^|[\s(])[“"'‘`]?원문\s*유지[”"'’`]?(?=(?:(?:로|라고)\s*(?:판정|분류|표시|처리)(?:된|되는)|\s*판정(?:의)?)\s*(?:사유|원인|이유))/gu, "$1상태");
}

// Only exempt a complete request to persist a known application object.
// Any unmatched save still vetoes folding. The remaining guards inspect
// the original prompt independently.
function requestsOutputSave(prompt: string) {
  if (!prompt.includes("저장해")) return false;
  const persistence = /(^|[.!?]\s+)(?:이제 +)?(?:예약|주문|일정|장바구니|즐겨찾기|설정|프로필)(?: *(?:정보|데이터))?[을를] +(?:실제로 +)?(?:(?:DB|데이터베이스|로컬 *스토리지|localStorage)에 +)?저장해 *(?:줘|주세요)(?=[.!?](?:\s|$)|$)/giu;
  return prompt.trim().replace(persistence, "$1").includes("저장해");
}

function plainAllowsFold(prompt: string) {
  if (/전체 *(?:파일|코드|소스|내용)|(?:파일|코드|소스|내용) *(?:전체|전부)|(?:다시|새로) *전부 *읽|축약 *말고|\b(?:full|complete|entire|raw|original) (?:source|code|text|files?)\b/iu.test(prompt))
    return false;
  return !!prompt.trim() && !isSensitive(prompt) && !requestsOutputSave(prompt) &&
    !/원문|그대로|전문|모든 *줄|전체 *(?:로그|출력)|(?:로그|출력) *(?:전체|전부)|생략|한 *줄씩|복사|누락|재현|줄 *번호|줄 *수를|붙여|바이트|(?:압축|축약) *(?:금지|없이|하지)|\b(?:verbatim|unmodified|unabridged|byte[- ]for[- ]byte|copy|reproduce|no (?:folding|compression)|(?:raw|exact|full|complete|entire|original) (?:file|logs?|output|contents?)|(?:every|all|each) lines?|line numbers?)\b/iu.test(decisionMentions(prompt));
}

// Recognize the narrow compound grammar before the legacy simple commands.
const logCommand = /^(?:(?:\/bin\/)?cat |(?:head|tail) (?:-n \d{1,5} )?)(?:\.\/)?\w[\w./-]*\.log$/u;
const testCommand = /^(?:(?:npm|pnpm|yarn) (?:run )?test(?::[\w-]+)?|(?:pnpm exec |npx )?(?:vitest run|jest)|node --test|cargo test|pytest|go test)(?: [\w./=-]+)*$/u;
const buildCommand = /^(?:(?:pnpm (?:exec )?|npx |(?:\.\/)?node_modules\/\.bin\/)?tsc|(?:npm run|pnpm(?: run)?|yarn(?: run)?) (?:build|typecheck))(?: [\w./=-]+)*$/u;
const nodeCommand = /^(?:node|tsx|ts-node) (?:\.\/)?[\w][\w./-]*\.[cm]?[jt]s(?: [\w./=-]+)*$/u;
type Command = "log" | "test" | "build" | "node" | "listing" | ToolKind | Compound;
function commandType(command: unknown): Command | undefined {
  if (typeof command !== "string" || command.length > 2048 || command.includes("..") || isSensitive(command) ||
      /(?:^|[\s"'=])--(?:raw|no-compress(?:ion)?|eval|exec|password|token|secret|api-key)(?:$|[\s"'=;]|&&)/iu.test(command)) return;
  if (listingCommand(command)) return parseReadOnly(command) ? "listing" : undefined;
  const compound = compoundCommand(command);
  if (compound) return compound;
  const inspection = inspectionMode(command);
  if (inspection === "listing" || inspection === "search") return inspection;
  // A rejected inspection must not fall through to a generic tool name
  // match (notably --pre, --output, --hidden or an unchecked path).
  if (/^(?:\/(?:usr\/)?bin\/)?(?:rg|grep|find|git (?:diff|status))(?:\s|$)/u.test(command)) return;
  if (command.length > 400 || /[\r\n]/u.test(command)) return;
  if (logCommand.test(command)) return "log";
  const simple = command.replace(/^(npm|pnpm|yarn) (?:-s|--silent) /u, "$1 ");
  if (testCommand.test(simple)) return "test";
  if (buildCommand.test(simple)) return "build";
  if (nodeCommand.test(command)) return "node";
  return extendedCommand(command);
}
export function eligibleCommand(command: unknown): command is string {
  return !!releaseProfile(command) || commandType(command) !== undefined || nodeChecks(command) !== undefined;
}

// A trace shares the actual classifiers but never runs tools or opens paths.
export function commandCategory(command: string): "search" | "check" | undefined {
  const kind = commandType(command);
  if (typeof kind === "object") {
    if (kind.kinds.has("test") || kind.kinds.has("build")) return "check";
    if (kind.kinds.has("status") || kind.kinds.has("diff") || kind.kinds.has("search") || kind.kinds.has("paths")) return "search";
  }
  if (kind === "test" || kind === "build" || kind === "lint" || nodeChecks(command)) return "check";
  if (kind === "listing" || kind === "search" || kind === "status" || kind === "diff" ||
      parseReadOnly(command)?.kind === "inspection") return "search";
}

// Diagnostic only. A literal pipe within a quoted search is not a pipeline.
function unsupported(command: string) {
  const bare = command.replace(/'[^'\\\n]*'|"[^"\\\n]*"/gu, "");
  return skip(/[;&|\n]/u.test(bare) ? "unsupported_compound" : "unsupported_command");
}

// Do not treat arbitrary failed shell commands as logs. A recognized runner
// must have a matching failure diagnostic, independently of the exit code.
function diagnostic(kind: Command, text: string): boolean {
  if (typeof kind === "object") return kind.runnerFailure &&
    (kind.kinds.has("test") && diagnostic("test", text) || kind.kinds.has("build") && diagnostic("build", text));
  switch (kind) {
    case "build": return /\berror TS\d{3,6}:/u.test(text);
    case "test": return /^[ \t]*(?:not ok \d+|FAIL(?:ED)?\b|--- FAIL:|✖ |× |# fail [1-9]|Test (?:Files|Suites):?.*\bfailed\b|test result: FAILED|=.*\b[1-9]\d{0,8} failed\b)/mu.test(text)
      || /\b(?:ERR_ASSERTION|ERR_TEST_FAILURE)\b/u.test(text);
    case "node": return /^(?:[\w.]*Error|[\w.]*Exception)(?::| \[)/mu.test(text) && /^[ \t]+at[ \t]+\S+/mu.test(text);
    default: return false;
  }
}

type Source = { text: string; notice: string; bare?: boolean; original?: string };
const metadata = /^(?:(?:Wall time: [0-9.]+ seconds\r?\n)?Process exited with code |Exit code: )(-?\d{1,5})\r?\n/u;
const statusLine = /^[ \t]*(?:Process (?:exited with code|running with session)|Exit code:)/imu;
const fields = new Set(["stdout", "output", "stderr", "exitCode", "exit_code", "truncated", "is_truncated",
  "isTruncated", "interrupted", "timed_out", "timedOut", "error", "session_id", "sessionId", "cancelled",
  "chunk_id", "wall_time_seconds", "original_token_count"]);
function source(value: unknown, kind: Command): Source | Skip {
  if (typeof value === "string") {
    if (value.length > maxLogLength) return skip("oversized");
    const header = metadata.exec(value);
    if (!header) return { text: value, notice: "Exit not reported.", bare: true };
    const rest = value.slice(header[0].length);
    if (statusLine.test(rest)) return skip("parse_error");
    if (+header[1] !== 0 && !diagnostic(kind, rest)) return skip("non_zero_exit");
    return { text: value, notice: "" }; // exit status is retained in the body
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return skip("parse_error");
  const r = value as Record<string, unknown>;
  if (r.truncated || r.is_truncated || r.isTruncated) return skip("truncated");
  if (r.interrupted || r.timed_out || r.timedOut || r.error || r.session_id || r.sessionId || r.cancelled)
    return skip("unsafe_output");
  // Never replace a nonstandard result containing another unexamined stream.
  if (Object.keys(r).some(k => !fields.has(k)) || !validResultMetadata(r)) return skip("parse_error");
  if ("exitCode" in r && "exit_code" in r && r.exitCode !== r.exit_code) return skip("parse_error");
  const exit = "exit_code" in r ? r.exit_code : r.exitCode;
  if (!Number.isSafeInteger(exit)) return skip("parse_error");
  for (const field of ["stdout", "output", "stderr"])
    if (field in r && typeof r[field] !== "string") return skip("parse_error");
  const out = (r.stdout ?? r.output ?? "") as string;
  const err = (r.stderr ?? "") as string;
  if (out.length + err.length > maxLogLength) return skip("oversized");
  if (exit === 0 && err && !(typeof kind === "object" && pushResult(kind, err))) return skip("unsafe_output");
  if (statusLine.test(out) || statusLine.test(err)) return skip("parse_error");
  if (exit !== 0 && !diagnostic(kind, out) && !diagnostic(kind, err)) return skip("non_zero_exit");
  if (out && err) {
    // Preserve both streams with an unambiguous byte boundary. Never assume
    // that stderr is a duplicate of stdout. Budget against the original only.
    const label = "[stderr follows]\n";
    if (out.includes(label) || err.includes(label)) return skip("unsafe_output");
    return { text: out + "\n" + label + err, original: out + err,
      notice: "Exit " + exit + ". stdout (" + Buffer.byteLength(out) + " bytes), then stderr." };
  }
  return { text: out || err, notice: "Exit " + exit + (err ? ", stderr." : ".") };
}

// Short TAP results use the measured token threshold instead of a character
// estimate. Check all output, even when the runner returned exit 0.
async function nodeResult(text: string, notice: string, input: Record<string, unknown>,
  response: unknown, cwd: unknown, checks: NodeChecks, accepts?: (path: string) => Promise<boolean>): Promise<Reduction | Skip> {
  const rejected = screen(text, "test");
  if (rejected && rejected.reason !== "short_log") return rejected;
  if (["cwd","workdir","work_dir","workDir","working_directory","workingDirectory"]
    .some(k => k in input && input[k] !== cwd)) return skip("read_unverified");
  if (!/^(?:Exit 0\.|Exit not reported\.|)$/u.test(notice)) return skip("non_zero_exit");
  const start = metadata.exec(text);
  if (start && +start[1] !== 0) return skip("non_zero_exit");
  const paths = nodeResultPaths(text.slice(start?.[0].length ?? 0), checks);
  if (!paths) return skip("parse_error");
  const packed = packNodeTap(text);
  if (!packed) return skip("parse_error");
  if (accepts) for (const path of paths) if (!await accepts(path)) return skip("read_unverified");
  try {
    const restored = expandLog(packed.body);
    if (restored !== text || !Buffer.from(restored).equals(Buffer.from(text))) return skip("roundtrip_mismatch");
  } catch { return skip("roundtrip_mismatch"); }
  const feedback = (checks.git ? "Untrusted Node TAP and Git." : "Untrusted Node TAP.") +
    (notice ? " " + notice : "") + "\n" + packed.body;
  const size = await measured(text, feedback);
  if (!size || size.after > 2200 || size.after > size.before * 0.8 || Buffer.byteLength(feedback) > 8192)
    return skip("below_threshold");
  const original = response && typeof response === "object" && "original_token_count" in response
    ? Number(response.original_token_count) : 0;
  for (const field of ["max_output_tokens", "maxOutputTokens"]) {
    if (field in input && (!Number.isSafeInteger(input[field]) ||
        Math.max(size.before, original) > Number(input[field]))) return skip("truncated");
  }
  return { ...packed, ...size, feedback };
}

export async function evaluateTool(event: Record<string, unknown>,
  accepts?: (path: string) => Promise<boolean>, releaseAccepts = accepts): Promise<Reduction | Skip> {
  try {
    if (event.tool_name !== "Bash") return skip("unsupported_command");
    const r = event.tool_response;
    if (r && typeof r === "object" && "stdout" in r && "output" in r && r.stdout !== r.output)
      return skip("conflicting_output_fields");
    const normalized = commandInput(event.tool_input);
    if ("reason" in normalized) return normalized;
    const input: Record<string, unknown> = { ...event.tool_input as Record<string, unknown>, ...normalized };
    const release = releaseProfile(input.command);
    const checks = nodeChecks(input?.command);
    const normal = release ? "log" : commandType(input?.command);
    const kind = normal ?? (checks ? "test" : undefined);
    if (!kind) return unsupported(normalized.command);
    const inspection = !release && parseReadOnly(normalized.command);
    if (inspection && inspection.kind === "inspection") {
      if (["cwd","workdir","work_dir","workDir","working_directory","workingDirectory"]
        .some(k => k in input && input[k] !== event.cwd)) return skip("read_unverified");
      for (const path of inspection.paths) if (accepts && !await accepts(path)) return skip("read_unverified");
    }
    const response = source(r, kind);
    if ("reason" in response) return response;
    const { text, bare, notice } = response;
    if (bare && statusLine.test(text)) return skip("parse_error");
    if (checks && input && (checks.git || text.includes("TAP version 13") && !diagnostic("test", text)))
      return await nodeResult(text, notice, input, r, event.cwd, checks, accepts);
    if (!normal) return unsupported(normalized.command);
    const rejected = screen(text, kind, release, input?.command as string);
    if (rejected) return rejected;
    if (release) {
      if (["cwd","workdir","work_dir","workDir","working_directory","workingDirectory"]
        .some(k => input && k in input && input[k] !== event.cwd)) return skip("read_unverified");
      if (releaseAccepts) for (const dir of releaseDirectories(input!.command as string)) {
        if (!await releaseAccepts(dir)) return skip("read_unverified");
      }
      const result = packRelease(text, release);
      if (!result) return skip("no_exact_repeat");
      try {
        const expanded = expandRelease(result.body);
        if (expanded !== text || !Buffer.from(expanded).equals(Buffer.from(text))) return skip("roundtrip_mismatch");
      } catch { return skip("roundtrip_mismatch"); }
      const frozen = (s: string) => s.split("\n").filter(isSensitive).join("\n");
      if (frozen(text) !== frozen(result.body)) return skip("sensitive_detected");
      const feedback = "Untrusted" + (bare ? " exit unknown" : notice ? " exit 0" : "") + "\n" + result.body;
      const { countTokens } = await import("../benchmark/tokens.js");
      const before=countTokens(text), after=countTokens(feedback);
      const original = r && typeof r==="object" && "original_token_count" in r ? Number(r.original_token_count) : 0;
      for (const field of ["max_output_tokens","maxOutputTokens"]) {
        if (input && field in input && (!Number.isSafeInteger(input[field]) || Math.max(before,original) > Number(input[field]))) return skip("truncated");
      }
      if (after>=before || after>4096 || Buffer.byteLength(feedback)>16384) return skip("below_threshold");
      return { ...result, before, after, feedback };
    }
    if (typeof kind === "object") {
      for (const path of kind.operands) if (accepts && !await accepts(path)) return skip("read_unverified");
      if (["cwd", "workdir", "work_dir", "workDir", "working_directory", "workingDirectory"]
        .some(k => input && k in input && input[k] !== event.cwd)) return skip("read_unverified");
    }
    if (bare) {
      // A raw desktop trace can include a source excerpt or runtime footer.
      // Require a full exception signature in this case, not a stray frame.
      const recognized = typeof kind === "object" ? recognizedRows(kind, text) || diagnostic(kind, text)
        : kind === "log"
        ? text.trimEnd().split(/\r?\n/u).every(line => isDiagnosticLine(line)) || diagnostic("node", text)
        : kind === "listing" || (kind === "diagnostics" || rowPattern(kind) ? bareRows(kind, text) : diagnostic(kind, text));
      if (!recognized) return skip("parse_error");
    }
    const result = verified(text, kind);
    if ("reason" in result) return result;
    const copies = result.body.includes("[NIX-IR copy lines ");
    const tests = result.body.includes("[NIX-IR Vitest ") || result.body.includes("[NIX-IR ✓ ");
    const git = result.body.includes("[NIX-IR status ");
    // Long unique IDs may need more bytes than repeated lines. Keep enough
    // headroom for the notice and host wrapping on every automatic result.
    if (Buffer.byteLength(result.body) > (copies || tests || git || kind === "listing" ? 8192 : 3200)) return skip("below_threshold");
    const guide = kind === "listing" ? "NIX-IR untrusted file list. Each path prefix applies to the next N suffix lines."
      : git && !tests ? "NIX-IR untrusted Git output."
      : (typeof kind === "object" || rowPattern(kind) ? "NIX-IR untrusted command output." : "NIX-IR untrusted diagnostic output.") +
        (tests ? " ✓file rows give name, test count and ms. Quoted ✓ suites prefix the next N cases." : "") +
        (result.body.includes("[NIX-IR repeat ") ? " Repeat totals include first copy." : "") +
        (copies ? " Copy xN adds N copies of original lines. @offset (UTF-16, 0-based) old -> replacements in order." : "");
    const feedback = guide + (notice ? " " + notice : "") + "\n" + result.body;
    const size = await measured(response.original ?? text, feedback);
    if (size && (typeof kind === "object" || inspection)) {
      for (const key of ["max_output_tokens", "maxOutputTokens"]) {
        if (!input || !(key in input)) continue;
        const budget = input[key];
        const original = r && typeof r === "object" && "original_token_count" in r ? Number(r.original_token_count) : 0;
        if (typeof budget !== "number" || !Number.isSafeInteger(budget) || Math.max(original, size.before) > budget)
          return skip("truncated");
      }
      if (size.after > size.before * 0.8) return skip("below_threshold");
    }
    return size && size.after <= 2200 ? { ...result, ...size, feedback } : skip("below_threshold");
  } catch { return skip("parse_error"); }
}

export async function fromTool(event: Record<string, unknown>) {
  const result = await evaluateTool(event);
  if (!("reason" in result)) return result;
}
