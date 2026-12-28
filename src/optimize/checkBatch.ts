import { posix } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { sqlShape } from "./sqlRanges.js";

type Input = { path: string; source: string; diff: string };
const script = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const typed = /\.(?:[cm]?ts|tsx)$/u;
const maxDiagnostics = 12;

// Count only hunk bodies. An added line may itself begin with "++".
function changes(diff: string) {
  let added = 0, removed = 0, hunks = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) hunks++;
    else if (hunks && line[0] === "+") added++;
    else if (hunks && line[0] === "-") removed++;
  }
  return { added, removed, hunks };
}

// Link only relative names to the supplied TS roots, including JS specifiers
// in TS source. Never ask the compiler's package or filesystem resolver.
function link(files: Map<string, string>, from: string, name: string) {
  if (!/^\.{1,2}\//u.test(name)) return;
  // Normalize *before* adding the virtual root. Extra ".." segments
  // must remain unresolved instead of folding back onto a supplied file.
  const base = "/" + posix.join(posix.dirname(from.slice(1)), name);
  const stem = base.replace(/\.[cm]?jsx?$/u, "");
  const candidates = typed.test(base) ? [base] :
    base.endsWith(".mjs") ? [stem + ".mts", stem + ".d.mts"] :
    base.endsWith(".cjs") ? [stem + ".cts", stem + ".d.cts"] :
    [stem + ".ts", stem + ".tsx", stem + ".d.ts", base + "/index.ts", base + "/index.tsx"];
  if (/\.[cm]?jsx?$/u.test(base)) candidates.push(base);
  else if (!posix.extname(base)) candidates.push(base + ".js", base + ".jsx", base + "/index.js", base + "/index.jsx");
  const resolvedFileName = candidates.find(file => files.has(file));
  if (resolvedFileName) return { resolvedFileName, extension: /\.(?:d\.)?[cm]?[jt]sx?$/u.exec(resolvedFileName)![0] };
}

function program(files: Map<string, string>) {
  // Build the host from scratch. Inheriting createCompilerHost would also
  // inherit real disk access for package manifests and triple-slash refs.
  const host: ts.CompilerHost = {
    getCurrentDirectory: () => "/",
    getCanonicalFileName: path => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: () => "",
    writeFile: () => { throw new Error("Unexpected compiler output"); },
    fileExists: path => files.has(path),
    readFile: path => files.get(path),
    getSourceFile(path, options) {
      const source = files.get(path);
      if (source !== undefined) return ts.createSourceFile(path, source, options);
    },
    resolveModuleNameLiterals: (names, from) =>
      names.map(name => ({ resolvedModule: link(files, from, name.text) })),
  };
  return ts.createProgram([...files.keys()], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve, allowJs: true, allowImportingTsExtensions: true, strict: true,
    noEmit: true, noLib: true, noResolve: true, types: [], noUncheckedSideEffectImports: true,
  }, host);
}

/** Inputs have passed the batch path, content and Git checks. Never return
 * compiler messages, source, import specifiers or diff text. */
export async function checkBatch(files: Input[]) {
  const roots = new Map(files.filter(f => script.test(f.path)).map(f => ["/" + f.path, f.source]));
  const batch = program(roots);
  // Keep parsing available for large batches. Cancellation is cooperative.
  const large = [...roots.values()].reduce((n, text) => n + Buffer.byteLength(text), 0) > 192 * 1024;
  const deadline = performance.now() + 1500;
  const token: ts.CancellationToken = {
    isCancellationRequested: () => performance.now() >= deadline,
    throwIfCancellationRequested() {
      if (this.isCancellationRequested()) throw new ts.OperationCanceledException();
    },
  };
  const results = files.map(({ path, diff, source }) => {
    const row = { path, ...changes(diff) };
    if (/\.sql$/iu.test(path)) return { ...row, syntax: "unsupported", semantic: "unsupported",
      declarations: sqlShape(source) ?? null };
    if (!script.test(path)) return { ...row, syntax: "unsupported", semantic: "unsupported" };
    const file = batch.getSourceFile("/" + path);
    if (!file) throw new Error("Missing compiler input");
    const syntax = batch.getSyntacticDiagnostics(file);
    const disabled = (file as ts.SourceFile & { checkJsDirective?: { enabled: boolean } }).checkJsDirective?.enabled === false;
    let skip = syntax.length ? "syntax" : disabled ? "ts-nocheck" : large ? "size" : undefined;
    let semantic: readonly ts.Diagnostic[] = [];
    if (typed.test(path) && !skip) {
      try {
        token.throwIfCancellationRequested();
        semantic = batch.getSemanticDiagnostics(file, token);
      } catch (error) {
        if (!(error instanceof ts.OperationCanceledException)) throw error;
        skip = "timeout";
      }
    }
    const all = [...syntax, ...semantic];
    const diagnostics = all.slice(0, maxDiagnostics).map(d => {
      const { line, character } = file.getLineAndCharacterOfPosition(d.start ?? 0);
      return { line: line + 1, column: character + 1, code: d.code };
    });
    return { ...row, syntax: syntax.length ? "error" : "ok",
      semantic: !typed.test(path) ? "unsupported" : skip ? "skipped" : semantic.length ? "error" : "ok",
      ...(typed.test(path) && skip && { skip }), errors: all.length, diagnostics,
      ...(all.length > diagnostics.length && { omitted: all.length - diagnostics.length }) };
  });
  return { partial: true, scope: "Supplied files only. Strict TS without project config, libraries or external types.", files: results };
}
