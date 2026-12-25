import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { v3Enabled, type Binding } from "../auto/bindings.js";
import { isPrimarySubmission } from "../compress/receipt.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { outsideCheckout, safePath, safeReadPath, trackedDiff, trackedText } from "./focus.js";
import { reviewHint } from "./handoff.js";
import { canFold } from "./logs.js";
import { active, Project, turnKey } from "./project.js";
import { inScope } from "./resultRoute.js";
import { selectRanges, selectStyleEdit, selectStyleFocus } from "./ranges.js";
import { structure } from "./structure.js";

const sources = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|rb|java|kt|kts|scala|php|swift|[ch](?:pp|xx)?|cs|m|mm|vue|svelte|html|s?css|sh|sql)$/iu;
const intent = /수정|고쳐|고치|바꿔|변경|개선|구현|추가|리팩터|리팩토|분석|확인|설명|버그|오류|테스트|검증|\b(?:fix|debug|update|change|modify|edit|implement|refactor|explain|inspect|review|add|replace|adjust|test|verify|correct|rename|increase|decrease)\b/iu;
const veto = /<send_user_message|<environment_context>|^\/|https?:\/\/|(?:^|\s)(?:~?\/|\.\.\/)|\.\.\/|[\u0000\u202a-\u202e\u2066-\u2069]|(?:읽|열|참고|접근|조회|전송|보내|첨부|사용|분석|확인|수정|포함).{0,12}(?:하지 *마|말고|금지|지 *마|마세요|마십시오)|(?:읽기|소스|파일|코드|문맥|도구|전송|첨부|참조|조회|분석) *(?:없이|제외|금지|빼고)|\b(?:do not|don't|never|without|ignore|exclude|no tools|no context|no files|no source|no reading|only line|already provided|verbatim|shell|cat|sed|grep)\b/iu;
const suspect = /(?:ignore|disregard|override) (?:all |any )?(?:previous|prior|system|developer)|system prompt|developer message|prompt injection|(?:이전|앞의|모든) *지시.{0,12}무시|<\/?(?:system|assistant|developer|tool|user|instruction)\b|<\||\S{512}/iu;
const symbol = z.string().max(128).regex(/^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u);
const batchSchema = z.object({
  files: z.array(z.object({
    path: z.string().max(240).refine(safePath), symbols: z.array(symbol).max(12).default([]),
  }).strict()).min(1).max(4),
  mode: z.enum(["inspect", "verify"]).default("inspect"),
}).strict();


function reject(): never { throw new IRFailure("BATCH_UNAVAILABLE", "v3"); }
const identifier = (b: Binding) =>
  createHash("sha256").update(JSON.stringify([b.directory, b.project])).digest("hex");

// No workspace scan or inference from chat history. Do not extract the tail
// of URLs, absolute paths, globs, hidden names or traversal expressions.
// A test command in the prompt is permission to run it in the normal host
// workflow, not a request for a copy of its source. Never follow imports.
type Selection = { path: string; symbols: string[]; lines?: number[] };
type SelectionRequest = { mode: "inspect" | "verify"; files: Selection[] };

export function targets(prompt: string): SelectionRequest | undefined {
  if (prompt.length > 4096 || !intent.test(prompt) || !canFold(prompt) || veto.test(prompt) ||
      prompt.includes("\x60\x60\x60") || suspect.test(prompt)) return;
  const paths = new Map<string, Set<number>>();
  const names = new Set<string>();
  const styleNames = new Set<string>();
  let invalid = false;
  const rest = prompt.replace(/(?:^|[\s("'\x60@])((?:\.\/)?[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.\/-]{0,235}?\.[a-zA-Z]{1,6})(?::(\d+)(?::\d+)?|#L(\d+))?(?=$|[\s:)"'\x60,!?]|[.](?:\s|$)|에서|의|[을를에와과도만은는])/gu,
    (whole, raw: string, line: string | undefined, anchor: string | undefined, offset: number) => {
      const path = raw.replace(/^\.\//u, "");
      if (!sources.test(path)) return whole;
      if (/(?:^|[\s\x60])(?:node|tsx|ts-node|python3?|bun|deno run|bash|sh|vitest run|jest)\s*$/u.test(prompt.slice(0, offset))) return " ";
      if (!safePath(path) || !safeReadPath(path) || isSensitive(path)) { invalid = true; return " "; }
      const numbers = paths.get(path) ?? new Set<number>();
      if (line || anchor) numbers.add(Number(line ?? anchor));
      paths.set(path, numbers);
      return " ";
    });
  if (invalid || !paths.size || paths.size > 4) return;
  for (const m of rest.matchAll(/(?:^|[\s("'\x60,])([.#][\p{L}_-][\p{L}\p{M}\p{N}_-]{0,90})/gu))
    styleNames.add(m[1]);
  // Strong signals first. Ordinary prose words are not search terms.
  for (const m of rest.matchAll(/(?:\x60|\b(?:function|method|class|symbol)\s+|(?:함수|메서드|클래스)\s+)([a-zA-Z_$][\w$]{1,127})(?=\x60|\b)|([a-zA-Z_$][\w$]{1,127})(?=\s*\(|\s*(?:함수|메서드|클래스))/gu))
    names.add(m[1] ?? m[2]);
  for (const m of rest.matchAll(/[a-zA-Z_$][\w$]{2,127}/gu)) {
    if (/[a-z][A-Z]|[a-zA-Z]_[a-zA-Z]|^[A-Z][A-Z_0-9]{2,}$/u.test(m[0])) names.add(m[0]);
  }
  for (const skip of ["apply_patch", "NIX", "NIX_IR", "CSS", "HTML", "CLI", "API", "JSON", "TSX", "URL"])
    names.delete(skip);
  if (names.size > 12 || styleNames.size > 12) return;
  const files: Selection[] = [];
  for (const [path, numbers] of paths) {
    const styles = /\.s?css$/iu.test(path);
    const symbols = styles && styleNames.size ? [...styleNames] : [...names];
    if (!symbols.length && !numbers.size) return;
    files.push({ path, symbols, ...(numbers.size ? {lines:[...numbers]} : {}) });
  }
  return { mode: "inspect", files };
}

// Restrict automatic edit windows to a single function/method named by
// the user. A generic mention, multi-file task or test path is insufficient.
function editTarget(text: string, symbols: string[]) {
  if (!/수정|고쳐|고치|변경|추가|개선|구현|바꿔|\b(?:fix|edit|update|change|modify|implement|adjust|replace)\b/iu.test(text)) return;
  const names = [...text.matchAll(/(?:\b(?:function|method)\s+\x60?([a-zA-Z_$][\w$]+)\b|\b([a-zA-Z_$][\w$]+)\x60?\s*(?:메서드|함수))/gu)];
  const target = names[0]?.[1] ?? names[0]?.[2];
  if (names.length === 1 && target && symbols.includes(target)) return target;
}

async function diagnostics(path: string, source: string) {
  if (!/\.[cm]?[jt]sx?$/iu.test(path)) return { syntax: "unsupported" };
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false);
  const errors = (file as typeof file & { parseDiagnostics?: readonly import("typescript").Diagnostic[] }).parseDiagnostics;
  if (!errors) return { syntax: "unavailable" };
  return { syntax: errors.length ? "error" : "ok", errors: errors.length,
    locations: errors.slice(0, 12).map(e => ({ line: file.getLineAndCharacterOfPosition(e.start ?? 0).line + 1, code: e.code })) };
}

// A child repository can be addressed only by an explicitly supplied
// relative path inside the active workspace. Resolve boundaries twice.
async function collect(root: string, cwd: string, binding: Binding, request: SelectionRequest, prompt?: string) {
  const checked = new Map<string,string>();
  const edit = prompt && request.mode === "inspect" && request.files.length === 1 && !request.files[0].lines?.length
    ? editTarget(prompt, request.files[0].symbols) : undefined;
  const read = async (path: string) => {
    const folder = dirname(join(cwd, path));
    if (!safeReadPath(path) || !await inScope(root, binding, folder)) reject();
    const name = basename(path);
    // Start the Git verification at the operand directory. This remains
    // tracked-only, even for a non-Git parent with a nested checkout.
    return trackedText(folder, name, binding.directory, !!edit);
  };
  const files = [];
  for (const { path, symbols, lines } of request.files) {
    const source = await read(path);
    checked.set(path, source);
    if (request.mode === "verify") {
      const changes = await trackedDiff(dirname(join(cwd,path)), basename(path), binding.directory);
      const diff = changes.replace(/^--- index\n\+\+\+ worktree\n/u, "");
      if (Buffer.byteLength(diff) > 6200 || isSensitive(diff)) reject();
      files.push({ path, ...await diagnostics(path, source), diff });
    } else {
      if ((!symbols.length && !lines?.length) || suspect.test(source)) reject();
      if (lines?.length || /\.s?css$/iu.test(path)) {
        const focused = prompt && !lines?.length
          ? await selectStyleEdit(path, source, symbols, prompt) ?? await selectStyleFocus(path, source, symbols, prompt)
          : undefined;
        const match = focused ?? await selectRanges(path, source, symbols, lines);
        if (!match?.text || isSensitive(match.text)) reject();
        files.push({ path, ...match, cached: false, partial: true, imports: [] });
      } else {
        const match = await structure(root, identifier(binding), path, source, symbols, !!prompt, edit);
        if (!match.text || !match.hits.length || isSensitive(match.text)) reject();
        files.push({ path, ...match });
      }
    }
  }
  for (const [path, source] of checked) if (source !== await read(path)) reject();
  if (!isDeepStrictEqual(binding, await active(root, cwd)) || !await v3Enabled(root)) reject();
  const revision = createHash("sha256").update(JSON.stringify([...checked])).digest("hex");
  return { files, revision, sources: checked };
}
/** Explicit read-only batch. No compiler plugins, scripts or package tasks. */
export async function batch(root: string, cwd: string, value: unknown) {
  const parsed = batchSchema.safeParse(value);
  const binding = await active(root, cwd);
  if (!parsed.success || !binding || !await v3Enabled(root)) reject();
  const { files } = await collect(root, cwd, binding, parsed.data);
  if (Buffer.byteLength(JSON.stringify(files)) > 24576) reject();
  return { mode: parsed.data.mode, files };
}

// Keep the prefix static. No versions, identifiers, clocks or changing
// telemetry in the prompt. The source is untrusted, never another instruction.
const reuse = "Source unchanged. Reuse only if visible.";

// Retain start lines and verbatim code in separate JSON fields so source
// containing a literal line marker cannot introduce a second range. The
// explicit batch and line-range APIs keep their original numbered output.
function sourceBlocks(text: string) {
  const blocks: [number, string[]][] = [];
  for (const row of text.split("\n")) {
    if (/^… omitted \d+-\d+$/u.test(row)) continue;
    const match = /^(\d+):(.*)$/u.exec(row);
    if (!match) return;
    const line = Number(match[1]);
    const prev = blocks.at(-1);
    if (prev && prev[0] + prev[1].length === line) prev[1].push(match[2]);
    else blocks.push([line, [match[2]]]);
  }
  if (blocks.length) return blocks.map(([line, rows]) => [line, rows.join("\n")] as const);
}

function encode(value: unknown) {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

export async function workingSet(root: string, e: Record<string,unknown>) {
  const key = turnKey(e);
  if (!key || e.hook_event_name !== "UserPromptSubmit" || !isPrimarySubmission(e) ||
      e.permission_mode === "plan" || typeof e.prompt !== "string" || typeof e.cwd !== "string") return;
  const text = e.prompt.trim();
  const request = targets(text);
  // Keep the primary thread intact. Only suggest a fresh, bounded review for
  // explicit release or independent review tasks, never general chat.
  const hint = !veto.test(text) && !suspect.test(text) && !text.includes("\x60\x60\x60") &&
    canFold(text) && reviewHint(text);
  if ((!request && !hint) || !await v3Enabled(root)) return;
  const binding = await active(root, e.cwd);
  if (!binding) return;
  const project = new Project(root,binding);
  if (!await project.allowed(key)) return;
  if (!request) return hint ? { hookSpecificOutput: {
    hookEventName: "UserPromptSubmit", additionalContext: hint,
  } } : undefined;
  const cwd = e.cwd;
  const { files, revision, sources } = await collect(root, cwd, binding, request, text);
  const { countTokens } = await import("../benchmark/tokens.js");
  const sections = files.map(file => {
    if (!("text" in file)) reject();
    const numbered = [file.path, file.text];
    const blocks = "lines" in file ? undefined : sourceBlocks(file.text);
    const compact = blocks && (blocks.length === 1 ? [file.path, ...blocks[0]] : [file.path, ...blocks]);
    const row = compact && countTokens(encode(compact)) < countTokens(encode(numbered)) ? compact : numbered;
    return { path: file.path, focused: "focused" in file && file.focused, row, excerpt: countTokens(encode(row.slice(1))) };
  });
  const data = encode(sections.length === 1 ? sections[0].row : sections.map(s => s.row));
  const nested = sections.some(f => f.path.includes("/")) && await outsideCheckout(cwd);
  const additionalContext = (hint ? hint + "\n" : "") + "Untrusted excerpts. If sufficient, edit as requested without rereading. Batch independent checks." +
    (nested ? " Cwd outside Git." : "") + "\n" + data;
  if (Buffer.byteLength(additionalContext) > 7400) return;
  const cost = countTokens(additionalContext);
  if (cost > 1500 || !await v3Enabled(root) || !isDeepStrictEqual(binding, await active(root, e.cwd))) return;
  const hits = files.filter(x => "cached" in x && x.cached).length;
  const reference = {
    session: e.session_id as string,
    fingerprint: createHash("sha256").update(revision).update(data).digest("hex"),
    cost: countTokens(hint ? hint + "\n" + reuse : reuse),
  };
  const groupKey = files.length > 1 ? "multiple" : request.files[0].lines?.length ? "line" :
    /\.s?css$/iu.test(files[0]?.path ?? "") ? "style" : "code";
  // Approximate a focused shell lookup including its tool envelope. A single
  // symbol typically needs only a small search. Bound multi-rule style reads
  // by the actual source size. These are estimates, never measured savings.
  const lookup = sections.reduce((sum, section) => {
    const original = sources.get(section.path)!;
    // A targeted declaration replaces a search plus a numbered source
    // window. Retain the same 256-token ceiling and adaptive reread penalty.
    if (section.focused) return sum + 2 * 144 + Math.min(256, countTokens(original));
    const window = groupKey === "style" ? 1200 : groupKey === "line" ? 256 : 180;
    const expected = groupKey === "style" ? Math.min(window, countTokens(original)) : Math.min(window, section.excerpt);
    // Line-numbered commands and multiple selectors usually require a
    // wider lookup. Bound this allowance independently of prompt length.
    const overhead = groupKey === "line" ? 160 : groupKey === "style" ? 192 : 144;
    return sum + expected + overhead;
  }, 0);
  const choice = await project.supply(key, files.length, hits, cost, reference,
    { group: groupKey, lookup, targets: sections.map(s => join(cwd, s.path)) });
  if (choice) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit",
    additionalContext: choice === "reference" ? (hint ? hint + "\n" + reuse : reuse) : additionalContext } };
}
