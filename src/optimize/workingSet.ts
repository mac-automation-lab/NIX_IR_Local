import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { v3Enabled, type Binding } from "../auto/bindings.js";
import { isPrimarySubmission } from "../compress/receipt.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { outsideCheckout, safePath, safeReadPath, trackedDiff, trackedText } from "./focus.js";
import { developmentHint, parentPreference, reviewHint } from "./handoff.js";
import { canFold } from "./logs.js";
import { active, Project, turnKey } from "./project.js";
import { inScope } from "./resultRoute.js";
import { selectRanges, selectStyleEdit, selectStyleFocus } from "./ranges.js";
import { contracts, exportedContracts } from "./contracts.js";
import { directTarget } from "./related.js";
import { structure } from "./structure.js";
import { editBatch, guardedEdit, nodeTestPlan, nodeAdvice, uiCheck, type BrowserHint } from "./editBatch.js";
import { excerptBase } from "./excerptReads.js";
import { testSelector, fromTest } from "./testTarget.js";
import { locate } from "./locator.js";
import { editIntent, focusedPlan, type EditFocus } from "./editIntent.js";
import { sqlRanges } from "./sqlRanges.js";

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
type Selection = { path: string; symbols: string[]; lines?: number[]; named?: string };
type SelectionRequest = { mode: "inspect" | "verify"; files: Selection[]; focus?: EditFocus };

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
  // The literal filename has already been stripped. A generic "JSON" is
  // useful as a column type for a schema edit, not as a JS identifier.
  if (paths.size === 1) {
    const [[path, lines]] = paths;
    const focus = !lines.size && !/(?:함수|메서드|클래스|\b(?:function|class|method)\b)/iu.test(rest) &&
      editIntent(rest, path);
    if (focus) return { mode: "inspect", files: [{ path, symbols: focus.terms }], focus };
  }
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
  // Associate each named edit with its own explicit path. Short call syntax
  // selects a unique callable only, never an inferred file or dependency.
  if (modification.test(prompt) && files.every(f => !f.lines && /\.[cm]?[jt]sx?$/u.test(f.path))) {
    const pairs = files.map(f => {
      const index = prompt.indexOf(f.path);
      if (index < 0 || index !== prompt.lastIndexOf(f.path)) return;
      const suffix = prompt.slice(index + f.path.length);
      const m = /^(?:\x60)?(?:의|에서|:)?\s+(?:(?:function|method)\s+\x60?([a-zA-Z_$][\w$]+)\b|\x60?([a-zA-Z_$][\w$]+)\x60?\s*(?:함수|메서드))/u.exec(suffix);
      if (m) return files.length > 1 ? m[1] ?? m[2] : undefined;
      const call = /^\x60?(?:의|에서|:)?\s+(?:\x60([a-zA-Z_$][\w$]+)(?:\(\))?\x60|([a-zA-Z_$][\w$]+)\(\))(?=$|[\s.,!?]|[가-힣])/u.exec(suffix);
      return call?.[1] ?? call?.[2];
    });
    if (pairs.every((name,i) => name && files[i].symbols.includes(name)))
      files.forEach((file,i) => { file.named = pairs[i]; });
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
  edit: string, prompt: string, read: (path: string) => Promise<string>, checked: Map<string,string>,
  scope?: { explicit: Set<string>; remaining: number }) {
  const fields = new Set<string>();
  const refs = new Map<string,string[]>(), extra: Supplement[] = [];
  const add = (path: string, items: string[]) => {
    for (const text of items) if (!suspect.test(text) && !isSensitive(text)) extra.push({ path, text });
  };
  add(file.path, await contracts(file.path, source, edit, file.symbols, refs, fields, !!scope));
  if (noImports.test(prompt) || scope?.remaining === 0) return extra;
  for (const [specifier, names] of [...refs].slice(0, 2)) {
    if (scope && scope.remaining <= 0) break;
    try {
      const target = () => directTarget(root, cwd, binding, file.path, specifier);
      const path = await target();
      if (!path || checked.has(path) || scope?.explicit.has(path)) continue;
      if (scope) scope.remaining--;
      const imported = await read(path);
      if (suspect.test(imported)) continue;
      const items = await exportedContracts(path, imported, names.slice(0, 4), fields);
      if (!items.length || path !== await target()) continue;
      checked.set(path, imported);
      // A signature mentioning a requested identifier is more useful
      // than unrelated helper calls already visible in the excerpt.
      const requested = scope && items.filter(item =>
        item.match(/[a-zA-Z_$][\w$]*/gu)?.some(name => file.symbols.includes(name)));
      add(path, requested && requested.length ? requested : items);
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
async function collect(root: string, cwd: string, binding: Binding, request: SelectionRequest, prompt?: string, fromSuite = false) {
  const checked = new Map<string,string>();
  const edit = prompt && !request.files[0].named && request.mode === "inspect" && request.files.length === 1 && !request.files[0].lines?.length
    ? editTarget(prompt, request.files[0].symbols) : undefined;
  const read = (path: string) => checkedRead(root, cwd, binding, path,
    !!edit || request.files.some(f => f.path === path && !!f.named));
  const plan = request.focus ? focusedPlan(request.focus) :
    prompt && request.mode === "inspect" && request.files.every(f => f.named || edit)
      ? editBatch(prompt, "source") : undefined;
  const scope = plan ? { explicit: new Set(request.files.map(f => f.path)), remaining: fromSuite ? 0 : 2 } : undefined;
  let extra: Supplement[] = [];
  const files = [];
  for (const { path, symbols, lines, named } of request.files) {
    const source = await read(path);
    checked.set(path, source);
    if (request.mode === "verify") {
      const changes = await trackedDiff(dirname(join(cwd,path)), basename(path), binding.directory);
      const diff = changes.replace(/^--- index\n\+\+\+ worktree\n/u, "");
      if (Buffer.byteLength(diff) > 6200 || isSensitive(diff)) reject();
      files.push({ path, ...await diagnostics(path, source), diff });
    } else {
      if ((!symbols.length && !lines?.length) || suspect.test(source)) reject();
      if (request.focus?.kind === "sql") {
        const ranges = sqlRanges(source, symbols);
        if (!ranges?.length || isSensitive(source)) reject();
        // Keep whole blocks, with original line coordinates, so the same
        // bytes can back a later verified range read. Never slice SQL.
        const rows = source.split("\n");
        const text = ranges.flatMap(({ start, end }) => rows.slice(start - 1, end)
          .map((line, i) => (start + i) + ":" + line.replace(/\r$/u, ""))).join("\n");
        if (isSensitive(text)) reject();
        files.push({ path, text, cached: false, partial: true, imports: [], focused: true });
      } else if (lines?.length || /\.s?css$/iu.test(path)) {
        const focused = prompt && !lines?.length
          ? await selectStyleEdit(path, source, symbols, prompt) ?? await selectStyleFocus(path, source, symbols, prompt)
          : undefined;
        const match = focused ?? await selectRanges(path, source, symbols, lines);
        if (!match?.text || isSensitive(match.text)) reject();
        files.push({ path, ...match, cached: false, partial: true, imports: [] });
      } else {
        const target = edit ?? (plan ? named : undefined);
        if (target && prompt && /\.[cm]?[jt]sx?$/iu.test(path)) {
          extra.push(...await supplements(root, cwd, binding, { path, symbols }, source, target, prompt, read, checked, scope));
        }
        const match = await structure(root, identifier(binding), path, source, named && request.files.length > 1 ? [named] : symbols,
          !!prompt, edit ?? named, !!extra.length || !!named);
        if (named && !match.focused) reject();
        if (!match.text || !match.hits.length || isSensitive(match.text)) reject();
        if (!match.focused) extra = [];
        if (request.focus?.kind === "field" && symbols.some(s => !match.hits.includes(s))) reject();
        files.push({ path, ...match, ...(request.focus && { focused: true }) });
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
  return { files, revision, sources: checked, extra, plan };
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

// A full named declaration can still exceed the admission budget. Allow
// one unambiguous secondary identifier or error tag from the request to
// anchor a shorter window. Keep start lines, gaps and source bytes explicit.
function anchoredWindow(text: string, names: string[], target: string, tight = false) {
  const blocks = sourceBlocks(text);
  if (blocks?.length !== 1) return;
  const [start,body] = blocks[0];
  const lines = body.split("\n");
  const wanted = new Set(names.filter(n => n !== target && n.length >= 4));
  if (!wanted.size || lines.length < 7) return;
  const rows = lines.flatMap((line,i) => i && line.match(/[a-zA-Z_$][\w$]*/gu)?.some(n => wanted.has(n)) ? [i] : []);
  if (rows.length !== 1) return;
  // The optional small window is only for directed edits. A signature
  // split across lines or a non-unique anchor cannot prove an edit point.
  if (tight && (!/\{\s*$/u.test(lines[0]) || !lines[0].includes(target) ||
      rows[0] < 3 || rows[0] + 1 >= lines.length)) return;
  const radius = tight ? 1 : 2;
  const from = Math.max(1,rows[0]-radius), to = Math.min(lines.length,rows[0]+radius+1);
  return [[start,lines[0]],[start+from,lines.slice(from,to).join("\n")]];
}

// Offer a single explicit command only for several requested package checks.
// The model still decides whether executing project scripts is authorized.
function verificationHint(text: string) {
  if (text.length > 600 || !/(?:실행|돌려|검증해|확인해|\brun\b)/iu.test(text) ||
      /(?:하지|말고|금지|제외|없이|대신|취소|마세요|[;&|<>]|\s--?|\b(?:skip|avoid|only|except|not)\b)/iu.test(text)) return;
  if (!/^(?:run\s+)?pnpm\s+(?:run\s+)?(?:typecheck|test|build|plugin:verify)(?:\s*(?:,|와|과|그리고|and)\s*pnpm\s+(?:run\s+)?(?:typecheck|test|build|plugin:verify)){1,3}(?:\s*(?:실행|돌려|검증해|확인해)(?:해)?\s*(?:줘|주세요)?)?[.!]?$/u.test(text)) return;
  const keys = {typecheck:"types",test:"test",build:"build","plugin:verify":"verify"};
  const names = [...text.matchAll(/\bpnpm\s+(?:run\s+)?(typecheck|test|build|plugin:verify)(?=$|[,.!，\x60]|\s)/gu)];
  if (names.length < 2 || names.length > 4 || names.length !== text.match(/\bpnpm\b/gu)?.length) return;
  const checks = names.map(m=>keys[m[1] as keyof typeof keys]);
  if (new Set(checks).size !== checks.length || /[\/\\]|\.[a-zA-Z]/u.test(text)) return;
  return "For authorized checks in a trusted Git project, batch equivalent scripts via node ~/plugins/nix-ir-local/auto.cjs checks (stdin " +
    JSON.stringify({checks}) + "). Wait for exit and inspect failures.";
}

// A hint about directory presence only. No PATH lookup, executable probes,
// package loading, browsing, or recursion into dependencies. An absent local
// directory does not imply that the host has no browser capability.
async function browserHint(root: string, cwd: string, binding: Binding): Promise<BrowserHint> {
  const modules = join(cwd,"node_modules");
  try {
    if (!await inScope(root,binding,cwd)) return "unknown";
    const found = await lstat(modules).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!found) return "no-local";
    if (!found.isDirectory() || !await inScope(root,binding,modules)) return "unknown";
    for (const name of ["playwright","puppeteer"] as const) {
      const dir = join(modules,name);
      if ((await lstat(dir).catch(()=>undefined))?.isDirectory() && await inScope(root,binding,dir)) return name;
    }
  } catch { /* denied, missing or changing workspace */ }
  return "unknown";
}

export async function workingSet(root: string, e: Record<string,unknown>) {
  const key = turnKey(e);
  if (!key || e.hook_event_name !== "UserPromptSubmit" || !isPrimarySubmission(e) ||
      e.permission_mode === "plan" || typeof e.prompt !== "string" || typeof e.cwd !== "string") return;
  const text = e.prompt.trim();
  let request = targets(text);
  // Priority: explicit workflow, opted-in locator, then general edit guidance.
  const safe = !veto.test(text) && !suspect.test(text) && !text.includes("\x60\x60\x60") && canFold(text);
  const explicit = safe && (reviewHint(text) || (!request && verificationHint(text)));
  // A request covering several files often includes a new, untracked test.
  // Do not infer its content or spend a separate model call on file discovery.
  const nodePlan = safe && !explicit && (!request || (request.mode === "inspect" &&
    !request.files.some(f => f.lines))) && nodeTestPlan(text);
  const staticPlan = nodePlan && (!request || (request.files.length > 1 && !request.files.some(f => f.named)));
  if (staticPlan) request = undefined;
  const candidate = !nodePlan && !request && !explicit && text.length <= 512 && !veto.test(text) && !suspect.test(text) &&
    !/[\/\\:@#]|\w\.\w|\x60\x60|금지|말고|마세요|제외|없이|\b(?:only|except|skip|avoid)\b/iu.test(text) &&
    canFold(text) && intent.test(text) && [...text.matchAll(/(?:\bfunction\s+\x60?([a-zA-Z_$][\w$]+)\b|\b([a-zA-Z_$][\w$]+)\x60?\s*함수)/gu)];
  const lookupName = candidate && candidate.length === 1 && (candidate[0][1] ?? candidate[0][2]);
  const selector = !nodePlan && safe && !request && !explicit && !noImports.test(text) ? testSelector(text) : undefined;
  let hint = explicit || (staticPlan && nodePlan) || (safe && !request && !lookupName && developmentHint(text));
  if ((!request && !hint && !lookupName && !selector) || !await v3Enabled(root)) return;
  const binding = await active(root, e.cwd);
  if (!binding) return;
  const project = new Project(root,binding);
  if (!await project.allowed(key)) return;
  if (nodePlan && typeof e.session_id === "string") {
    // Never skip an explicitly requested read or supply new file contents
    // based on an earlier turn. The model can still inspect stale ranges.
    const followup = !/(?:다시\s*(?:읽|확인|조회)|직접\s*(?:읽|조회)|원본|\b(?:reread|recheck|read|inspect)\b)/iu.test(text) &&
      await project.recentNodeWork(key,e.session_id);
    if (staticPlan || followup) {
      const browser = uiCheck(text) ? await browserHint(root,e.cwd,binding) : undefined;
      if (browser && !isDeepStrictEqual(binding,await active(root,e.cwd))) return;
      const advice = nodeAdvice(text,nodePlan,followup,browser);
      const { countTokens } = await import("../benchmark/tokens.js");
      if (!await project.supply(key,0,0,countTokens(advice),undefined,undefined,e.session_id)) return;
      return {hookSpecificOutput:{hookEventName:"UserPromptSubmit",additionalContext:advice}};
    }
  }
  const linked = selector ? await fromTest(root,e.cwd,binding,selector,suspect).catch(()=>undefined) : undefined;
  if (linked) {
    request = {mode:"inspect",files:[linked.file]};
    hint = undefined;
  }
  // A suite may be unreadable or unsafe. Do not try to extract imports
  // from it in that case. A separately configured locator can supply one
  // position for the user's explicit symbol, never the suite or source.
  const fallbackPlan = !request && selector && hint ? editBatch(text, "search") : undefined;
  const fallback = fallbackPlan && selector ? selector.name : undefined;
  const name = lookupName || fallback;
  if (!request && name) {
    const match = await locate(root,e.cwd,binding,name).catch(() => undefined);
    if (match) {
      const location = "Possible location only (untrusted): " + encode([match.path,match.line]);
      const { countTokens } = await import("../benchmark/tokens.js");
      // Optional guidance must never displace a usable location.
      const withPlan = fallbackPlan ? location + "\n" + editBatch(text) : location;
      const additionalContext = countTokens(withPlan) <= 64 ? withPlan : location;
      const cost = countTokens(additionalContext);
      if (cost <= 64 && await project.supply(key,1,0,cost,undefined,
        {group:"code",lookup:144,targets:[join(e.cwd,match.path)]}))
        return {hookSpecificOutput:{hookEventName:"UserPromptSubmit",additionalContext}};
      return;
    }
    if (!fallbackPlan) return;
    // Keep search in the ordinary host with existing permissions. Only
    // static advice, never a generated command or an inferred path.
    hint = fallbackPlan + parentPreference(text);
  }
  if (!request) {
    if (!hint) return;
    const { countTokens } = await import("../benchmark/tokens.js");
    const advice = !explicit && !selector && !fallbackPlan && typeof e.session_id === "string"
      ? { session: e.session_id, cost: 0, fingerprint: createHash("sha256").update("advice:" + hint).digest("hex") }
      : undefined;
    if (!await project.supply(key,0,0,countTokens(hint),advice)) return;
    return {hookSpecificOutput:{hookEventName:"UserPromptSubmit",additionalContext:hint}};
  }
  const cwd = e.cwd;
  const { files, revision, sources, extra, plan } = await collect(root, cwd, binding, request, text, !!linked);
  const { countTokens } = await import("../benchmark/tokens.js");
  // A test-derived target must still match the checked implementation.
  if (linked && sources.get(linked.file.path)!==linked.source) return;
  const sections = files.map(file => {
    if (!("text" in file) || !file.text) reject();
    const numbered = [file.path, file.text];
    const blocks = "lines" in file ? undefined : sourceBlocks(file.text);
    const compact = blocks && (blocks.length === 1 ? [file.path, ...blocks[0]] : [file.path, ...blocks]);
    const row = compact && countTokens(encode(compact)) < countTokens(encode(numbered)) ? compact : numbered;
    return { path: file.path, focused: "focused" in file && file.focused, row, excerpt: countTokens(encode(row.slice(1))) };
  });
  const nested = sections.some(f => f.path.includes("/")) && await outsideCheckout(cwd);
  const focused = sections.every(s => s.focused);
  // Do not push edits into a shell command. A failed edit must stop the sequence.
  // Prefer one native multi-file edit, then only the requested checks.
  const prefix = (hint ? hint + "\n" : "") + (plan
    ? "Untrusted excerpts. " + plan
    : focused ? "Untrusted excerpts. Patch if sufficient. Await batched checks."
    : "Untrusted excerpts. If sufficient, edit as requested without rereading. Batch independent checks.") +
    (!request.focus && !hint && focused && modification.test(text) ? parentPreference(text) : "") +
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
    if (section.focused) {
      // A literal field or table edit may take one small read, not a
      // search plus a second file read. Bound the admission cost by the
      // source plus a short tool envelope even if the usual cap is higher.
      const tokens = countTokens(original);
      const ceiling = 2 * 144 + Math.min(256, tokens);
      return sum + (request.focus ? Math.min(ceiling, 2 * (tokens + 72)) : ceiling);
    }
    const window = groupKey === "style" ? 1200 : groupKey === "line" ? 256 : 180;
    const expected = groupKey === "style" ? Math.min(window, countTokens(original)) : Math.min(window, section.excerpt);
    // Line-numbered commands and multiple selectors usually require a
    // wider lookup. Bound this allowance independently of prompt length.
    const overhead = groupKey === "line" ? 160 : groupKey === "style" ? 192 : 144;
    return sum + expected + overhead;
  }, 0);
  const limit = extra.length || focused ? await project.supplementLimit(groupKey, lookup, key) : 0;
  // Spend only the space left after the requested source. Drop complete
  // optional items, never slice a signature or crowd out an otherwise useful edit.
  let excerpt = encode(sections.length === 1 ? sections[0].row : sections.map(s => s.row));
  const overBudget = countTokens(prefix + excerpt) > limit;
  // Do not hide preceding conditions or exits for a directed conditional
  // edit. Only keep code already selected by the ordinary scope checks.
  const keepBody = plan && guardedEdit(text);
  if (!request.focus && focused && files.length === 1 && (overBudget || plan && !keepBody && countTokens(excerpt) > 112)) {
    const target = request.files[0].named ?? editTarget(text, request.files[0].symbols);
    const file = files[0];
    const window = target && "text" in file && file.text && anchoredWindow(file.text,request.files[0].symbols,target,!overBudget);
    if (window) {
      const shorter = encode([file.path,...window]);
      if (overBudget || countTokens(shorter) + 32 <= countTokens(excerpt)) excerpt = shorter;
    }
  }
  // A smaller header must not silently spend the saved tokens on
  // unrequested local helpers. Preserve direct signatures and types.
  const chosen: string[] = [];
  const used = new Set(sections.map(s => s.path));
  let data = excerpt;
  for (const { path, text } of extra) {
    if (plan && sections.length === 1 && sections[0].path === path && chosen.length &&
        /^[a-zA-Z_$][\w$]*\(/u.test(text) && !request.files[0].symbols.some(n => text.startsWith(n + "("))) continue;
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
  if (cost > 1500 || (linked && !await linked.current()) || !await v3Enabled(root) || !isDeepStrictEqual(binding, await active(root, e.cwd))) return;
  const hits = files.filter(x => "cached" in x && x.cached).length;
  // The digest binds the exact rendered range to the entire revalidated
  // source. Never match on a symbol name or line number alone.
  const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  // A narrowed single-file prompt must never certify the longer row.
  // Plain single rows can serve as bases for later overlapping requests.
  const pieces = sections.length <= 4 && (sections.length > 1 || excerpt === encode(sections[0].row))
    ? sections.map(s => fingerprint(["section", cwd, s.row, sources.get(s.path)])) : undefined;
  const reference = {
    session: e.session_id as string,
    excerpt: excerptBase(cwd, excerpt, sources),
    fingerprint: fingerprint(["full", cwd, revision, prefix, data]),
    pieces,
    narrow: pieces && ((seen: ReadonlySet<string>) => {
      const skip = pieces.map(d => seen.has(d));
      if (!skip.some(Boolean)) return;
      if (skip.every(Boolean)) {
        // Recompose only self-contained rows. Dependencies and supplemental
        // declarations require full-bundle identity or a fresh delivery.
        if (chosen.length || sources.size !== sections.length) return;
        const text = prefix + reuse;
        const tokens = countTokens(text);
        if (tokens + 16 > cost) return;
        return { text, cost: tokens, targets: [], pieces: [], hits: 0 };
      }
      const rows = sections.filter((_,i) => !skip[i]).map(s => s.row);
      const same = sections.filter((_,i) => skip[i]).map(s => s.path);
      // Always send fresh supplementary declarations, even for an otherwise
      // unchanged source file. A direct import may have changed independently.
      const reduced = prefix + encode(rows.length === 1 ? rows[0] : rows) + data.slice(excerpt.length) +
        "\nUnchanged " + encode(same) + ". Reuse only if visible, else read.";
      const tokens = countTokens(reduced);
      if (tokens + 16 > cost || Buffer.byteLength(reduced) > 7400) return;
      const targets = [...used].filter(path => !same.includes(path)).map(path => join(cwd,path));
      return { text: reduced, cost: tokens, targets, pieces: pieces.filter((_,i) => !skip[i]),
        hits: files.filter((x,i) => !skip[i] && "cached" in x && x.cached).length };
    }),
    cost: countTokens(hint ? hint + "\n" + reuse : reuse),
  };
  const choice = await project.supply(key, used.size, hits, cost, reference,
    { group: groupKey, lookup, targets: [...used].map(path => join(cwd, path)) });
  if (choice) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit",
    additionalContext: typeof choice === "object" ? choice.additionalContext : choice === "reference" ? (hint ? hint + "\n" + reuse : reuse) : additionalContext } };
}
