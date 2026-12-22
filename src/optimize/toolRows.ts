import { isSensitive } from "../compress/rules.js";
import { isDiagnosticLine } from "./logCodec.js";

// Literal arguments only. This is a classifier for a completed Bash event,
// never a shell parser or an execution path. Readers and explicit raw forms
// stay on the existing file verification / pass-through paths.
const simple = /^(?:\.\/)?[\w][\w./-]*(?: +(?:[\p{L}\p{N}./_:@=,+-]+|'[\p{L}\p{N} ./_:@=,+-]+'|"[\p{L}\p{N} ./_:@=,+-]+"))*$/u;
const reserved = new Set([
  "cat bat tac head tail sed awk gawk nl cut sort uniq tr paste tee dd od xxd less more ls fd find",
  "env printenv xargs sudo sh bash zsh fish dash ksh csh node tsx ts-node tsc",
  "pwd cd dirs popd pushd export echo printf eval command exec builtin read readarray declare local readonly",
  "test true false alias unalias set unset shift type typeset source return exit break continue wait jobs history",
  "hash help kill trap getopts ulimit umask times time bind bg fg disown enable let mapfile shopt suspend",
].join(" ").split(" "));
const raw = /(?:^|[ "'=])(?:\/|-[ec]|--(?:raw|no-compress(?:ion)?|eval|exec|files|password|token|secret|api-key)(?:$|[ "'=]))|(?:^|[ "'/])\.(?:env|ssh|aws|git|codex)\b/iu;

// The d flag records the precise UTF-16 offset of the variable field.
// Keep the match, severity, status, hunk and all other values verbatim.
// Diff +/- rows without a captured path are eligible only for exact copies.
const patterns = {
  search: /^((?:[\w./가-힣-]+:)?\d+(?::\d+)?):/du,
  lint: /^[ \t]*((?:[\w./가-힣-]+:)?\d+:\d+):?[ \t]+(?:error|warning|warn)\b/diu,
  status: /^(?:[ MADRCUT?!]{2} |[ \t]*(?:modified|new file|deleted|renamed):[ \t]+)([\w./가-힣-]+)\r?\n?$/du,
  diff: /^(?: ?([\w./가-힣-]+)[ \t]+\|[ \t]+\d+|[+-](?![+-]{2} ))/du,
};
export type ToolKind = keyof typeof patterns | "diagnostics";

export function extendedCommand(command: string): ToolKind | undefined {
  const cmd = command.replace(/^\/usr\/bin\/(?=(?:grep|git) )/u, "");
  if (cmd.length > 400 || cmd.includes("..") || !simple.test(cmd) || raw.test(cmd) || isSensitive(cmd)) return;
  const [executable, verb] = cmd.split(/ +/u);
  const name = executable.split("/").at(-1)!;
  if (!name || reserved.has(name.toLowerCase())) return;
  if (name === "git") {
    if (verb === "status") return "status";
    if (verb === "diff") return "diff";
    if (verb === "grep") return "search";
    return;
  }
  if (name === "rg" || name === "grep") return "search";
  if (/^(?:(?:npx|pnpm exec) +)?(?:eslint|stylelint|ruff|pylint)\b|^(?:npm run|pnpm(?: run)?|yarn(?: run)?) +lint\b/u.test(cmd))
    return "lint";
  return "diagnostics";
}

export function rowPattern(kind: string) {
  if (kind === "diagnostics") return;
  if (Object.hasOwn(patterns, kind)) return patterns[kind as keyof typeof patterns];
}

// Some desktop hosts provide the body with no exit status. Generic tools
// require diagnostic-only text. Search rows need explicit locations. Git
// and lint output may have distinct headers / summaries around typed rows.
export function bareRows(kind: string, text: string) {
  const lines = text.trimEnd().split(/\r?\n/u);
  const row = rowPattern(kind);
  if (row && kind !== "search") return lines.some(line => row.test(line));
  return lines.every(line => isDiagnosticLine(line) || row?.test(line)) &&
    lines.some(line => !/^[ \t]*(?:#[ \t]*)?at[ \t]+/u.test(line));
}
