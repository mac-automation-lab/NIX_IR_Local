import { isSensitive } from "../compress/rules.js";
import type { ReadObservation } from "./fileReads.js";
import { safeReadOperand, safeReadPath } from "./focus.js";
import type { SkipReason } from "./metrics.js";

type ReadOnly = { kind: "inspection" | "files"; paths: string[] };
type Row = "status" | "diff" | "paths" | "search";

// Only bounded, literal inspection pipelines. No shell, regex compilation,
// redirects, substitutions, external predicates or option-provided files.
function filterStage(words: string[]) {
  const [name, ...args] = words;
  if (words.some(w => w.includes(" "))) return false;
  if (name === "sort") return args.every(w => /^-[nru]+$/u.test(w));
  if (name === "uniq") return !args.length || args.length === 1 && args[0] === "-c";
  if (name === "sed" && args.length === 2 && args[0] === "-n") {
    const range = /^([1-9]\d{0,4}),([1-9]\d{0,4})p$/u.exec(args[1]);
    return !!range && +range[1] <= +range[2];
  }
  return /^(?:head|tail)(?: -(?:n ?)?[1-9]\d{0,4})?$/u.test(words.join(" "));
}

function stages(command: string): string[][] | undefined {
  const token = /[ \t]*(?:(&&|;|\n|\|)[ \t\n]*|(?:([\p{L}\p{M}\p{N}_./:=,+-]+)|(['"])([\p{L}\p{M}\p{N}_./: |,+*?=^{}()[\]\\-]+)\3)(?=[ \t;|\n]|&&|$))/uy;
  const groups: string[][] = [[]];
  let filters = 0;
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return;
    const words = groups.at(-1)!;
    if (match[1]) {
      if (!words.length || groups.length >= 8 || (filters && match[1] !== "|")) return;
      if (match[1] === "|" && ++filters > 3) return;
      groups.push([]);
    } else {
      const word = match[2] ?? match[4];
      if (words.length >= 32 || word.length > 256 || word.endsWith("\\")) return;
      words.push(word);
    }
  }
  if (filters) {
    if (!groups.splice(-filters).every(filterStage) || groups.at(-1)![0] === "cat") return;
  }
  for (const words of groups) {
    if (!words.length) return;
    words[0] = words[0].replace(/^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\/(?=rg$|grep$|find$|git$|ls$|fd$)/u, "");
  }
  return groups;
}

const glob = /^\*?\.[\p{L}\p{N}_-]{1,24}$/u;
const keyFile = /\.(?:pem|p12|pfx|der|key|kdbx)$/iu;
const number = /^\d{1,4}$/u;

function findRoot(args: string[]) {
  const dir = args.shift();
  if (!dir || dir.startsWith("-")) return;
  while (args.length) {
    const word = args.shift()!;
    if (word === "-print" && !args.length) break;
    const value = args.shift();
    if (!value) return;
    if (word === "-type" && (value === "f" || value === "d")) continue;
    if (/^-(?:min|max)depth$/u.test(word) && number.test(value)) continue;
    if ((word === "-name" || word === "-iname") &&
        (glob.test(value) || /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value)) &&
        !keyFile.test(value) && safeReadOperand(value.replace(/^\*/u, "file"))) continue;
    return;
  }
  return [dir];
}

function gitVerb(args: string[]) {
  if (args[0] === "--no-pager") args.shift();
  const dir = args[0] === "-C" ? args.splice(0, 2)[1] : ".";
  const verb = args.shift();
  return { dir, verb };
}

function gitTargets(args: string[]) {
  const { dir, verb } = gitVerb(args);
  if (!dir || !verb || !["diff", "status", "ls-files"].includes(verb)) return;
  const option = verb === "status" ? /^(?:-[sbu]+|--(?:short|branch|porcelain(?:=v[12])?|untracked-files(?:=all)?))$/u
    : verb === "diff" ? /^(?:-U\d{1,4}|--(?:cached|staged|check|stat|shortstat|numstat|summary|name-only|name-status|no-color|color=never|no-ext-diff|patch|unified=\d{1,4}))$/u
    : /^(?:--cached|--modified)$/u;
  while (option.test(args[0])) args.shift();
  if (verb === "diff" && args[0] === "HEAD") args.shift();
  if (args[0] === "--") args.shift();
  if (args.some(p => !safeReadOperand(p.replace(/^\.\//u, "").replace(/\/$/u, "")))) return;
  return [dir, ...args.map(p => dir === "." ? p : dir.replace(/\/$/u, "") + "/" + p.replace(/^\.\//u, ""))];
}

function targets([name, ...args]: string[]): string[] | undefined {
  if (name === "pwd" && !args.length) return ["."];
  if (name === "git") return gitTargets(args);
  if (name === "find") return findRoot(args);
  if (name === "fd") {
    if (args[0] === "-t" && args[1] === "f" || args[0] === "--type" && args[1] === "f") args.splice(0,2);
    return !args.length || args.length === 1 && safeReadOperand(args[0]) && !keyFile.test(args[0]) ? ["."] : undefined;
  }
  if (name === "ls") {
    while (/^-[1alAtrhSd]+$/u.test(args[0])) args.shift();
  } else if (name === "rg" || name === "grep") {
    const files = name === "rg" && args[0] === "--files";
    if (files) args.shift();
    let explicit = false;
    const validPattern = (pattern?: string) => !!pattern && !pattern.startsWith("-") && !/[/\x60$!<>;&]/u.test(pattern);
    while (args.length) {
      const word = args[0];
      if (word === "--") { args.shift(); break; }
      if (name === "rg" && (word === "-g" || word === "--glob")) {
        if (!glob.test(args[1] ?? "") || keyFile.test(args[1]) || !safeReadOperand(args[1].replace(/^\*/u, "file"))) return;
        args.splice(0, 2);
      } else if (!files && (word === "-e" || word === "--regexp")) {
        if (!validPattern(args[1])) return;
        explicit = true;
        args.splice(0, 2);
      } else if (!files && (/^--(?:count|line-number|ignore-case|fixed-strings|word-regexp|with-filename)$/u.test(word)
        || (name === "rg" && /^(?:--no-heading|--color=never|--column)$/u.test(word))
        || (name === "grep" && word === "--extended-regexp")
        || (name === "grep" ? /^-[crEniFwHh]+$/u : /^-[cniFwHhS]+$/u).test(word)
        || /^-[ABCm]\d{1,4}$/u.test(word))) args.shift();
      else if (!files && /^-[ABCm]$/u.test(word) && number.test(args[1])) args.splice(0, 2);
      else break;
    }
    if (!files && ((!explicit && !validPattern(args.shift())) || (name === "grep" && !args.length))) return;
  } else return;
  return args.length ? args : ["."];
}

// Share operand checks between exact inspection reuse and the mixed-command
// row codec. Never treat the search pattern itself as a filesystem target.
export function stagePaths(words: string[], files = false): string[] | undefined {
  const operands = files ? words.slice(1) : targets(words);
  if (!operands || operands.length > 16) return;
  const paths: string[] = [];
  for (const operand of operands) {
    const path = operand.replace(/^\.\//u, "").replace(/\/$/u, "") || ".";
    if (operand.startsWith("/") || operand.includes("//") || keyFile.test(path) ||
        (files ? operand.endsWith("/") || !safeReadPath(path) :
        path !== "." && !safeReadOperand(path))) return;
    paths.push(path);
  }
  return paths;
}

// A compound inspection must use the exact same validated stages in the
// first-output row codec and subsequent identical-output comparisons.
function rowKind([name, ...args]: string[]): Row | undefined {
  if (name === "pwd") return;
  if (name === "git") {
    const { verb } = gitVerb(args);
    if (verb === "status") return "status";
    return verb === "diff" && !args.includes("--name-only") ? "diff" : "paths";
  }
  return name === "grep" || (name === "rg" && args[0] !== "--files") ? "search" : "paths";
}

function inspectCommand(command: unknown): (ReadOnly & { mode?: "listing" | "search"; rows?: Set<Row> }) | undefined {
  if (typeof command !== "string" || command.length > 1024 || /[\x00-\x08\x0b-\x1f\x7f]/u.test(command) || isSensitive(command)) return;
  // Match only a single literal status target, never a pipeline or a
  // make variable. This observes the completed output each time. It does
  // not launch the target or substitute a previous result for execution.
  if (/^make (?:[a-z][a-z0-9_-]{0,47}-)?status$/u.test(command))
    return { kind:"inspection", paths:["."] };
  const groups = stages(command.replace(/[ \t\n]+$/u, ""));
  if (!groups?.length) return;
  const strict = groups.length > 2 && !groups[0].some(w => w.includes(" ")) &&
    /^(?:set -eu?|set -euo pipefail)$/u.test(groups[0].join(" "));
  if (strict) groups.shift();
  const files = groups[0][0] === "cat";
  if (strict && files) return;
  if (/[;\n]/u.test(command) && (files || groups.some(words => words[0] === "pwd"))) return;
  const paths: string[] = [];
  for (const words of groups) {
    if (files && (words[0] !== "cat" || words.length < 2)) return;
    const operands = stagePaths(words, files);
    if (!operands || paths.length + operands.length > 16) return;
    paths.push(...operands);
  }
  if (files) return paths.length >= 2 ? { kind: "files", paths } : undefined;
  if (groups.length === 1 && groups[0][0] === "pwd") return;
  const [name, flag] = groups[0];
  const rows = groups.length > 1 ? new Set(groups.map(rowKind).filter(r => r !== undefined)) : undefined;
  // A successful git diff --check is silent. The search codec still
  // requires *every* returned line to be a numbered match and reversible.
  const queries = rows?.has("search") && groups.every(([tool, ...args]) =>
    tool === "grep" || (tool === "rg" && args[0] !== "--files") ||
    (tool === "git" && gitVerb(args).verb === "diff" && args.includes("--check")));
  const mode = rows ? (queries ? "search" : undefined) : name === "find" || (name === "rg" && flag === "--files")
    ? "listing" : name === "rg" || name === "grep" ? "search" : undefined;
  return { kind: "inspection", paths: [...new Set(paths)], mode, rows };
}

export function inspectionRows(command: string) {
  if (!/[;&\n]/u.test(command)) return;
  const result = inspectCommand(command);
  if (result?.rows?.size) return { kinds: result.rows, operands: new Set(result.paths), runnerFailure: false };
}

export function parseReadOnly(command: unknown): ReadOnly | undefined {
  const result = inspectCommand(command);
  if (result) return { kind: result.kind, paths: result.paths };
}

export function inspectionMode(command: unknown) {
  return inspectCommand(command)?.mode;
}

/** Observe already returned output only. Never run the command or read its targets. */
export async function observeInspection(event: Record<string, unknown>, accepted: (path: string) => Promise<boolean>,
  parsed = parseReadOnly((event.tool_input as { command?: unknown } | undefined)?.command)):
Promise<ReadObservation | { reason: SkipReason } | undefined> {
  const command = (event.tool_input as { command?: unknown } | undefined)?.command;
  if (event.tool_name !== "Bash" || typeof command !== "string") return;
  if (parsed?.kind !== "inspection") return;
  try {
    for (const path of parsed.paths) if (!await accepted(path)) return { reason: "read_unverified" };
    const { snapshotOutput } = await import("./fileReads.js");
    return await snapshotOutput(event, [command]);
  } catch {
    return { reason: "read_unverified" };
  }
}
