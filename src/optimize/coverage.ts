import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compressionEnabled, lookup, optimizationEnabled, v3Enabled } from "../auto/bindings.js";
import { VERSION } from "../version.js";
import { readComparison, readDevelopment, readDevelopment312, readRelease } from "./comparison.js";
import { archivedAudit, pendingSince, turnKey, usageAudit } from "./project.js";
import { envelope, Reader, scan, tailLimit, withSessionFile } from "./usage.js";

type Audit = Awaited<ReturnType<typeof usageAudit>>;
type Receipt = Audit["receipts"][number];
const hours = 4, limit = 48;

function settlement(p: Receipt, now: number) {
  if (p.settled) return "settled";
  const since = pendingSince(p);
  if (!since || since > now) return "unmatchable";
  return p.expires <= now ? "expired" : "pending";
}

function retained(audit: Audit, now: number) {
  const rows = audit.receipts;
  const counts = { settled: 0, pending: 0, expired: 0, unmatchable: 0 };
  for (const row of rows) counts[settlement(row, now)]++;
  return {
    retained: rows.length, limit, hours, ...counts,
    submitted: rows.filter(r => r.submittedAt && !r.delegatedAt).length,
    delegated: rows.filter(r => r.delegatedAt).length,
    denied: rows.filter(r => r.denied).length,
    withBash: rows.filter(r => r.postAt).length,
    withoutBash: rows.filter(r => !r.postAt).length,
  };
}

// Observe only this thread's own, recent native completions in the requested
// working directory. A thread total may include other projects and earlier
// windows. No other sessions (including child sessions) are opened.
type Task = {
  key: string; started: number; scoped?: boolean; conflict?: boolean;
  completed?: number; total?: number; aborted?: boolean; responses?: number;
};
class CurrentThread extends Reader {
  readonly tasks = new Map<string, Task>();
  private task?: Task;
  truncated = false;
  constructor(private session: string, private cwd: string, private now: number) { super(session); }

  override accept(line: Buffer, oversized: boolean) {
    const prefix = line.subarray(0, 512).toString("utf8");
    if (this.task && /^\s*\{[^{}]*"type"\s*:\s*"turn_context"/u.test(prefix)) {
      const row = !oversized && JSON.parse(line.toString("utf8"));
      const p = row?.payload;
      if (row?.type !== "turn_context" || p?.turn_id !== this.lastStarted || p.cwd !== this.cwd ||
          p.disabled_plugin_ids?.includes("nix-ir-local@personal")) this.task.conflict = true;
      else this.task.scoped = true;
      return;
    }
    const event = envelope.exec(prefix)?.[2];
    super.accept(line, oversized);
    if (event === "task_started") {
      this.task = undefined;
      const row = !oversized && JSON.parse(line.toString("utf8"));
      const started = Date.parse(row?.timestamp);
      const key = turnKey({ session_id: this.session, turn_id: this.lastStarted });
      if (!key || row?.payload?.turn_id !== this.lastStarted ||
          !(started <= this.now && started >= this.now - hours * 3600_000)) return;
      const prior = this.tasks.get(key);
      if (prior) { prior.conflict = true; return; }
      if (this.tasks.size === limit) {
        this.truncated = true;
        this.tasks.delete(this.tasks.keys().next().value!);
      }
      this.task = { key, started };
      this.tasks.set(key, this.task);
    } else if (this.task && event === "turn_aborted") {
      this.task.aborted = true;
      this.task = undefined;
    } else if (this.task && event === "task_complete") {
      const task = this.task;
      this.task = undefined;
      const row = !oversized && JSON.parse(line.toString("utf8"));
      const at = Date.parse(row?.timestamp);
      if (row?.payload?.turn_id !== this.lastStarted || !(task.started <= at && at <= this.now)) {
        task.conflict = true;
        return;
      }
      task.completed = at;
      if (this.completed?.id === this.lastStarted && this.completed?.at === at) {
        task.total = this.result()?.lastCompleted?.total;
        task.responses = this.completed.responses;
      }
    }
  }
}

async function currentThread(cwd: string, audit: Audit | undefined, now: number, test?: Audit) {
  const id = process.env.CODEX_THREAD_ID?.toLowerCase();
  if (!id) return;
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return withSessionFile(id, home, async (file, size, deadline) => {
    const head = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const end = head.subarray(0, bytesRead).indexOf(10);
    if (end < 0) return;
    const { type, payload: p } = JSON.parse(head.subarray(0, end).toString("utf8"));
    if (type !== "session_meta" || p?.id !== id || p.session_id !== id ||
        p.agent_id || p.parent_thread_id || p.source?.subagent || p.thread_source === "subagent") return;
    const reader = new CurrentThread(id, cwd, now);
    if (!await scan(file, size, deadline, reader) || (await file.stat()).size !== size) return;
    const tasks = [...reader.tasks.values()].filter(t => t.scoped && !t.conflict && !t.aborted);
    if (!tasks.length) return;
    const receipt = (task: Task, source = audit) => source?.receipts.find(r => r.key === task.key &&
      (!task.completed || ((r.submittedAt ?? r.recoveredAt ?? r.resumedAt ?? r.delegatedAt ?? 0) <= task.completed &&
        (r.postAt ?? 0) <= task.completed && task.completed <= r.expires)));
    const latestKey = turnKey({ session_id: id, turn_id: reader.lastStarted });
    const latest = tasks.find(t => t.key === latestKey);
    const verifying = latest && test && receipt(latest, test);
    const source = verifying ? test : audit;
    const last = latest && receipt(latest, source);
    let verificationTurns = 0;
    let measured = 0, primaryTokens = 0, unavailable = 0, incompleteResponses = 0;
    const counts = { settled: 0, pending: 0, expired: 0, unmatchable: 0, unconfirmed: 0 };
    let unconfirmedPrimaryTokens = 0, pendingPrimaryTokens = 0;
    for (const task of tasks) {
      if (!task.completed) continue;
      if (test && receipt(task, test)) { verificationTurns++; continue; }
      if (!task.total) { unavailable++; continue; }
      measured++;
      primaryTokens += task.total;
      if (!Number.isSafeInteger(primaryTokens)) return;
      if (!task.responses) incompleteResponses++;
      const entry = receipt(task);
      const state = entry ? settlement(entry, now) : "unconfirmed";
      counts[state]++;
      if (state === "unconfirmed") unconfirmedPrimaryTokens += task.total;
      if (state === "pending") pendingPrimaryTokens += task.total;
    }
    return {
      scope: "current_thread_cwd", hours, limit, truncated: reader.truncated || size > tailLimit,
      latest: latest ? {
        receipt: verifying ? "verification" : last ? settlement(last, now) : "unconfirmed",
        submitVersion: last && source?.submit?.key === latest.key ? source.submit.version : null,
        postVersion: last && source?.post?.key === latest.key ? source.post.version : null,
        bashObserved: last ? !!last.postAt : null,
      } : null,
      completed: {
        measured, ...counts, unavailable, incompleteResponses, verificationTurns, primaryTokens: measured ? primaryTokens : null,
        pendingPrimaryTokens: measured ? pendingPrimaryTokens : null,
        unconfirmedPrimaryTokens: measured ? unconfirmedPrimaryTokens : null,
      },
    };
  });
}

// Never add local comparison fixtures to the bound project's counters.
async function verification(root: string) {
  const [duplicate, development, development312, release] = await Promise.all([
    readComparison(root), readDevelopment(root), readDevelopment312(root), readRelease(root),
  ]);
  return { scope: "global", duplicate: duplicate ?? null, development: development ?? null,
    development312: development312 ?? null, release: release ?? null };
}

function counters({ stats, matched, lastModel }: Pick<Audit, "stats" | "matched" | "lastModel">) {
  return {
    matched: matched ?? null,
    lastModel: lastModel && lastModel.at <= Date.now() ? lastModel : null,
    auto: stats.auto, manual: stats.manual, legacy: stats.legacy ?? null,
    unmatchedAutoSaved: stats.auto.saved - (matched?.saved ?? 0),
  };
}

/** Read-only audit. Neither a missing receipt nor a Bash-free turn proves
 * a missed hook. Retention prevents claiming complete historical coverage. */
export async function coverage(root: string, cwd: string) {
  const base = { runningVersion: VERSION, scope: "bound_project" };
  if (!isAbsolute(root) || !isAbsolute(cwd)) return { ...base, status: "unavailable", reason: "invalid_path" };
  try {
    const binding = await lookup(root, cwd);
    if (!binding) return { ...base, status: "unavailable", reason: "unbound" };
    const switches = { compression: await compressionEnabled(root), optimization: await optimizationEnabled(root),
      v3: await v3Enabled(root) };
    const enabled = switches.compression && switches.optimization;
    let reason: string | undefined;
    const audit = await usageAudit(root, binding).catch(error => {
      reason = error.code === "ENOENT" ? "no_profile" : "invalid_profile";
      return undefined;
    });
    const test = await usageAudit(root, binding, true).catch(() => undefined);
    const now = Date.now();
    const hooks = audit ? retained(audit, now) : null;
    const thread = enabled && switches.v3 ? await currentThread(await realpath(cwd), audit, now, test) : undefined;
    const prior = audit && !audit.live ? audit : await archivedAudit(root, binding).catch(() => undefined);
    if (!isDeepStrictEqual(binding, await lookup(root, cwd)))
      return { ...base, status: "unavailable", reason: "binding_changed" };
    const observed = (item: Audit["submit"]) => item ? { version: item.version, at: item.at } : null;
    const status = !enabled ? "disabled" : !audit ? "unavailable"
      : !switches.v3 || !audit.live || !audit.matched || hooks?.pending || hooks?.expired ||
        hooks?.unmatchable || thread?.completed.unconfirmed || thread?.completed.unavailable ||
        thread?.completed.incompleteResponses || thread?.truncated ||
        (process.env.CODEX_THREAD_ID && !thread?.latest) || thread?.latest?.receipt === "unconfirmed"
        ? "incomplete" : "observed";
    return {
      ...base, status, reason, switches,
      observed: { submit: observed(audit?.submit), post: observed(audit?.post) },
      hooks, currentThread: thread ?? null,
      production: audit?.live ? counters(audit) : null,
      unclassified: prior ? counters(prior) : null,
      verificationHooks: test ? { ...counters(test), hooks: retained(test, now),
        observed: { submit: observed(test.submit), post: observed(test.post) } } : null,
      verification: await verification(root),
    };
  } catch {
    return { ...base, status: "unavailable", reason: "invalid_configuration" };
  }
}
