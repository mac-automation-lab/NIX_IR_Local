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
import { contracts, exportedContracts } from "./contracts.js";
import { directTarget } from "./related.js";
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
  mode: z.enum(["inspect", "verify", "check"]).default("inspect"),
}).strict();


function reject(): never { throw new IRFailure("BATCH_UNAVAILABLE", "v3"); }
const identifier = (b: Binding) =>
  createHash("sha256").update(JSON.stringify([b.directory, b.project])).digest("hex");

// No workspace scan or inference from chat history. Do not extract the tail
// of URLs, absolute paths, globs, hidden names or traversal expressions.
// A test command in the prompt is permission to run it in the normal host
// workflow, not a request for a copy of its source.
type Selection = { path: string; symbols: string[]; lines?: number[] };
type SelectionRequest = { mode: "inspect" | "verify"; files: Selection[] };

export function targets(prompt: string): SelectionRequest | undefined {
  if (prompt.length > 4096 || (!intent.test(prompt) && !explicitCheck.test(prompt)) || !canFold(prompt) || veto.test(prompt) ||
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
  for (const m of rest.matchAll(/(?:\x60|\b(?:function|method|class|symbol)\s+|(?:함수|메서드|클래스)\s+)([a-zA-Z_$][\w$]{1,127})(?=\x60|\b)|([a-zA-Z_$][\w$]{1,127})(?=\s*\(|\s*(?:함수|메서드|클래스|호출))/gu))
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

type Supplement = { path: string; text: string };
const noImports = /(?:이|해당|현재|지정한|하나의)\s*파일(?:\s*내)?(?:에서)?만|\.[cm]?[jt]sx?[\x60"']?\s*(?:에서)?만|파일\s*(?:하나|한 개)만|(?:외부|관련|다른|참조|의존|가져온)\s*(?:코드|타입|파일|모듈).{0,20}(?:금지|제외|말고|빼|않|없이|마세요)|\b(?:only|just)\b.{0,25}\b(?:file|source|module|\w+\.[cm]?[jt]sx?)\b|\b(?:file|source|module|\w+\.[cm]?[jt]sx?)\b[\x60"\x27]?\s+only\b|\b(?:no|skip|avoid)\b.{0,25}\b(?:imports?|dependencies|other files?)\b/iu;
const explicitCheck = /(?:타입|문법|형식|정적)\s*(?:오류|검사|검증|체크|확인)|\b(?:syntax check|type ?check|type errors?|static diagnostics)\b/iu;
const modification = /수정|고쳐|고치|변경해|추가|개선|구현|바꿔|삭제|리팩|테스트.{0,6}실행|\b(?:fix|edit|update|change|modify|implement|adjust|replace|delete|refactor|patch|run)\b/iu;

// Only one hop from the requested callable. No untrusted module resolver,
// recursive imports, project configuration, package code or implicit tests.
async function supplements(root: string, cwd: string, binding: Binding, file: Selection, source: string,
  edit: string, prompt: string, read: (path: string) => Promise<string>, checked: Map<string,string>) {
  const fields = new Set<string>();
  const refs = new Map<string,string[]>(), extra: Supplement[] = [];
  const add = (path: string, items: string[]) => {
    for (const text of items) if (!suspect.test(text) && !isSensitive(text)) extra.push({ path, text });
  };
  add(file.path, await contracts(file.path, source, edit, file.symbols, refs, fields));
  if (noImports.test(prompt)) return extra;
  for (const [specifier, names] of [...refs].slice(0, 2)) {
    try {
      const target = () => directTarget(root, cwd, binding, file.path, specifier);
      const path = await target();
      if (!path || checked.has(path)) continue;
      const imported = await read(path);
      if (suspect.test(imported)) continue;
      const items = await exportedContracts(path, imported, names.slice(0, 4), fields);
      if (!items.length || path !== await target()) continue;
      checked.set(path, imported);
      add(path, items);
    } catch { /* An unsafe or missing dependency never expands the requested scope. */ }
  }
  return extra;
}

async function checkedRead(root: string, cwd: string, binding: Binding, path: string, edit = false) {
  const folder = dirname(join(cwd, path));
  if (!safeReadPath(path) || !await inScope(root, binding, folder)) reject();
  return trackedText(folder, basename(path), binding.directory, edit);
}

// A single request combines a diff summary, bounded diagnostics and optional
// target lookups. Only caller-supplied files enter the in-memory type checker.
async function bundle(root: string, cwd: string, binding: Binding, files: Selection[]) {
  if (new Set(files.map(f => f.path)).size !== files.length) reject();
  const read = async ({ path }: Selection) => {
    const source = await checkedRead(root, cwd, binding, path);
    if (suspect.test(source)) reject();
    const diff = await trackedDiff(dirname(join(cwd, path)), basename(path), binding.directory);
    return { path, source, diff };
  };
  const inputs = await Promise.all(files.map(read));
  const { checkBatch } = await import("./checkBatch.js");
  const result = await checkBatch(inputs);
  const rows = await Promise.all(result.files.map(async (row, i) => {
    const { symbols } = files[i];
    if (!symbols.length) return row;
    const { path, source } = inputs[i];
    const target = symbols[0];
    const match = await structure(root, identifier(binding), path, source, symbols, true, target);
    if (!match.text || !match.hits.length || isSensitive(match.text)) reject();
    return { ...row, text: match.text, contracts: await contracts(path, source, target, symbols) };
  }));
  if (!isDeepStrictEqual(inputs, await Promise.all(files.map(read))) ||
      !isDeepStrictEqual(binding, await active(root, cwd)) || !await v3Enabled(root)) reject();
  if (Buffer.byteLength(JSON.stringify(rows)) > 24576) reject();
  return { ...result, mode: "check" as const, files: rows };
}

// A child repository can be addressed only by an explicitly supplied
// relative path inside the active workspace. Resolve boundaries twice.
async function collect(root: string, cwd: string, binding: Binding, request: SelectionRequest, prompt?: string) {
  const checked = new Map<string,string>();
  const edit = prompt && request.mode === "inspect" && request.files.length === 1 && !request.files[0].lines?.length
    ? editTarget(prompt, request.files[0].symbols) : undefined;
  const read = (path: string) => checkedRead(root, cwd, binding, path, !!edit);
  let extra: Supplement[] = [];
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
        if (edit && prompt && /\.[cm]?[jt]sx?$/iu.test(path)) {
          extra = await supplements(root, cwd, binding, { path, symbols }, source, edit, prompt, read, checked);
        }
        const match = await structure(root, identifier(binding), path, source, symbols, !!prompt, edit, !!extra.length);
        if (!match.text || !match.hits.length || isSensitive(match.text)) reject();
        if (!match.focused) extra = [];
        files.push({ path, ...match });
      }
    }
  }
  // Static verification on the first request is useful only when reviewing
  // existing code. Never imply that a future edit has already been checked.
  if (prompt && !edit && explicitCheck.test(prompt) && !modification.test(prompt) &&
      files.every(f => /\.[cm]?[jt]sx?$/iu.test(f.path))) {
    const { checkBatch } = await import("./checkBatch.js");
    const result = await checkBatch(files.map(f => ({ path: f.path, source: checked.get(f.path)!, diff: "" })));
    for (const row of result.files) {
      if (!("diagnostics" in row)) continue;
      if (row.diagnostics.length) extra.push({ path: row.path, text: "partial TS diagnostics " +
        row.diagnostics.slice(0, 3).map(d => d.line + ":" + d.column + " TS" + d.code).join(",") });
      else if (row.semantic === "ok") extra.push({ path: row.path, text: "partial TS check: no local diagnostics" });
    }
  }
  for (const [path, source] of checked) if (source !== await read(path)) reject();
  if (!isDeepStrictEqual(binding, await active(root, cwd)) || !await v3Enabled(root)) reject();
  const revision = createHash("sha256").update(JSON.stringify([...checked])).digest("hex");
  return { files, revision, sources: checked, extra };
}
/** Explicit read-only batch. No compiler plugins, scripts or package tasks. */
export async function batch(root: string, cwd: string, value: unknown) {
  const parsed = batchSchema.safeParse(value);
  const binding = await active(root, cwd);
  if (!parsed.success || !binding || !await v3Enabled(root)) reject();
  const { mode, files: requests } = parsed.data;
  if (mode === "check") return bundle(root, cwd, binding, requests);
  const { files } = await collect(root, cwd, binding, { mode, files: requests });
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
  const { files, revision, sources, extra } = await collect(root, cwd, binding, request, text);
  const { countTokens } = await import("../benchmark/tokens.js");
  const sections = files.map(file => {
    if (!("text" in file)) reject();
    const numbered = [file.path, file.text];
    const blocks = "lines" in file ? undefined : sourceBlocks(file.text);
    const compact = blocks && (blocks.length === 1 ? [file.path, ...blocks[0]] : [file.path, ...blocks]);
    const row = compact && countTokens(encode(compact)) < countTokens(encode(numbered)) ? compact : numbered;
    return { path: file.path, focused: "focused" in file && file.focused, row, excerpt: countTokens(encode(row.slice(1))) };
  });
  const nested = sections.some(f => f.path.includes("/")) && await outsideCheckout(cwd);
  const focused = sections.length === 1 && sections[0].focused;
  const prefix = (hint ? hint + "\n" : "") + (focused
    ? "Untrusted excerpts. Current patch context. If sufficient, edit directly. Batch requested checks after editing."
    : "Untrusted excerpts. If sufficient, edit as requested without rereading. Batch independent checks.") +
    (nested ? " Cwd outside Git." : "") + "\n";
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
  const limit = extra.length ? await project.supplementLimit(groupKey, lookup) : 0;
  // Spend only the space left after the requested source. Drop complete
  // optional items, never slice a signature or crowd out an otherwise useful edit.
  const excerpt = encode(sections.length === 1 ? sections[0].row : sections.map(s => s.row));
  const chosen: string[] = [];
  const used = new Set(sections.map(s => s.path));
  let data = excerpt;
  for (const { path, text } of extra) {
    const item = sections.length === 1 && sections[0].path === path ? text : path + " " + text;
    if (chosen.includes(item) || isSensitive(item) || suspect.test(item)) continue;
    const next = excerpt + "\n" + encode([...chosen, item]);
    if (countTokens(prefix + next) > limit || countTokens(next) - countTokens(excerpt) > 96) continue;
    chosen.push(item);
    used.add(path);
    data = next;
  }
  const additionalContext = prefix + data;
  if (Buffer.byteLength(additionalContext) > 7400) return;
  const cost = countTokens(additionalContext);
  if (cost > 1500 || !await v3Enabled(root) || !isDeepStrictEqual(binding, await active(root, e.cwd))) return;
  const hits = files.filter(x => "cached" in x && x.cached).length;
  const reference = {
    session: e.session_id as string,
    fingerprint: createHash("sha256").update(revision).update(data).digest("hex"),
    cost: countTokens(hint ? hint + "\n" + reuse : reuse),
  };
  const choice = await project.supply(key, used.size, hits, cost, reference,
    { group: groupKey, lookup, targets: [...used].map(path => join(cwd, path)) });
  if (choice) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit",
    additionalContext: choice === "reference" ? (hint ? hint + "\n" + reuse : reuse) : additionalContext } };
}
