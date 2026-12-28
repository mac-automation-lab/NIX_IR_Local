import { isSensitive } from "../compress/rules.js";
import { safeReadOperand } from "./focus.js";
import { inspectionRows, stagePaths } from "./readOnlyOutput.js";

// A bounded classifier for completed Bash results only. No substitution,
// command execution, path traversal or expansion of the loop iterations.
type Kind = "status" | "diff" | "paths" | "search" | "commit" | "push" | "test" | "build";
export type Compound = { kinds: Set<Kind>; operands: Set<string>; runnerFailure: boolean };

function stages(text: string) {
  const token = /[ \t]*(?:(&&|;|\n)|(?:([\p{L}\p{M}\p{N}_./:@=,+-]+)|(['"])([\p{L}\p{M}\p{N}_./:@=, +!()$|-]+)\3|(\$[a-zA-Z_]\w*))(?=[ \t;\n]|&&|$))/uy;
  const commands: { words: string[]; next: string }[] = [];
  let words: string[] = [];
  while (token.lastIndex < text.length) {
    const m = token.exec(text);
    if (!m || commands.length >= 24 || words.length > 64) return;
    if (m[1]) {
      if (words.length) commands.push({ words, next: m[1] });
      else if (m[1] !== "\n") return;
      words = [];
    } else words.push(m[2] ?? m[4] ?? m[5]);
  }
  if (words.length) commands.push({ words, next: "" });
  else if (commands.at(-1)?.next === "&&") return;
  return commands;
}

function relative(word: string) {
  const path = word.replace(/^\.\//u, "").replace(/\/$/u, "");
  return !!path && !word.startsWith("/") && !/\.(?:pem|p12|pfx|der|key|kdbx)$/iu.test(path) &&
    (path === "." || safeReadOperand(path));
}

// A repository name may describe its visibility. This exception applies to
// a directory passed to -C only. The hook checks the actual project binding.
const repository = (dir: string) => dir === "private" || relative(dir);

function gitKind([verb, ...args]: string[]): Kind | "add" | undefined {
  if (verb === "commit") {
    let message = false;
    for (const arg of args) {
      if (message) { if (!arg.trim()) return; message = false; }
      else if (["-m", "-am", "-sm", "--message"].includes(arg)) message = true;
      else if (!/^(?:-a|-s|--amend|--no-edit|--signoff|--allow-empty|--no-verify)$/u.test(arg)) return;
    }
    if (!message) return "commit";
  }
  if (verb === "push" && args.every(arg => /^(?:-u|--set-upstream|--tags|--follow-tags|--progress|--porcelain|--dry-run|[\w][\w./-]*(?::[\w][\w./-]*)?)$/u.test(arg))) return "push";
  if (verb === "add" && args.length && args.every(a => /^(?:-A|--all|-u|--)$/u.test(a) || relative(a))) return "add";
  if (verb !== "diff" && verb !== "status" && verb !== "ls-files") return;
  const option = verb === "status" ? /^(?:-[bsu]+|--short|--branch|--porcelain(?:=v[12])?|--untracked-files(?:=all)?)$/u
    : /^(?:--(?:cached|staged|check|stat|shortstat|numstat|summary|name-only|name-status|no-color|color=never|no-ext-diff|patch)|-U\d{1,4}|--unified=\d{1,4})$/u;
  const split = args.indexOf("--");
  if (!args.every((arg, i) => i === split || (arg.startsWith("-") ?
      (split < 0 || i < split) && verb !== "ls-files" && option.test(arg) : relative(arg)))) return;
  return verb === "ls-files" || args.includes("--name-only") ? "paths" : verb;
}

function runner(words: string[]): Kind | undefined {
  if (words.some(w => /^-[ec]$/u.test(w) || !/^[\p{L}\p{N}_.:@=,+/-]+$/u.test(w) || /(?:^|=)\/|(?:^|\/)\.[^/]/u.test(w))) return;
  const cmd = words.join(" ").replace(/^(npm|pnpm|yarn) (?:(?:-s|-r|--silent|--recursive|--filter [\w@/-]+) )+/u, "$1 ");
  if (/^(?:(?:npm|pnpm|yarn) (?:run )?test(?::[\w-]+)?|(?:pnpm exec |npx )?(?:vitest(?: run)?|jest)|node --test|cargo test|pytest|go test)(?: |$)/u.test(cmd)) return "test";
  if (/^(?:(?:pnpm (?:exec )?|npx )?tsc|(?:npm run|pnpm(?: run)?|yarn(?: run)?) (?:build|typecheck)(?::[\w-]+)?|(?:pnpm exec |npx )?vite build)(?: |$)/u.test(cmd)) return "build";
}

export function compoundCommand(text: string): Compound | undefined {
  if (!text || text.length > 2048 || text.includes("..") || isSensitive(text) ||
      /(?:^|[\s"'=])(?:--(?:raw|no-compress(?:ion)?|eval|exec|password|token|secret|api-key))(?:$|[\s"'=])/iu.test(text)) return;
  // A complete, read-only plan already checked search patterns, filters
  // and every operand. Do not lose it to the runner's narrower tokenizer.
  const inspected = inspectionRows(text);
  if (inspected) return inspected;
  const commands = stages(text.trim());
  if (!commands?.length) return;
  // Keep standalone searches on their existing codec. Only combine
  // inspections with scoped Git reads or recognized test/build diagnostics.
  const mixed = commands.some(c => ["rg", "grep", "ls"].includes(c.words[0]));
  if (mixed && (commands.length < 2 || commands.length > 8)) return;
  const kinds = new Set<Kind>(), operands = new Set<string>();
  let roots: string[] = [];
  let loop = "", pending = false, body = false, add = false;
  let runnerFailure = commands.slice(0, -1).every(c => c.next === "&&");
  for (const [i, { words, next }] of commands.entries()) {
    if (mixed) {
      if (["rg", "grep", "ls"].includes(words[0])) {
        const paths = stagePaths(words);
        if (!paths || operands.size + paths.length > 32) return;
        for (const path of paths) operands.add(path);
        kinds.add(words[0] === "ls" || words[1] === "--files" ? "paths" : "search");
        runnerFailure = false;
        continue;
      }
      if (["set", "for", "do", "done"].includes(words[0])) return;
    }
    if (i === 0 && /^(?:set -eu?|set -euo pipefail)$/u.test(words.join(" ")) && next) continue;
    if (words[0] === "for") {
      if (loop || !next || next === "&&" || !/^[a-zA-Z_]\w*$/u.test(words[1] ?? "") ||
          words[2] !== "in" || words.length < 4 || !words.slice(3).every(repository)) return;
      roots = words.slice(3);
      for (const dir of roots) operands.add(dir);
      loop = "$" + words[1];
      pending = true;
      body = false;
      continue;
    }
    if (pending) {
      if (words.shift() !== "do") return;
      pending = false;
      if (!words.length && next === "\n") continue;
    }
    if (words[0] === "done") {
      if (!loop || !body || words.length !== 1 || commands[i - 1].next === "&&") return;
      loop = "";
      continue;
    }
    if (loop && words[0] === "echo" && words.slice(1).join(" ").replace(loop, "").match(/^[ =:-]*$/u)) continue;
    const git = words[0] === "git" || words[0] === "/usr/bin/git";
    let directories = [""];
    if (git) {
      words.shift();
      if (words[0] === "--no-pager") words.shift();
      if (words[0] === "-C") {
        const dir = words.splice(0, 2)[1];
        if (!dir) return;
        if (loop && dir === loop) directories = roots;
        else {
          if (!repository(dir)) return;
          operands.add(dir);
          directories = [dir];
        }
      }
    }
    if (words.some(w => w.includes("$"))) return;
    const kind = git ? gitKind(words) : runner(words);
    if (!kind) return;
    if (mixed && (kind === "add" || kind === "commit" || kind === "push")) return;
    if (git && (kind === "status" || kind === "diff" || kind === "paths" || kind === "add")) {
      const split = words.indexOf("--");
      for (const path of words.slice(split < 0 ? 1 : split + 1)) {
        if (path.startsWith("-") || (kind === "diff" && split < 0 && path === "HEAD")) continue;
        for (const dir of directories) operands.add(dir ? dir + "/" + path : path);
        if (operands.size > 32) return;
      }
    }
    if (kind === "add") { add = true; continue; }
    if (kind === "commit") add = false;
    if (git) runnerFailure = false;
    kinds.add(kind);
    body = true;
  }
  if (loop || add || !kinds.size || operands.size > 32) return;
  return { kinds, operands, runnerFailure };
}
