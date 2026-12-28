import { isSensitive } from "../compress/rules.js";
import { snapshotOutput, type ReadObservation } from "./fileReads.js";
import { safeReadOperand, safeReadPath } from "./focus.js";
import type { SkipReason } from "./metrics.js";

type ReadOnly = { kind: "inspection" | "files"; paths: string[] };

// Quoted words cannot be concatenated. No expansion or escape is allowed.
function stages(command: string): string[][] | undefined {
  const token = / *(?:(&&|;|\n|\|)|(?:([\p{L}\p{M}\p{N}_./-]+)|(['"])([\p{L}\p{M}\p{N}_./: |+-]+)\3)(?= |;|\n|&&|$))/uy;
  const groups: string[][] = [[]];
  let pipe = false;
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return;
    const words = groups.at(-1)!;
    if (match[1]) {
      if (!words.length || pipe || groups.length >= 8) return;
      pipe = match[1] === "|";
      groups.push([]);
    } else {
      if (words.length >= 20) return;
      words.push(match[2] ?? match[4]);
    }
  }
  if (pipe) {
    const filter = groups.pop()!;
    if (!/^(?:head|tail)(?: -(?:n )?[1-9]\d{0,4})?$/u.test(filter.join(" ")) ||
        filter.some(w => w.includes(" ")) || groups.at(-1)![0] === "cat") return;
  }
  return groups;
}

function targets([name, ...args]: string[]): string[] | undefined {
  if (name === "pwd" && !args.length) return ["."];
  if (name === "git") {
    const dir = args[0] === "-C" ? args.splice(0, 2)[1] : ".";
    const verb = args.shift();
    if (dir && ((verb === "status" && args.every(a => /^(-[sb]+|--short|--branch|--porcelain)$/u.test(a))) ||
        (verb === "diff" && args.length <= 1 && (!args.length || ["--check", "--stat", "--name-only"].includes(args[0]))) ||
        (verb === "ls-files" && !args.length))) return [dir];
    return;
  }
  if (name === "ls") {
    while (/^-[1alAtrhSd]+$/u.test(args[0])) args.shift();
  } else if (name === "rg" && args[0] === "--files") {
    args.shift();
  } else if (name === "rg" || name === "grep") {
    while (/^-[niFwH]+$/u.test(args[0]) || (name === "grep" && /^-[rEniFwH]+$/u.test(args[0]))) args.shift();
    const pattern = args.shift();
    if (!pattern || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.: |+-]*$/u.test(pattern) ||
        (name === "grep" && !args.length)) return;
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
    if (operand.startsWith("/") || operand.includes("//") || /\.(?:pem|p12|pfx|der|key|kdbx)$/iu.test(path) ||
        (files ? operand.endsWith("/") || !safeReadPath(path) :
        path !== "." && !safeReadOperand(path))) return;
    paths.push(path);
  }
  return paths;
}

export function parseReadOnly(command: unknown): ReadOnly | undefined {
  if (typeof command !== "string" || command.length > 1024 || /[\x00-\x09\x0b-\x1f\x7f]/u.test(command) || isSensitive(command)) return;
  // Match only a single literal status target, never a pipeline or a
  // make variable. This observes the completed output each time. It does
  // not launch the target or substitute a previous result for execution.
  if (/^make (?:[a-z][a-z0-9_-]{0,47}-)?status$/u.test(command))
    return { kind:"inspection", paths:["."] };
  const groups = stages(command.replace(/ +$/u, ""));
  if (!groups?.length) return;
  const files = groups[0][0] === "cat";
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
  return { kind: "inspection", paths: [...new Set(paths)] };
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
    return await snapshotOutput(event, [command]);
  } catch {
    return { reason: "read_unverified" };
  }
}
