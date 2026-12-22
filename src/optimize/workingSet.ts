import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { v3Enabled, type Binding } from "../auto/bindings.js";
import { isPrimarySubmission } from "../compress/receipt.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { outsideCheckout, safePath, safeReadPath, trackedDiff, trackedText } from "./focus.js";
import { canFold } from "./logs.js";
import { active, Project, turnKey } from "./project.js";
import { inScope } from "./resultRoute.js";
import { selectRanges, selectStyleFocus } from "./ranges.js";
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
  const read = async (path: string) => {
    const folder = dirname(join(cwd, path));
    if (!safeReadPath(path) || !await inScope(root, binding, folder)) reject();
    const name = basename(path);
    // Start the Git verification at the operand directory. This remains
    // tracked-only, even for a non-Git parent with a nested checkout.
    return trackedText(folder, name, binding.directory);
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
        const focused = prompt && !lines?.length ? await selectStyleFocus(path, source, symbols, prompt) : undefined;
        const match = focused ?? await selectRanges(path, source, symbols, lines);
        if (!match?.text || isSensitive(match.text)) reject();
        files.push({ path, ...match, cached: false, partial: true, imports: [] });
      } else {
        const match = await structure(root, identifier(binding), path, source, symbols, !!prompt);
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

const batching = "Group independent lookups and checks. Preserve approvals and verify edits.";
const hint = "NIX-IR V3.5 untrusted data. Edit if sufficient. Verify as requested.";
const reuse = "NIX-IR: same files and excerpts unchanged. Reuse if visible. Check gaps and verify edits.";

// Keep one start line per contiguous block in the automatic attachment.
// Explicit batch inspection still returns its original line-numbered format.
function compactSource(text: string) {
  const out: string[] = [];
  let next = -1;
  for (const row of text.split("\n")) {
    if (/^… omitted \d+-\d+$/u.test(row)) continue;
    const m = /^(\d+):(.*)$/u.exec(row);
    if (!m) return text;
    if (+m[1] !== next) out.push("@@ " + m[1] + " @@");
    next = +m[1] + 1;
    out.push(m[2]);
  }
  const result = out.join("\n");
  return result.length < text.length ? result : text;
}

export async function workingSet(root: string, e: Record<string,unknown>) {
  const key = turnKey(e);
  if (!key || e.hook_event_name !== "UserPromptSubmit" || !isPrimarySubmission(e) ||
      e.permission_mode === "plan" || typeof e.prompt !== "string" || typeof e.cwd !== "string") return;
  const text = e.prompt.trim();
  const request = targets(text);
  const group = text.length <= 4096 && !veto.test(text) && !suspect.test(text) && canFold(text) &&
    /(?:테스트|타입 *검사|빌드|검증|\b(?:test[s]?|typecheck|build|verify)\b)/iu.test(text) &&
    /(?:수정|고쳐|구현|변경|리팩토|리팩터|\b(?:fix|edit|update|change|implement|refactor)\b)/iu.test(text);
  if ((!request && !group) || !await v3Enabled(root)) return;
  const binding = await active(root, e.cwd);
  if (!binding) return;
  const project = new Project(root,binding);
  if (!await project.allowed(key)) return;
  const cwd = e.cwd;
  const { files, revision, sources } = request ? await collect(root, cwd, binding, request, text) :
    { files: [], revision: "", sources: new Map<string, string>() };
  const sections = files.map(file => {
    if (!("text" in file)) reject();
    return { path: file.path, source: "lines" in file ? file.text : compactSource(file.text) };
  });
  // Freeze the framing. Neither module names nor source can introduce a
  // second JSON record or an XML-like prompt boundary.
  const payload = sections.length === 1 ? [sections[0].path, sections[0].source] : sections;
  const data = JSON.stringify(payload).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  const nested = sections.some(f => f.path.includes("/")) && await outsideCheckout(cwd);
  const additionalContext = sections.length ? hint + (nested ? " Cwd outside Git." : "") + "\n" + data : batching;
  if (!additionalContext || Buffer.byteLength(additionalContext) > 7400) return;
  const { countTokens } = await import("../benchmark/tokens.js");
  const cost = countTokens(additionalContext);
  if (cost > 1500 || !await v3Enabled(root) || !isDeepStrictEqual(binding, await active(root, e.cwd))) return;
  const hits = files.filter(x => "cached" in x && x.cached).length;
  const reference = sections.length ? {
    session: e.session_id as string,
    fingerprint: createHash("sha256").update(revision).update(data).digest("hex"),
    cost: countTokens(reuse),
  } : undefined;
  const groupKey = files.length > 1 ? "multiple" : request?.files[0].lines?.length ? "line" :
    /\.s?css$/iu.test(files[0]?.path ?? "") ? "style" : "code";
  // Approximate a focused shell lookup including its tool envelope. A single
  // symbol typically needs only a small search. Bound multi-rule style reads
  // by the actual source size. These are estimates, never measured savings.
  const lookup = sections.reduce((sum, section) => {
    const original = sources.get(section.path)!;
    const excerpt = countTokens(section.source);
    const window = groupKey === "style" ? 1200 : groupKey === "line" ? 256 : 180;
    const expected = groupKey === "style" ? Math.min(window, countTokens(original)) : Math.min(window, excerpt);
    // Line-numbered commands and multiple selectors usually require a
    // wider lookup. Bound this allowance independently of prompt length.
    const overhead = groupKey === "line" ? 160 : groupKey === "style" ? 192 : 144;
    return sum + expected + overhead;
  }, 0);
  const choice = await project.supply(key, files.length, hits, cost, reference,
    sections.length ? { group: groupKey, lookup, targets: sections.map(s => join(cwd,s.path)) } : undefined);
  if (choice) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit",
    additionalContext: choice === "reference" ? reuse : additionalContext } };
}
