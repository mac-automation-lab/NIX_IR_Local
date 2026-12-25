import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { isSensitive } from "../compress/rules.js";
import { assertSafe } from "../schema/safety.js";
import { safeReadPath } from "./focus.js";
import { releaseTests } from "./releaseEvidence.js";

const scripts = { types: "typecheck", test: "test", build: "build", verify: "plugin:verify" };
const check = z.enum(["diff", "types", "test", "build", "verify"]);
type Check = z.infer<typeof check>;
const unique = (list: string[]) => new Set(list).size === list.length;
export const checkSchema = z.object({
  checks: z.array(check).min(1).max(4).refine(unique),
  files: z.array(z.string().max(240).regex(/^[\w./-]+\.(test|spec)\.[cm]?[jt]sx?$/u)
    .refine(safeReadPath)).min(1).max(16).refine(unique).optional(),
}).strict().refine(r => !r.files || r.checks.includes("test"));

const git = "/usr/bin/git";
const gitFlags = ["--no-pager", "--no-optional-locks", "--no-replace-objects",
  "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const gitEnv = {
  PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
};

// Snapshot index entries and worktree metadata, including new nonignored files.
// No source contents are read or cached. Ignored outputs and dependencies are
// outside this guard. A build writing tracked or unignored files invalidates it.
function snapshot(cwd: string, required: string[]) {
  const query = (...args: string[]) => execFileSync(git, [...gitFlags, ...args], {
    cwd, env: gitEnv, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (cwd === dirname(cwd) || cwd === realpathSync(homedir()) ||
      query("rev-parse", "--show-toplevel").toString() !== cwd + "\n") throw Error();
  const index = query("ls-files", "--stage", "-z");
  const files = query("ls-files", "--cached", "--others", "--exclude-standard", "-z");
  const paths = new TextDecoder("utf-8", { fatal: true }).decode(files).split("\0");
  if (paths.pop() !== "" || paths.length > 20000 || !unique(paths)) throw Error();
  const hash = createHash("sha256").update(index).update("\0").update(files);
  for (const name of required) {
    const path = join(cwd, name);
    if (!paths.includes(name) || realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error();
  }
  for (const name of paths) {
    const s = lstatSync(join(cwd, name), { bigint: true, throwIfNoEntry: false });
    hash.update((s ? [s.dev, s.ino, s.mode, s.size, s.ctimeNs].join(",") : "deleted") + "\n");
  }
  return hash.digest("hex");
}

function packageScripts(cwd: string) {
  const path = join(cwd, "package.json");
  if (lstatSync(path).size > 256 * 1024) throw Error();
  return z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(path, "utf8")).scripts ?? {});
}

type Result = {
  id: Check; ok: boolean; exit: number | null; ms: number; bytes: number; digest: string;
  signal?: string; error?: string; stderrBytes?: number; files?: number; passed?: number;
  details?: string[]; truncated?: boolean; withheld?: boolean;
};

function diagnostics(text: string) {
  // Inspect the complete output before selecting lines. Do not expose source
  // excerpts from git diff, secret-bearing logs or terminal control sequences.
  if (isSensitive(text) || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ufffd\p{Cf}\p{Zl}\p{Zp}]|\S{1024}/u.test(text) ||
      /(?:ignore|disregard|override) (?:all |any )?(?:previous|prior|system|developer)|system prompt|<\/?(?:system|assistant|developer|tool|user)\b/iu.test(text))
    return { withheld: true };
  const lines = new Set(text.split("\n").map(s => s.trim()).filter(s => s && !s.startsWith("+")));
  const errors = [...lines].filter(s =>
    /(?:\berror\b|\bfail(?:ed|ure)?\b|\bfatal\b|\w+Error:|^× |^❯ |:\d+: |^ERR_)/iu.test(s));
  const selected = errors.length ? errors : [...lines];
  const details = selected.slice(0, 8).map(line => [...line].slice(0, 240).join(""));
  const truncated = lines.size > details.length || details.some((s, i) => s !== selected[i]);
  return { details, ...(truncated && { truncated }) };
}

// Vitest filters can match substrings. Require a complete positive report and
// compare the exact executed suite names, even when the runner returned zero.
function testCounts(text: string, files?: string[]) {
  // The release parser expects seconds, but focused runs can finish in < 1s.
  const counts = releaseTests(text.replace(/^   Duration  (\d{1,3})ms /mu,
    (_, ms) => "   Duration  " + Number(ms) / 1000 + "s "));
  if (files) {
    const ran = new Set([...text.matchAll(/^ ✓ (.+) \(\d+ tests?\) \d+ms$/gmu)].map(m => m[1]));
    if (ran.size !== files.length || !files.every(file => ran.has(file))) throw Error();
  }
  return { files: counts.files, passed: counts.passed };
}

function execute(cwd: string, id: Check, cancel: AbortSignal, vitest: boolean, files?: string[]): Promise<Result> {
  const start = performance.now();
  const args = id === "diff" ? [...gitFlags, "diff", "--check", "--no-ext-diff", "--no-textconv"] :
    ["-s", "run", scripts[id], ...(id === "test" && files ? files : [])];
  const child = spawn(id === "diff" ? git : "pnpm", args, {
    cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: id === "diff" ? gitEnv : process.env,
  });
  return new Promise(resolve => {
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0, error: string | undefined;
    function stop(reason: string) {
      if (error) return;
      error = reason;
      // Kill the entire process group, including pnpm's shell and workers.
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const abort = () => stop("cancelled");
    const timeout = setTimeout(() => stop("timeout"), 120000);
    cancel.addEventListener("abort", abort);
    child.on("error", () => stop("spawn_failed"));
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
      stream.on("error", () => stop("read_failed"));
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 192 * 1024) stop("output_limit");
        else chunks.push(chunk);
      });
    }
    child.on("close", (exit, signal) => {
      clearTimeout(timeout);
      cancel.removeEventListener("abort", abort);
      const out = Buffer.concat(stdout), err = Buffer.concat(stderr);
      const digest = createHash("sha256").update(String(out.length) + ":").update(out).update(err).digest("hex").slice(0, 16);
      const row: Result = { id, ok: !error && exit === 0 && !signal, exit: error === "spawn_failed" ? null : exit,
        ms: Math.round(performance.now() - start), bytes, digest, ...(signal && { signal }),
        ...(err.length && { stderrBytes: err.length }) };
      if (error) return resolve({ ...row, error, ...(error === "output_limit" && { truncated: true }) });
      const clean = (b: Buffer) => stripVTControlCharacters(b.toString()).replaceAll("\r\n", "\n");
      if (row.ok && id === "test" && vitest) {
        try { Object.assign(row, testCounts(clean(out), files)); }
        catch { row.ok = false; row.error = "unverified_tests"; }
      }
      if (!row.ok) Object.assign(row, diagnostics(clean(err) + "\n" + clean(out)));
      resolve(row);
    });
  });
}

/** Explicit CLI only, never a hook. Run only in a trusted Git checkout.
 * Package scripts execute project code with the caller's permissions. */
export async function runChecks(cwd: string, request: unknown) {
  const results: Result[] = [];
  const fail = (error: string) => ({ ok: false, error, results });
  let input: z.infer<typeof checkSchema>;
  try { assertSafe(request); input = checkSchema.parse(request); }
  catch { return fail("invalid_request"); }

  const cancel = new AbortController();
  const abort = () => cancel.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, abort);
  try {
    const { checks, files } = input;
    const needsPackage = checks.some(id => id !== "diff");
    const required = needsPackage ? ["package.json", ...(files ?? [])] : [];
    cwd = realpathSync(cwd);
    const inputs = snapshot(cwd, required);
    const available = needsPackage ? packageScripts(cwd) : {};
    if (checks.some(id => id !== "diff" && !available[scripts[id]]?.trim())) return fail("missing_script");
    const vitest = /^vitest(?: run| --run)?(?: --dir [\w./-]+)?$/u.test(available.test?.trim() ?? "");
    if (files && !vitest) return fail("unsupported_filter");
    for (const id of checks) {
      if (cancel.signal.aborted) return fail("cancelled");
      const result = await execute(cwd, id, cancel.signal, vitest, files);
      results.push(result);
      if (cancel.signal.aborted || result.error === "timeout" || result.error === "output_limit")
        return fail(cancel.signal.aborted ? "cancelled" : result.error!);
      if (snapshot(cwd, required) !== inputs) return fail("inputs_changed");
    }
    return { ok: results.every(row => row.ok), inputs: inputs.slice(0, 16), results };
  } catch {
    return fail(results.length ? "inputs_changed" : "project_unavailable");
  } finally {
    for (const signal of signals) process.off(signal, abort);
  }
}
