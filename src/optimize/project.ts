import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { snapshotLock } from "../host/snapshotLock.js";
import { z } from "zod";
import { compressionEnabled, lookup, optimizationEnabled, v3Enabled, type Binding } from "../auto/bindings.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { isExcerptBase } from "./excerptReads.js";
import type { ResumeProof } from "./resume.js";
import { VERSION } from "../version.js";
import { emptyCounters, report, skipReason, statsSchema, tally, type ReadKind, type SkipReason } from "./metrics.js";

export type { SkipReason } from "./metrics.js";
export type Stats = ReturnType<typeof report>;

const count = z.number().int().nonnegative();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const nodeWorkflow = hash("node-edit-advice/v1");
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const note = z.string().trim().min(1).max(160).refine(s =>
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(s) && !isSensitive(s));
const notes = z.object({
  context: note.optional(), decision: note.optional(), constraint: note.optional(), task: note.optional(),
}).strict();
const denial = z.enum(["raw_requested", "sensitive_detected"]);
type Denial = z.infer<typeof denial>;
// Concatenate fixed-width base64url line fingerprints. No source, command,
// project name, file path or literal session identifier enters this cache.
const maxReads = 8, maxLines = 4096, readLifetime = 15 * 60 * 1000;
const coordinates = z.object({
  source: digest, start: count.positive().max(999999), size: count.positive().max(1024),
}).strict();
export type ReadCoordinates = z.infer<typeof coordinates>;
const baseline = z.object({
  id: z.uuid(), turn: digest, session: digest, file: digest, at: count,
  digest, lines: z.string().min(43).max(43 * 1024).regex(/^[a-zA-Z0-9_-]+$/u).refine(s => s.length % 43 === 0),
  ranges: z.array(coordinates).min(1).max(16).optional(),
}).strict().refine(b => !b.ranges || b.ranges.reduce((n, r) => n + r.size, 0) * 43 === b.lines.length);
type Baseline = z.infer<typeof baseline>;
export type ReadBase = Pick<Baseline, "id" | "file" | "ranges"> & { snapshot: { digest: string; lines: string[] } };
const fresh = (b: Baseline, now: number) => now >= b.at && now - b.at < readLifetime;
const amounts = {
  input: count, cached: count, uncached: count, output: count, total: count,
  responses: z.number().int().positive().optional(),
};
const children = z.object({
  ...amounts, threads: count.positive(), turns: count.positive(),
}).strict().refine(c => c.input + c.output === c.total && c.input - c.cached === c.uncached &&
  c.threads <= c.turns && c.turns <= c.total && (c.responses === undefined || c.turns <= c.responses));
// Child counters are a subset of the displayed total, never another addend.
const model = z.object({
  ...amounts, at: z.number().int().positive().max(8_640_000_000_000_000), children: children.optional(),
}).strict().refine(u => {
  const c = u.children;
  return u.total > 0 && u.input + u.output === u.total && u.input - u.cached === u.uncached &&
    (!c || c.total < u.total && c.input <= u.input && c.cached <= u.cached &&
      c.uncached <= u.uncached && c.output <= u.output &&
      (u.responses === undefined || c.responses !== undefined && c.responses < u.responses));
});
type LastModel = z.infer<typeof model>;
// Only sums of pairs observed in the same completed turn. A turn without
// compression contributes its entire model usage and zero removed tokens.
const matched = z.object({
  turns: count.positive(), total: count.positive(), saved: count,
}).strict().refine(m => m.turns <= m.total);
export type MatchedUsage = z.infer<typeof matched>;
const group = z.enum(["style", "code", "line", "multiple"]);
export type ContextBudget = {
  group: z.infer<typeof group>; targets: string[]; lookup: number;
};
type ReducedContext = {
  text: string; cost: number; hits: number; targets: string[]; pieces: string[];
};
type ContextReference = {
  session: string; fingerprint: string; cost: number; excerpt?: Omit<ReadBase, "id">;
  pieces?: string[];
  narrow?: (seen: ReadonlySet<string>) => ReducedContext | undefined;
};
const assistance = z.object({
  requests: count, files: count, hits: count, addedTokens: count,
  reused: count.optional(), omittedTokens: count.optional(),
  withheld: count.optional(), readAgain: count.optional(),
}).strict().refine(a => a.hits <= a.files);
// The menu ships separately from the hooks. Validate only the fields it
// displays, so a new receipt or cache format cannot hide a healthy project.
// Hook reads and writes still require the entire strict state below.
const metricsFields = z.object({
  v: z.literal(2), stats: statsSchema, lastModel: model.optional(), matched: matched.optional(),
});
type DashboardState = z.infer<typeof metricsFields>;
const validMatch = (s: DashboardState) => !s.matched || s.matched.saved <= s.stats.auto.before - s.stats.auto.after;
const dashboardState = metricsFields.refine(validMatch);
const state = metricsFields.extend({
  notes, assistance: assistance.optional(),
  reads: z.array(baseline).max(maxReads).optional(),
  permits: z.array(z.object({
    key: digest, expires: count, denied: z.literal(true).optional(),
    reason: denial.optional(),
    submittedAt: count.optional(), recoveredAt: count.optional(), resumedAt: count.optional(), delegatedAt: count.optional(), postAt: count.optional(), folded: count.optional(),
    supplied: count.optional(), context: z.object({
      session: digest, fingerprint: digest, category: group.optional(),
      pieces: z.array(digest).max(4).optional(),
      paths: z.array(digest).max(4).optional(), readAgain: z.literal(true).optional(),
      // Charge only this delivery. A test log or another file's duplicate
      // cannot make a speculative source attachment look productive.
      cost: count.optional(), recovered: count.optional(),
    }).strict().optional(),
    withheld: z.literal(true).optional(),
    // Undefined denotes a pre-upgrade receipt. A zero is a measured zero.
    autoSaved: count.optional(), settled: z.literal(true).optional(),
  }).strict().refine(p => (!p.reason || p.denied) &&
    (p.autoSaved === undefined ? !p.settled : (p.submittedAt ?? p.recoveredAt ?? p.resumedAt ?? p.delegatedAt) !== undefined))).max(48),
}).strict().refine(validMatch);
type State = z.infer<typeof state>;

// Called only in the same write transaction that admits the prompt or a full read.
function addBase(data: State, turn: string, session: string, at: number, base: Omit<ReadBase, "id">) {
  const list = data.reads ??= [];
  if (list.some(b => b.turn === turn && b.file === base.file)) return;
  list.push({ id: randomUUID(), turn, session, file: base.file, at,
    digest: base.snapshot.digest, lines: base.snapshot.lines.join(""), ranges: base.ranges });
  while (list.length > maxReads || list.reduce((n, b) => n + b.lines.length, 0) > maxLines * 43) list.shift();
}

// Compare-and-swap the exact snapshot observed by this invocation. Stale
// callbacks must not repopulate the index after compaction or a newer read.
function replaceBase(data: State, turn: string, session: string, at: number,
  base: Omit<ReadBase, "id">, previous?: string) {
  if (previous !== undefined) {
    const index = data.reads?.findIndex(b => b.id === previous && b.turn === turn &&
      b.session === session && b.file === base.file && !isExcerptBase(b.file)) ?? -1;
    if (index < 0) return;
    data.reads!.splice(index, 1);
  }
  addBase(data, turn, session, at, base);
}

// Include potential cache misses. Tighten the cap when recent turns often
// read again. Both optional enrichment and final admission use this rule.
function wastedRead(context: State["permits"][number]["context"]) {
  return context?.readAgain && (context.cost === undefined || (context.recovered ?? 0) < context.cost);
}
function contextLimit(s: State, now: number, budget: Pick<ContextBudget, "group" | "lookup">) {
  const recent = s.permits.filter(r => r.settled && !r.denied && r.expires > now &&
    r.context?.category === budget.group).slice(-8);
  const costly = recent.length >= 3 && 2 * recent.filter(r => wastedRead(r.context)).length >= recent.length;
  return Math.min(costly ? 128 : 256, Math.floor(budget.lookup / (costly ? 3 : 2)) - 4);
}
// 48 receipts, 31 active dates and at most 4096 line digests per project.
const maxStateBytes = 256 * 1024;
const noWrite = Symbol("noWrite");

function permission(permit: State["permits"][number]): "allowed" | Denial {
  return permit.denied ? permit.reason ?? "raw_requested" : "allowed";
}

export async function active(root: string, cwd: string, readScope?: string) {
  if (!await optimizationEnabled(root) || !await compressionEnabled(root)) return;
  return lookup(root, cwd, readScope);
}

function invalid(): never { throw new IRFailure("INVALID_OPTIMIZER_STATE", "v2"); }
const projectDigest = (binding: Binding) => hash(JSON.stringify([binding.directory, binding.project]));
export const projectId = (binding: Binding) => projectDigest(binding).slice(0, 12);
async function location(root: string, project: Binding, create: boolean) {
  if (!process.getuid) return invalid();
  const dir = await usageDirectory(root);
  for (const base of [root, dir]) {
    if (create && base === dir) await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(base);
    if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) invalid();
  }
  return join(dir, projectDigest(project)+".json");
}

async function readProfile(path: string, limit = maxStateBytes): Promise<unknown> {
  // Writers publish by atomic rename. A previously opened descriptor may
  // lose its last link before fstat. Never consume it or relax hard-link checks.
  for (let attempt = 0; attempt < 4; attempt++) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = await file.stat();
      if (!s.isFile() || s.uid !== process.getuid!() || (s.mode & 0o077) || s.size > limit) invalid();
      if (s.nlink === 0) continue;
      if (s.nlink !== 1) invalid();
      return JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  }
  return invalid();
}

// Older hooks strictly parse the shared project file. Keep optional cost
// observations in a separate, bounded cache under the same project lock.
// Invalid/missing observations can only make the prefetch rule stricter.
const charges = z.array(z.tuple([digest, count, count])).max(48);
const chargeId = (p: State["permits"][number]) =>
  hash(JSON.stringify([p.key, p.submittedAt, p.context?.fingerprint]));
async function loadCharges(path: string, data: State) {
  if (!data.permits.some(p => p.context?.category)) return;
  const cached = await readProfile(path + ".budget", 8192).catch(() => undefined);
  const rows = charges.safeParse(cached).data;
  if (!rows) return;
  for (const p of data.permits) {
    if (!p.context?.category) continue;
    const charge = rows.find(([id]) => id === chargeId(p));
    if (charge) {
      p.context.cost = charge[1];
      p.context.recovered = charge[2];
    }
  }
}
function separateCharges(data: State) {
  const rows: z.infer<typeof charges> = [];
  for (const p of data.permits) {
    if (!p.context) continue;
    if (p.context.category && p.context.cost !== undefined)
      rows.push([chargeId(p), p.context.cost, p.context.recovered ?? 0]);
    delete p.context.cost;
    delete p.context.recovered;
  }
  return rows;
}

async function read(path: string): Promise<State> {
  try {
    return state.parse(await readProfile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {
      v: 2, notes: {}, stats: emptyCounters(), permits: [],
    };
    return invalid();
  }
}

// The first submission selects a store for this turn. Follow-ups, including
// denials, cannot switch stores. Both use the original project lock, but the
// separate file keeps test receipts, read caches and context budgets out of
// production, including in older dashboards that only enumerate *.json.
const verificationSuffix = ".verify";
async function profile(path: string, key?: string, verify = false) {
  if (!key && verify) return { path: path + verificationSuffix, data: await read(path + verificationSuffix) };
  const data = await read(path);
  if (key && !data.permits.some(p => p.key === key)) {
    const test = await read(path + verificationSuffix);
    if (verify || test.permits.some(p => p.key === key)) return { path: path + verificationSuffix, data: test };
  }
  return { path, data };
}

export class Project {
  constructor(private root: string, private project: Binding) {}

  // Keep one optional, bounded observation per event outside the strict
  // profile schema. Older installed hooks can continue reading the profile.
  // Neither permissions nor usage calculations ever consult these files.
  async observeHook(event: "submit" | "post", key: string) {
    try {
      const { path, data } = await profile(await location(this.root, this.project, false), key);
      if (dirname(path) !== join(this.root, liveName) || !data.permits.some(p => p.key === key)) return;
      const stamp = observation.parse({ event, key, profile: projectDigest(this.project),
        version: VERSION, at: Date.now() });
      const temp = path + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(stamp), { flag: "wx", mode: 0o600 });
        await rename(temp, path + "." + event);
      } finally { await rm(temp, { force: true }); }
    } catch { /* Diagnostic failures cannot change a hook's decision. */ }
  }

  private async load(key?: string, verify = false): Promise<State> {
    const path = await location(this.root,this.project,true);
    return (await profile(path, key, verify)).data;
  }

  private async edit<T>(fn: (data: State) => T, key?: string, verify = false, budget = false) {
    const base = await location(this.root,this.project,true);
    // A burst of 16 simultaneous callbacks must not run out of retries even
    // when each writer initially collides with all the others.
    const release = await snapshotLock(base, { realpath:false, retries:{retries:32,minTimeout:6,maxTimeout:60,randomize:true} });
    const temp = base + "." + randomUUID();
    try {
      const { path, data } = await profile(base, key, verify);
      if (budget) await loadCharges(path, data);
      if (data.reads) {
        const now = Date.now();
        data.reads = data.reads.filter(b => fresh(b, now));
      }
      const result = fn(data);
      if (result === noWrite) return result;
      const checked = state.parse(data);
      const rows = separateCharges(checked);
      const encoded = JSON.stringify(checked);
      if (Buffer.byteLength(encoded) > maxStateBytes) invalid();
      await writeFile(temp, encoded, { mode:0o600, flag:"wx" });
      await rename(temp,path);
      if (budget && rows.length) {
        try {
          await writeFile(temp, JSON.stringify(rows), { mode:0o600, flag:"wx" });
          await rename(temp, path + ".budget");
        } catch { /* Optional cost data cannot invalidate a committed outcome. */ }
      }
      return result;
    } finally {
      await rm(temp,{force:true}).catch(() => {});
      await release();
    }
  }

  async stats() {
    const data = await this.load();
    const test = await usageAudit(this.root, this.project, true).catch(() => undefined);
    return { ...report(data.stats), ...(data.assistance && { assistance: data.assistance }),
      ...(test && { verificationHooks: { ...test.stats, assistance: test.assistance,
        matched: test.matched ?? null, lastModel: test.lastModel ?? null } }) };
  }
  async rememberModel(key: string, value: LastModel, shell = false) {
    if (!model.safeParse(value).success || value.at > Date.now()) return;
    // A completion can be discovered on a later day. Check the host's actual
    // completion time against this receipt, not the time of this lookup. A
    // replay with an evicted key cannot match a newly issued, later receipt.
    const find = (s: State) => s.permits.find(p => p.key === key && !p.settled && (!shell || !!p.postAt) &&
      (p.submittedAt ?? p.recoveredAt ?? p.resumedAt ?? p.delegatedAt ?? 0) <= value.at && (p.postAt ?? 0) <= value.at && value.at <= p.expires);
    if (!find(await this.load(key))) return;
    await this.edit(s => {
      const receipt = find(s);
      if (!receipt) return noWrite;
      // Legacy receipts that observed a Bash result also counted every
      // automatic fold. Only zero folds have an exact, recoverable delta.
      if (receipt.autoSaved === undefined && !receipt.folded && receipt.submittedAt &&
          receipt.postAt && receipt.submittedAt <= receipt.postAt) receipt.autoSaved = 0;
      // Keep the latest panel monotonic, but independent conversations may
      // complete out of order or in the same millisecond.
      if ((s.lastModel?.at ?? 0) < value.at) s.lastModel = value;
      else if (receipt.autoSaved === undefined) return noWrite;
      if (receipt.autoSaved !== undefined) {
        const usage = s.matched ??= { turns: 0, total: 0, saved: 0 };
        usage.turns++;
        usage.total += value.total;
        usage.saved += receipt.autoSaved;
        receipt.settled = true;
      }
    }, key);
  }
  async supplementLimit(group: ContextBudget["group"], lookup: number, key?: string) {
    const { path, data } = await profile(await location(this.root,this.project,true), key);
    await loadCharges(path, data);
    return contextLimit(data, Date.now(), {group, lookup});
  }
  // Only reuse previously delivered excerpts from a completed turn in
  // this session. A reference never becomes a new base or extends its TTL.
  // This marker denotes advice followed by tool activity, not a successful edit
  // or proof of current file contents. Never use it for read substitution.
  async recentNodeWork(key: string, session: string) {
    const now = Date.now(), id = hash(session);
    return (await this.load(key)).permits.some(p => p.key !== key && !p.denied && !p.delegatedAt &&
      p.supplied === 0 && p.context?.session === id && p.context.fingerprint === nodeWorkflow &&
      !!p.submittedAt && !!p.postAt && p.postAt >= p.submittedAt && p.postAt <= now &&
      p.expires > now && now - p.submittedAt < 600_000);
  }
  async supply(key: string, files: number, hits: number, addedTokens: number,
    reference?: ContextReference, budget?: ContextBudget, nodeSession?: string) {
    const choice = await this.edit(s => {
      const now = Date.now();
      const p = s.permits.find(p => p.key === key && p.expires > now);
      if (!p || p.settled || p.denied || p.withheld || p.supplied !== undefined || !p.submittedAt) return noWrite;
      const session = reference && hash(reference.session);
      const prior = reference && session && files ? s.permits.flatMap(other =>
        other.key !== key && other.settled && !other.denied && !!other.supplied &&
        other.context?.session === session && !!other.submittedAt && other.submittedAt <= p.submittedAt! &&
        other.submittedAt <= now && now - other.submittedAt < 10 * 60 * 1000 && other.expires > now
          ? [{ ...other.context, files: other.supplied }] : []) : [];
      const reuse = reference && reference.cost < addedTokens &&
        prior.some(r => r.fingerprint === reference.fingerprint);
      // Recheck live receipts under the same lock as admission. A compaction
      // or a denied turn cannot supply the basis for a later reduction.
      const partial = !reuse && prior.length && reference?.narrow
        ? reference.narrow(new Set(prior.flatMap(r => r.pieces ?? []))) : undefined;
      const cost = partial?.cost ?? addedTokens;
      const a = s.assistance ??= { requests: 0, files: 0, hits: 0, addedTokens: 0 };
      // A repeated generic scheduling hint conveys no new source data.
      // Only a completed delivery in this thread can suppress the next
      // identical hint. A skipped hint cannot renew its own lifetime.
      if (!files && session && reference && !budget && !nodeSession) {
        const duplicate = s.permits.some(r => r.key !== key && r.settled && !r.denied &&
          r.supplied === 0 && r.submittedAt && r.submittedAt <= p.submittedAt! && r.submittedAt <= now &&
          now - r.submittedAt < 600_000 && r.expires > now && r.context?.session === session &&
          r.context.fingerprint === reference.fingerprint);
        if (duplicate) {
          p.withheld = true;
          a.withheld = (a.withheld ?? 0) + 1;
          return "withheld" as const;
        }
        p.context = { session, fingerprint: reference.fingerprint };
      }
      if (!reuse && budget) {
        // Back off for one exact file in this session after two consecutive
        // completed deliveries that prompted another read and did not pay
        // for themselves. A fresh request can still use ordinary tools, and a cheap
        // reference is never suppressed. Omitted turns cannot renew the pause.
        const target = budget.targets.length === 1 && hash(budget.targets[0]);
        const recent = target && !partial && files === 1 && reference?.pieces?.length === 1
          ? prior.filter(r => r.files === 1 && r.category === budget.group && r.pieces?.length === 1 &&
              r.paths?.length === 1 && r.paths[0] === target).slice(-2)
          : [];
        const pause = recent.length === 2 && recent.every(wastedRead);
        if (pause || cost > contextLimit(s, now, budget)) {
          p.withheld = true;
          a.withheld = (a.withheld ?? 0) + 1;
          return "withheld" as const;
        }
      }
      p.supplied = reuse ? 0 : partial?.targets.length ?? files;
      if (nodeSession && !files && !reference)
        p.context = { session: hash(nodeSession), fingerprint: nodeWorkflow };
      a.requests++;
      if (reuse && reference) {
        a.reused = (a.reused ?? 0) + 1;
        a.omittedTokens = (a.omittedTokens ?? 0) + addedTokens - reference.cost;
        a.addedTokens += reference.cost;
        return "reference" as const;
      }
      if (reference && session && p.supplied) p.context = {
        // An omitted section must never be certified again by a new receipt.
        session, fingerprint: partial ? hash("partial:" + key) : reference.fingerprint, cost,
        pieces: partial?.pieces ?? reference.pieces,
        ...(budget && { category: budget.group, paths: (partial?.targets ?? budget.targets).map(hash) }),
      };
      if (!partial && session && files && reference?.excerpt) addBase(s, key, session, now, reference.excerpt);
      a.files += p.supplied;
      a.hits += partial?.hits ?? hits;
      a.addedTokens += cost;
      if (partial) {
        a.reused = (a.reused ?? 0) + 1;
        a.omittedTokens = (a.omittedTokens ?? 0) + addedTokens - cost;
        return { additionalContext: partial.text };
      }
      return "full" as const;
    }, key, false, !!budget);
    return choice === noWrite || choice === "withheld" ? undefined : choice;
  }
  async query() { return this.edit(s => { s.stats.queries++; return report(s.stats); }); }
  async skip(reason: SkipReason, key?: string) {
    if (!skipReason.safeParse(reason).success) invalid();
    return this.recordOutcome(reason, key);
  }
  async record(before: number, after: number, repeats: number, key?: string) {
    if (![before, after, repeats].every(n => Number.isSafeInteger(n) && n >= 0) || before <= after) invalid();
    return this.recordOutcome({ before, after, repeats }, key);
  }
  async readCandidates(turn: string, session: string): Promise<ReadBase[]> {
    const id = hash(session), now = Date.now();
    const bases = ((await this.load(turn)).reads ?? []).filter(b => b.turn === turn && b.session === id && fresh(b, now));
    const allowExcerpts = bases.some(b => isExcerptBase(b.file)) && await v3Enabled(this.root);
    return bases.filter(b => allowExcerpts || !isExcerptBase(b.file))
      .map(b => ({ id: b.id, file: b.file, ranges: b.ranges,
        snapshot: { digest: b.digest, lines: b.lines.match(/.{43}/gu)! } }));
  }
  async readBase(turn: string, session: string, file: string, snapshot: { digest: string; lines: string[] }, target?: string) {
    const prior = (await this.readCandidates(turn, session)).find(b => b.file === file);
    if (prior) return prior;
    await this.rememberRead(turn, session, file, snapshot, target ? [target] : []);
  }
  // Only a complete unmodified result can seed a baseline. Two simultaneous
  // first reads both pass in full, even if one wins the lock.
  async rememberRead(turn: string, session: string, file: string, snapshot: ReadBase["snapshot"],
    targets: string[], ranges?: ReadCoordinates[], replaceId?: string) {
    await this.edit(data => {
      const now = Date.now();
      const receipt = data.permits.find(p => p.key === turn && p.expires > now);
      if (!receipt || receipt.settled) return noWrite;
      const status = permission(receipt);
      if (status === "allowed") {
        // Count at most one verified read of a supplied file per turn.
        if (data.assistance && receipt.context && !receipt.context.readAgain &&
            targets.some(target => receipt.context?.paths?.includes(hash(target)))) {
          receipt.context.readAgain = true;
          data.assistance.readAgain = (data.assistance.readAgain ?? 0) + 1;
        }
        replaceBase(data, turn, hash(session), now, { file, snapshot, ranges }, replaceId);
      }
      tally(data.stats, "auto", status === "allowed" ? (replaceId ? "read_reset" : "read_baseline") : status, now);
    }, turn);
  }

  // A resumed or compacted conversation may no longer contain the first read.
  async clearReads(session: unknown) {
    const id = typeof session === "string" && session ? hash(session) : undefined;
    for (const verify of [false, true]) {
      const snapshot = await this.load(undefined, verify);
      if (!snapshot.reads?.some(b => !id || b.session === id) &&
          !snapshot.permits.some(p => p.context && (!id || p.context.session === id))) continue;
      await this.edit(data => {
        data.reads = data.reads?.filter(b => id && b.session !== id);
        for (const p of data.permits) if (p.context && (!id || p.context.session === id)) delete p.context;
      }, undefined, verify);
    }
  }

  async recordRead(turn: string, baseId: string | string[], kind: ReadKind, before: number, after: number) {
    if (![before, after].every(n => Number.isSafeInteger(n) && n >= 0) || before <= after) invalid();
    return this.recordOutcome({ kind, before, after, repeats: 0 }, turn, Array.isArray(baseId) ? baseId : [baseId]);
  }

  // Unlike a delta, a grouped search contains every line and path and can
  // be decoded without a baseline. Index its verified body for exact repeats
  // only, never as a file range. Recording and admission share one lock.
  async recordSearch(turn: string, session: string, file: string, snapshot: ReadBase["snapshot"],
    before: number, after: number, previous?: string) {
    if (![before, after].every(n => Number.isSafeInteger(n) && n >= 0) || before <= after) invalid();
    return this.recordOutcome({ before, after, repeats: 0 }, turn, undefined,
      { session: hash(session), file, snapshot, previous });
  }

  private async recordOutcome(result: SkipReason | { before: number; after: number; repeats: number; kind?: ReadKind },
    key?: string, baseIds?: string[],
    search?: { session: string; file: string; snapshot: ReadBase["snapshot"]; previous?: string }) {
    const recorded = await this.edit(data => {
      const {stats, permits, reads, assistance} = data;
      const now = Date.now();
      if (key !== undefined) {
        // A raw-output follow-up can arrive during tokenization. Count this
        // command only as a skip and refuse the replacement in the same lock.
        const receipt = permits.find(p => p.key === key && p.expires > now);
        if (!receipt || receipt.settled) return noWrite;
        receipt.postAt ??= now;
        const status = permission(receipt);
        if (status !== "allowed") {
          tally(stats, "auto", status, now);
          return typeof result === "string";
        }
        if (baseIds && (!baseIds.length || !baseIds.every(id =>
          reads?.some(b => b.turn === key && b.id === id && fresh(b, now))))) {
          tally(stats, "auto", "read_reset", now);
          return false;
        }
        if (typeof result !== "string") {
          if (search) replaceBase(data, key, search.session, now,
            { file: search.file, snapshot: search.snapshot }, search.previous);
          if (assistance && receipt.context &&
              reads?.some(b => baseIds?.includes(b.id) && isExcerptBase(b.file))) {
            if (!receipt.context.readAgain) assistance.readAgain = (assistance.readAgain ?? 0) + 1;
            receipt.context.readAgain = true;
            receipt.context.recovered = (receipt.context.recovered ?? 0) + result.before - result.after;
          }
          receipt.folded = (receipt.folded ?? 0) + 1;
          if (receipt.autoSaved !== undefined) receipt.autoSaved += result.before - result.after;
        }
      }
      tally(stats, key === undefined ? "manual" : "auto", result, now);
      return true;
    }, key, false, !!baseIds);
    return recorded === true;
  }
  async notes() { return (await this.load()).notes; }
  async memo(value: unknown) {
    const parsed = notes.safeParse(value);
    if (!parsed.success) throw new IRFailure("INVALID_NOTE", "v2");
    return this.edit(s => { s.notes = parsed.data; return {fields:Object.keys(s.notes)}; });
  }

  // An opt-in for a specific host turn, never reusable by a different turn.
  // No prompt, command, session id, tool output or plaintext directory stored.
  async permit(key: string, enabled = true, reason: Denial = "raw_requested", session?: string, forwarded = false,
    verify = false) {
    return this.edit(s => {
      const now = Date.now();
      s.permits = s.permits.filter(p => p.expires > now);
      // A delegated result cannot change an existing receipt, including a
      // concurrent denial or a settled turn. It is not a user submission.
      if (forwarded && s.permits.some(p => p.key === key)) return noWrite;
      const id = session && hash(session);
      if (s.reads) s.reads = s.reads.filter(b => b.turn === key ? enabled : b.session !== id);
      const prior = s.permits.find(p => p.key === key);
      if (prior) {
        prior.submittedAt ??= now;
        if (!enabled) {
          prior.denied = true;
          if (prior.reason !== "sensitive_detected") prior.reason = reason;
        }
        return;
      }
      if (s.permits.length >= 48) s.permits.shift();
      s.permits.push({ key, ...(forwarded ? { delegatedAt: now } : { submittedAt: now }), expires: now + 4*60*60*1000, autoSaved: 0,
        ...(enabled ? {} : { denied: true, reason }) });
    }, key, verify);
  }
  // A real PostToolUse may be the first callback after a hot reload. This
  // record is never a UserPromptSubmit observation. Don't overwrite any
  // concurrent decision or extend the lifetime of the host's original turn.
  async recover(key: string, started: number, verify: boolean) {
    return await this.edit(s => {
      const now = Date.now(), expires = started + 4 * 3600_000;
      if (!Number.isSafeInteger(started) || started > now || expires <= now ||
          s.permits.some(p => p.key === key)) return noWrite;
      s.permits = s.permits.filter(p => p.expires > now);
      if (s.permits.length >= 48) s.permits.shift();
      s.permits.push({ key, recoveredAt: now, expires, autoSaved: 0 });
      return true;
    }, key, verify) === true;
  }

  // A resumed task gets a fresh read cache and a separate usage delta. The
  // original receipt determines the store, denial and absolute expiry.
  async resume(previous: string, key: string, proof: ResumeProof) {
    const base = await location(this.root, this.project, false);
    const origin = await profile(base, previous);
    const verify = origin.path.endsWith(verificationSuffix);
    const result = await this.edit(s => {
      const now = Date.now();
      const prior = s.permits.find(p => p.key === previous);
      const since = prior?.submittedAt ?? prior?.recoveredAt ?? prior?.resumedAt;
      if (!prior || !since || prior.delegatedAt || prior.settled || prior.denied ||
          since < proof.started - 1000 || since > proof.interrupted || prior.expires <= now ||
          (prior.postAt ?? 0) > proof.interrupted || s.permits.some(p => p.key === key)) return noWrite;
      s.permits = s.permits.filter(p => p.expires > now);
      if (s.permits.length >= 48) s.permits.shift();
      s.permits.push({ key, resumedAt: now, expires: prior.expires, autoSaved: 0 });
      return true;
    }, key, verify);
    return result === true;
  }
  async allowed(key: string) {
    return (await this.load(key)).permits.some(p => p.key === key && !p.denied && !p.settled && p.expires > Date.now());
  }

  // Record the first actual Bash callback even if its output needs no reduction.
  // No CLI logs invocation can substitute for a per-turn hook receipt.
  async observeResult(key: string): Promise<"allowed" | "missing_permit" | Denial> {
    const prior = (await this.load(key)).permits.find(p => p.key === key && p.expires > Date.now());
    if (!prior || prior.settled) return "missing_permit";
    if (prior.postAt) return permission(prior);
    const status = await this.edit(({ permits }) => {
      const p = permits.find(p => p.key === key && p.expires > Date.now());
      if (!p || p.settled) return noWrite;
      p.postAt ??= Date.now();
      return permission(p);
    }, key);
    return status === noWrite ? "missing_permit" : status;
  }

  async evidence(key: string) {
    const receipt = (await this.load(key)).permits.find(p => p.key === key && p.expires > Date.now());
    if (!receipt?.submittedAt && !receipt?.recoveredAt && !receipt?.resumedAt && !receipt?.delegatedAt) return { state: "unconfirmed" as const };
    return { state: "observed" as const, submittedAt: receipt.submittedAt,
      ...(receipt.recoveredAt && { recoveredAt: receipt.recoveredAt }),
      ...(receipt.resumedAt && { resumedAt: receipt.resumedAt }),
      ...(receipt.delegatedAt && { delegatedAt: receipt.delegatedAt }), firstBashAt: receipt.postAt ?? null,
      eligible: !receipt.denied, automaticFolds: receipt.folded ?? 0,
      ...(receipt.denied && receipt.reason && { denialReason: receipt.reason }),
      ...(receipt.withheld && { contextWithheld: true }),
      ...(receipt.supplied !== undefined && { suppliedFiles: receipt.supplied }) };
  }
}

export function turnKey(e: Record<string,unknown>) {
  if (![e.session_id,e.turn_id].every(id => typeof id === "string" && id.length > 0 && id.length <= 128)) return;
  return hash(JSON.stringify([e.session_id,e.turn_id]));
}

const volume = () => ({ before: 0, after: 0, saved: 0, folds: 0 });
type Volume = ReturnType<typeof volume>;
const groups = ["auto", "manual", "logs", "duplicate", "changed"] as const;
export type DashboardMetrics = Volume & Record<typeof groups[number], Volume> & {
  projects: number; skipped: number; lastModel?: LastModel; matched?: MatchedUsage;
};
export type DashboardRow = { id: string; label?: string; metrics: DashboardMetrics };
function emptyMetrics(): DashboardMetrics {
  return { ...volume(), projects: 0, skipped: 0, logs: volume(), duplicate: volume(),
    changed: volume(), auto: volume(), manual: volume() };
}

function add(out: Volume, row: Volume) {
  for (const key of ["before", "after", "folds", "saved"] as const) {
    out[key] += row[key];
    if (!Number.isSafeInteger(out[key])) invalid();
  }
}

async function readDashboard(path: string) {
  const data = dashboardState.parse(await readProfile(path));
  const stats = report(data.stats);
  // Match Swift's ToolVolume checks here. Invalid legacy or derived totals
  // should skip just this file, not invalidate every row in the menu.
  for (const row of [stats, ...groups.map(k => stats[k]), ...(stats.legacy ? [stats.legacy] : [])]) {
    if (![row.before, row.after, row.saved, row.folds].every(n => Number.isSafeInteger(n) && n >= 0) ||
        (row.folds ? row.saved < row.folds : row.before !== 0)) invalid();
  }
  return { data, stats };
}

function include(result: DashboardMetrics, data: DashboardState, stats: Stats) {
  if (data.lastModel && data.lastModel.at <= Date.now() + 60_000 &&
      data.lastModel.at > (result.lastModel?.at ?? 0)) result.lastModel = data.lastModel;
  if (data.matched) {
    const m = result.matched ??= { turns: 0, total: 0, saved: 0 };
    for (const key of ["turns", "total", "saved"] as const) {
      m[key] += data.matched[key];
      if (!Number.isSafeInteger(m[key])) invalid();
    }
  }
  result.projects++;
  add(result, stats);
  for (const key of groups) add(result[key], stats[key]);
}

// Single read per project for both scopes. A broken project does not conceal
// healthy totals. No notes, permit keys, file locations or line digests leave
// the loader. The short display ID must never be used to open a state file.
async function collect(root: string, rows?: DashboardRow[], history = false) {
  const dir = history ? join(root, ".v2") : await usageDirectory(root);
  const result = emptyMetrics();
  for (const path of [root, dir]) {
    const info = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") invalid();
    });
    if (!info) return result;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) invalid();
  }
  const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).sort();
  for (const [index, name] of files.entries()) {
    const item = await readDashboard(join(dir, name)).catch(() => undefined);
    if (!item) { result.skipped++; continue; }
    const { data, stats } = item;
    include(result, data, stats);
    // Bound the menu payload, never the totals. Duplicate short IDs cannot
    // be selected unambiguously; projects minus rows.length reports omissions.
    if (!rows || rows.length >= 512) continue;
    const id = name.slice(0, 12);
    if (files[index - 1]?.startsWith(id) || files[index + 1]?.startsWith(id)) continue;
    const metrics = emptyMetrics();
    include(metrics, data, stats);
    rows.push({ id, metrics });
  }
  return result;
}

export function dashboard(root: string) {
  return collect(root);
}

export async function dashboardDetails(root: string, history = false) {
  const rows: DashboardRow[] = [];
  return { ...await collect(root, rows, history), rows };
}

// Derive a warning only from a host task with an actual shell call.
// This diagnostic is never a permit and cannot settle usage.
const health = z.object({
  at: count.positive(), state: z.enum(["missingSubmission", "missingRecovery", "missingResult", "recovered", "active", "protected"]),
}).strict();
export type HookHealth = z.infer<typeof health>;
// Keep the turn digest local. Legacy indicators have no key and cannot be
// corrected by matching a timestamp alone.
const storedHealth = health.extend({ key: digest.optional() });
const healthWindow = 4 * 60 * 60 * 1000;
async function readHealth(path: string) {
  const item = storedHealth.safeParse(await readProfile(path + ".health", 256).catch(() => undefined));
  const now = Date.now();
  if (item.success && item.data.at <= now && item.data.at > now - healthWindow) return item.data;
}
type Receipt = State["permits"][number];
function receiptHealth(r: Receipt): HookHealth["state"] {
  if (!r.postAt) return "missingResult";
  if (r.denied) return "protected";
  return r.resumedAt || r.recoveredAt ? "recovered" : "active";
}
function improvesHealth(prior: HookHealth, receipt: Receipt) {
  if (prior.state === "missingResult") return !!receipt.postAt;
  return (prior.state === "missingSubmission" || prior.state === "missingRecovery") &&
    !!(receipt.submittedAt || receipt.resumedAt || receipt.recoveredAt || receipt.postAt);
}
export async function noteHookHealth(root: string, binding: Binding, key: string, at: number,
  trigger: "composer" | "resume_interrupted_task" = "composer") {
  const path = await location(root,binding,false);
  const now = Date.now();
  if (at > now || at <= now - healthWindow) return false;
  // Never create projects from rollout discovery. Test tasks have separate
  // receipts, including resumptions, and cannot silence a production warning.
  const visible = state.safeParse(await readProfile(path).catch(() => undefined));
  if (!visible.success || !visible.data.permits.length) return false;
  const prior = await readHealth(path);
  if (prior && prior.at > at) return false;
  const receipt = visible.data.permits.find(r => r.key === key);
  if (prior?.at === at && (prior.key !== key || !receipt || !improvesHealth(prior, receipt))) return false;
  if (!receipt && (await read(path + verificationSuffix)).permits.some(r => r.key === key)) return false;
  if (receipt?.delegatedAt || !visible.data.permits.some(r =>
    (r.submittedAt ?? r.resumedAt ?? r.recoveredAt ?? Infinity) <= at)) return false;
  // Resuming an interrupted task does not send another UserPromptSubmit.
  const status = { at, key, state: receipt ? receiptHealth(receipt) :
    trigger === "resume_interrupted_task" ? "missingRecovery" : "missingSubmission" };
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(storedHealth.parse(status)), {flag:"wx",mode:0o600});
    await rename(temp,path+".health");
  } finally { await rm(temp,{force:true}); }
  return true;
}

// Composer-only diagnostics and input times. Read by the full
// validated filename, never a path supplied by the UI or its short display ID.
export async function menuActivity(root: string, rows: DashboardRow[]) {
  type Activity = { commands: number; reason?: string; count: number };
  const result = new Map<string, { activity?: Activity; submissions?: number[]; health?: HookHealth }>();
  const ids = new Set(rows.map(row => row.id));
  if (!ids.size) return result;
  const now = Date.now();
  const dir = await usageDirectory(root);
  for (const path of [root, dir]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) invalid();
  }
  const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).sort();
  for (const [index, file] of files.entries()) {
    const id = file.slice(0, 12);
    if (!ids.has(id) || files[index - 1]?.startsWith(id) || files[index + 1]?.startsWith(id)) continue;
    const raw = await readProfile(join(dir, file)).catch(() => undefined);
    const item = dashboardState.safeParse(raw);
    if (!item.success) continue;
    // No attribution by last activity, and no delegated or expired permits.
    // Parse only the metadata needed here so new hook fields cannot hide rows.
    const stamps = z.object({ permits: z.array(z.object({
      submittedAt: count.optional(), expires: count, delegatedAt: count.optional(),
    })).max(48) }).safeParse(raw);
    const submissions = stamps.data?.permits.flatMap(p =>
      p.submittedAt && !p.delegatedAt && p.submittedAt <= now && p.expires > now &&
      p.expires <= p.submittedAt + 14_400_000 ? [p.submittedAt] : []
    ).sort((a, b) => b - a).slice(0, 5);
    const recorded = await readHealth(join(dir,file));
    const receipts = state.safeParse(raw).data?.permits;
    const newest = receipts
      ?.filter(r => r.postAt && !r.delegatedAt && r.postAt > (recorded?.at ?? now - healthWindow) && r.postAt <= now)
      .sort((a,b) => b.postAt! - a.postAt!)[0];
    // Hook files can arrive after the rollout cursor has passed this completion.
    const late = recorded?.key && receipts?.find(r => r.key === recorded.key && !r.delegatedAt &&
      (r.postAt ?? 0) <= now && improvesHealth(recorded, r));
    const live: HookHealth | undefined = newest ? { at: newest.postAt!, state: receiptHealth(newest) } :
      recorded && { at: recorded.at, state: late ? receiptHealth(late) : recorded.state };
    const inputs = { ...(submissions?.length && { submissions }), ...(live && {health: live}) };
    const stats = report(item.data.stats);
    if (stats.folds) { result.set(id, inputs); continue; }
    const { commands, reasons } = stats.auto;
    const top = Object.entries(reasons)
      .filter(([, count]) => count > 0)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0];
    result.set(id, { ...inputs, activity: { commands, reason: top?.[0], count: top?.[1] ?? 0 } });
  }
  return result;
}

// An old receipt without its own delta can only prove a measured zero if it
// observed a result and never folded one. Keep diagnostics and sync aligned.
export function pendingSince(p: State["permits"][number]) {
  const since = p.submittedAt ?? p.recoveredAt ?? p.resumedAt ?? p.delegatedAt;
  const zero = !p.folded && p.submittedAt && p.postAt && p.submittedAt <= p.postAt;
  if (p.settled || !since || (p.autoSaved === undefined && !zero) || since > p.expires) return;
  return since;
}

// Composer may discover several completions while the user is away. Match the
// full profile digest and the turn receipt, never the selected menu row.
export async function pendingUsage(root: string) {
  const pending = new Map<string, { profile: string; since: number; expires: number }>();
  const ambiguous = new Set<string>();
  const dir = await usageDirectory(root);
  for (const path of [root, dir]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) invalid();
  }
  for (const name of await readdir(dir)) {
    if (!/^[a-f0-9]{64}\.json(?:\.verify)?$/u.test(name)) continue;
    const data = await read(join(dir, name)).catch(() => undefined);
    for (const p of data?.permits ?? []) {
      const since = pendingSince(p);
      if (!since) continue;
      if (pending.has(p.key)) ambiguous.add(p.key);
      pending.set(p.key, { profile: name.slice(0, 64), since, expires: p.expires });
    }
  }
  for (const key of ambiguous) pending.delete(key);
  return pending;
}

export { projectDigest, readDashboard };

// Existing profiles can contain both field and verification runs. Preserve the
// old counters as an unclassified archive instead of guessing by project name.
const liveName = ".live-v312";
const observation = z.object({
  event: z.enum(["submit", "post"]), key: digest, profile: digest,
  version: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u), at: count.positive(),
}).strict();

// A missing profile is not a measured zero. Never create one for an audit.
export async function usageAudit(root: string, binding: Binding, verify = false) {
  const path = await location(root, binding, false) + (verify ? verificationSuffix : "");
  const live = dirname(path) === join(root, liveName);
  const { stats, permits, matched, lastModel, assistance } = state.parse(await readProfile(path));
  const keys = new Set(permits.map(p => p.key));
  if (keys.size !== permits.length) invalid();
  async function stamp(event: "submit" | "post") {
    if (!live) return;
    const raw = await readProfile(path + "." + event, 256).catch(() => undefined);
    const item = observation.safeParse(raw).data;
    if (!item || item.event !== event || item.profile !== projectDigest(binding) || item.at > Date.now()) return;
    const receipt = permits.find(p => p.key === item.key);
    const since = event === "submit" ? receipt?.submittedAt : receipt?.postAt;
    if (receipt && since && since <= item.at && item.at <= receipt.expires) return item;
  }
  const [submit, post] = await Promise.all([stamp("submit"), stamp("post")]);
  return { live, stats: report(stats), matched, lastModel, assistance, submit, post,
    receipts: permits.map(({ key, submittedAt, recoveredAt, resumedAt, delegatedAt, expires, postAt, settled, autoSaved, folded, denied }) =>
      ({ key, submittedAt, recoveredAt, resumedAt, delegatedAt, expires, postAt, settled, autoSaved, folded, denied })) };
}

async function privateDir(path: string) {
  const stat = await lstat(path).catch(err => {
    if (err.code !== "ENOENT") invalid();
  });
  if (stat && (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)) invalid();
  return !!stat;
}

export async function archivedAudit(root: string, binding: Binding) {
  const dir = join(root, ".v2");
  if (!await privateDir(root) || !await privateDir(dir)) return;
  const { data, stats } = await readDashboard(join(dir, projectDigest(binding) + ".json"));
  return { stats, matched: data.matched, lastModel: data.lastModel };
}

export async function usageDirectory(root: string) {
  const live = join(root, liveName);
  return await privateDir(live) ? live : join(root, ".v2");
}

export async function initializeLive(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await privateDir(root)) invalid();
  const live = join(root, liveName), old = join(root, ".v2");
  const unlock = await snapshotLock(live, { realpath: false, retries: 4 });
  try {
    if (await privateDir(live)) return { initialized: false };
    const stage = live + "-" + randomUUID();
    await mkdir(stage, { mode: 0o700 });
    try {
      const files = await privateDir(old) ? (await readdir(old)).filter(f => /^[a-f0-9]{64}\.json$/u.test(f)) : [];
      for (const file of files) {
        // Validate user-authored memos independently of older counter schemas.
        // Do not copy permits, receipts, worktree fingerprints or model usage.
        const previous = z.object({ v: z.literal(2), notes }).parse(await readProfile(join(old, file)));
        const clean = state.parse({ v: 2, notes: previous.notes, stats: emptyCounters(), permits: [] });
        await writeFile(join(stage, file), JSON.stringify(clean), { flag: "wx", mode: 0o600, flush: true });
      }
      await rename(stage, live);
      return { initialized: true, projects: files.length };
    } finally { await rm(stage, { recursive: true, force: true }); }
  } finally { await unlock(); }
}
