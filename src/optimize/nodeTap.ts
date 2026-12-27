import { safeReadOperand } from "./focus.js";

// A single plain runner, silent checks, and at most one short Git status.
// Recognize the completed command only. Never run a command from a hook.
export function nodeChecks(command: unknown) {
  if (typeof command !== "string" || command.length > 1024 || command.includes("..")) return;
  const steps = command.split(/ *&& */u);
  if (steps.length > 9) return;
  const paths: string[] = [];
  let status: "before" | "after" | undefined;
  let diff = false;
  let tests = 0;
  for (const step of steps) {
    if (step === "git diff --check" && !diff) {
      diff = true;
      continue;
    }
    if (step === "git status --short" && !status) {
      status = tests ? "after" : "before";
      continue;
    }
    const match = /^node (--test|--check)(?: (?:\.\/)?([\w./-]+\.[cm]?js))?$/u.exec(step);
    if (!match || (match[1] === "--check" && !match[2])) return;
    if (match[1] === "--test") tests++;
    if (match[2]) {
      if (!safeReadOperand(match[2])) return;
      paths.push(match[2]);
    }
  }
  if (tests === 1) return { paths, status, git: diff || !!status };
}

export type NodeChecks = NonNullable<ReturnType<typeof nodeChecks>>;

// Only the flat, all-pass TAP v13 transcript emitted by Node 20. Keep
// the header, plan, counters, total duration and any wrapping text literal.
const header = /^TAP version 13(\r?\n)/mu;
const footer = /^1\.\.([1-9]\d{0,3})(\r?\n)# tests \1\2# suites 0\2# pass \1\2# fail 0\2# cancelled 0\2# skipped 0\2# todo 0\2# duration_ms \d{1,12}(?:\.\d{1,6})?(?:\2|(?![\s\S]))/mu;
const success = /# Subtest: ([^\r\n]{1,1024})(\r?\n)ok ([1-9]\d{0,3}) - \1\2  ---\2  duration_ms: (\d{1,12}(?:\.\d{1,6})?)\2  \.\.\.\2/uy;
const item = /ok ([1-9]\d{0,3}) (\d{1,12}(?:\.\d{1,6})?) ([^\r\n]{1,1024})(\r?\n)/uy;
const marker = "[NIX-IR TAP ";
const label = (n: number) => marker + "x" + n + " ok id ms name]";

function frame(text: string) {
  const start = header.exec(text), end = footer.exec(text);
  if (!start || !end || start[1] !== end[2] || end.index <= start.index || +end[1] < 2) return;
  return { prefix: text.slice(0, start.index + start[0].length), suffix: text.slice(end.index),
    count: +end[1], eol: start[1], start: start.index, end: end.index + end[0].length };
}

// Only Git status may print outside the TAP frame, on the declared side.
// Keep those rows literal and apply the same scope checks to their paths.
export function nodeResultPaths(raw: string, checks: NodeChecks) {
  const section = frame(raw);
  if (!section) return;
  const before = raw.slice(0, section.start), after = raw.slice(section.end);
  if ((before && checks.status !== "before") || (after && checks.status !== "after")) return;
  const paths = new Set(checks.paths);
  const rows = (before || after).split(/\r?\n/u);
  if (rows.at(-1) === "") rows.pop();
  if (rows.length > 32) return;
  for (const row of rows) {
    const match = /^( M| D|M[ MD]|A[ MD]|D |\?\?) (.+)$/u.exec(row);
    if (!match) return;
    const path = match[1] === "??" ? match[2].replace(/\/$/u, "") : match[2];
    if (!safeReadOperand(path) || path.includes("..") || /\.(?:pem|p12|pfx|der|key|kdbx)$/iu.test(path)) return;
    paths.add(path);
  }
  return paths;
}

export function packNodeTap(text: string) {
  if (text.length > 196608 || text.includes("[NIX-IR ")) return;
  const section = frame(text);
  if (!section) return;
  const { prefix, suffix, count, eol } = section;
  const rows = [prefix, label(count), eol];
  success.lastIndex = prefix.length;
  for (let i = 1; i <= count; i++) {
    const match = success.exec(text);
    if (!match || match[2] !== eol || +match[3] !== i) return;
    rows.push("ok " + i + " " + match[4] + " " + match[1] + eol);
  }
  if (success.lastIndex !== text.length - suffix.length) return;
  return { body: rows.join("") + suffix, repeats: count - 1 };
}

function invalid(): never { throw Error("Invalid Node TAP result"); }

export function expandNodeTap(body: string, limit: number) {
  if (!Number.isSafeInteger(limit) || body.length > limit) invalid();
  if (!body.includes(marker)) return body;
  const section = frame(body);
  if (!section) invalid();
  const { prefix, suffix, count, eol } = section;
  const title = label(count) + eol;
  if (!body.startsWith(title, prefix.length) || prefix.includes(marker) || suffix.includes(marker)) invalid();
  const rows = [prefix];
  let remaining = limit - prefix.length - suffix.length;
  item.lastIndex = prefix.length + title.length;
  for (let i = 1; i <= count; i++) {
    const match = item.exec(body);
    if (!match || +match[1] !== i || match[4] !== eol || match[3].includes("[NIX-IR ")) invalid();
    const [, id, ms, name] = match;
    const start = "# Subtest: ", middle = eol + "ok " + id + " - ";
    const end = eol + "  ---" + eol + "  duration_ms: " + ms + eol + "  ..." + eol;
    remaining -= start.length + middle.length + end.length + 2 * name.length;
    if (remaining < 0) invalid();
    rows.push(start, name, middle, name, end);
  }
  if (item.lastIndex !== body.length - suffix.length) invalid();
  rows.push(suffix);
  return rows.join("");
}
