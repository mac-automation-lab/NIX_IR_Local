import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { snapshotLock } from "../host/snapshotLock.js";
import { z } from "zod";
import { compressionEnabled, lookup, optimizationEnabled, type Binding } from "../auto/bindings.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { emptyCounters, report, skipReason, statsSchema, tally, type ReadKind, type SkipReason } from "./metrics.js";

export type { SkipReason } from "./metrics.js";
export type Stats = ReturnType<typeof report>;

const count = z.number().int().nonnegative();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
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
const baseline = z.object({
  id: z.uuid(), turn: digest, session: digest, file: digest, at: count,
  digest, lines: z.string().min(43).max(43 * 1024).regex(/^[a-zA-Z0-9_-]+$/u).refine(s => s.length % 43 === 0),
}).strict();
type Baseline = z.infer<typeof baseline>;
const fresh = (b: Baseline, now: number) => now >= b.at && now - b.at < readLifetime;
const model = z.object({
  input: count, cached: count, uncached: count, output: count, total: count,
  at: z.number().int().positive().max(8_640_000_000_000_000),
  responses: z.number().int().positive().optional(),
}).strict().refine(u => u.total > 0 && u.input + u.output === u.total && u.input - u.cached === u.uncached);
type LastModel = z.infer<typeof model>;
const assistance = z.object({
  requests: count, files: count, hits: count, addedTokens: count,
}).strict().refine(a => a.hits <= a.files);
const state = z.object({
  v: z.literal(2), notes, stats: statsSchema,
  lastModel: model.optional(), assistance: assistance.optional(),
  reads: z.array(baseline).max(maxReads).optional(),
  permits: z.array(z.object({
    key: digest, expires: count, denied: z.literal(true).optional(),
    reason: denial.optional(),
    submittedAt: count.optional(), postAt: count.optional(), folded: count.optional(),
    supplied: count.optional(),
  }).strict().refine(p => !p.reason || p.denied)).max(48),
}).strict();
type State = z.infer<typeof state>;
// 48 receipts, 31 active dates and at most 4096 line digests per project.
const maxStateBytes = 256 * 1024;
const noWrite = Symbol("noWrite");

function permission(permit: State["permits"][number]): "allowed" | Denial {
  return permit.denied ? permit.reason ?? "raw_requested" : "allowed";
}

export async function active(root: string, cwd: string) {
  if (!await optimizationEnabled(root) || !await compressionEnabled(root)) return;
  return lookup(root, cwd);
}

function invalid(): never { throw new IRFailure("INVALID_OPTIMIZER_STATE", "v2"); }
async function location(root: string, project: Binding, create: boolean) {
  if (!process.getuid) return invalid();
  const dir = join(root, ".v2");
  for (const base of [root, dir]) {
    if (create && base === dir) await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(base);
    if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) invalid();
  }
  return join(dir, hash(JSON.stringify([project.directory,project.project]))+".json");
}

async function read(path: string, allowMissing = true): Promise<State> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = await file.stat();
    if (!s.isFile() || s.uid !== process.getuid!() || (s.mode & 0o077) || s.nlink !== 1 || s.size > maxStateBytes) invalid();
    return state.parse(JSON.parse(await file.readFile("utf8")));
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return {
      v: 2, notes: {}, stats: emptyCounters(), permits: [],
    };
    return invalid();
  } finally {
    await file?.close();
  }
}

export class Project {
  constructor(private root: string, private project: Binding) {}

  private async load(): Promise<State> {
    const path = await location(this.root,this.project,true);
    return read(path);
  }

  private async edit<T>(fn: (data: State) => T) {
    const path = await location(this.root,this.project,true);
    // A burst of 16 simultaneous callbacks must not run out of retries even
    // when each writer initially collides with all the others.
    const release = await snapshotLock(path, { realpath:false, retries:{retries:32,minTimeout:6,maxTimeout:60,randomize:true} });
    const temp = path + "." + randomUUID();
    try {
      const data = await read(path);
      if (data.reads) {
        const now = Date.now();
        data.reads = data.reads.filter(b => fresh(b, now));
      }
      const result = fn(data);
      if (result === noWrite) return result;
      const encoded = JSON.stringify(state.parse(data));
      if (Buffer.byteLength(encoded) > maxStateBytes) invalid();
      await writeFile(temp, encoded, { mode:0o600, flag:"wx" });
      await rename(temp,path);
      return result;
    } finally {
      await rm(temp,{force:true}).catch(() => {});
      await release();
    }
  }

  async stats() {
    const data = await this.load();
    return { ...report(data.stats), ...(data.assistance && { assistance: data.assistance }) };
  }
  async rememberModel(key: string, value: LastModel) {
    const current = await this.load();
    if ((current.lastModel?.at ?? 0) >= value.at || !current.permits.some(p => p.key === key)) return;
    await this.edit(s => {
      if ((s.lastModel?.at ?? 0) >= value.at || !s.permits.some(p => p.key === key)) return noWrite;
      s.lastModel = value;
    });
  }
  async supply(key: string, files: number, hits: number, addedTokens: number) {
    return await this.edit(s => {
      const p = s.permits.find(p => p.key === key && p.expires > Date.now());
      if (!p || p.denied || p.supplied !== undefined) return noWrite;
      p.supplied = files;
      const a = s.assistance ??= { requests: 0, files: 0, hits: 0, addedTokens: 0 };
      a.requests++;
      a.files += files;
      a.hits += hits;
      a.addedTokens += addedTokens;
      return true;
    }) === true;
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
  // Start from the first unmodified result. Never promote a delta to a base.
  // Two simultaneous first reads both pass in full, even if one wins the lock.
  async readBase(turn: string, session: string, file: string, snapshot: { digest: string; lines: string[] }) {
    const prior = (await this.load()).reads?.find(b => b.turn === turn && b.file === file && fresh(b, Date.now()));
    if (prior) return { id: prior.id, snapshot: { digest: prior.digest, lines: prior.lines.match(/.{43}/gu)! } };
    await this.edit(data => {
      const now = Date.now();
      const receipt = data.permits.find(p => p.key === turn && p.expires > now);
      if (!receipt) return noWrite;
      const status = permission(receipt);
      if (status === "allowed") {
        const list = data.reads ??= [];
        if (!list.some(b => b.turn === turn && b.file === file)) {
          list.push({ id: randomUUID(), turn, session: hash(session), file, at: now,
            digest: snapshot.digest, lines: snapshot.lines.join("") });
          while (list.length > maxReads || list.reduce((n, b) => n + b.lines.length, 0) > maxLines * 43) list.shift();
        }
      }
      tally(data.stats, "auto", status === "allowed" ? "read_baseline" : status, now);
    });
  }

  // A resumed or compacted conversation may no longer contain the first read.
  async clearReads(session: unknown) {
    const id = typeof session === "string" && session ? hash(session) : undefined;
    if (!(await this.load()).reads?.some(b => !id || b.session === id)) return;
    await this.edit(data => { data.reads = data.reads?.filter(b => id && b.session !== id); });
  }

  async recordRead(turn: string, baseId: string, kind: ReadKind, before: number, after: number) {
    if (![before, after].every(n => Number.isSafeInteger(n) && n >= 0) || before <= after) invalid();
    return this.recordOutcome({ kind, before, after, repeats: 0 }, turn, baseId);
  }

  private async recordOutcome(result: SkipReason | { before: number; after: number; repeats: number; kind?: ReadKind },
    key?: string, baseId?: string) {
    const recorded = await this.edit(({stats, permits, reads}) => {
      const now = Date.now();
      if (key !== undefined) {
        // A raw-output follow-up can arrive during tokenization. Count this
        // command only as a skip and refuse the replacement in the same lock.
        const receipt = permits.find(p => p.key === key && p.expires > now);
        if (!receipt) return noWrite;
        receipt.postAt ??= now;
        const status = permission(receipt);
        if (status !== "allowed") {
          tally(stats, "auto", status, now);
          return typeof result === "string";
        }
        if (baseId && !reads?.some(b => b.turn === key && b.id === baseId && fresh(b, now))) {
          tally(stats, "auto", "read_reset", now);
          return false;
        }
        if (typeof result !== "string") receipt.folded = (receipt.folded ?? 0) + 1;
      }
      tally(stats, key === undefined ? "manual" : "auto", result, now);
      return true;
    });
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
  async permit(key: string, enabled = true, reason: Denial = "raw_requested", session?: string) {
    return this.edit(s => {
      const now = Date.now();
      s.permits = s.permits.filter(p => p.expires > now);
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
      s.permits.push({ key, submittedAt: now, expires: now + 4*60*60*1000, ...(enabled ? {} : { denied: true, reason }) });
    });
  }
  async allowed(key: string) {
    return (await this.load()).permits.some(p => p.key === key && !p.denied && p.expires > Date.now());
  }

  // Record the first actual Bash callback even if its output needs no reduction.
  // No CLI logs invocation can substitute for a per-turn hook receipt.
  async observeResult(key: string): Promise<"allowed" | "missing_permit" | Denial> {
    const prior = (await this.load()).permits.find(p => p.key === key && p.expires > Date.now());
    if (!prior) return "missing_permit";
    if (prior.postAt) return permission(prior);
    const status = await this.edit(({ permits }) => {
      const p = permits.find(p => p.key === key && p.expires > Date.now());
      if (!p) return noWrite;
      p.postAt ??= Date.now();
      return permission(p);
    });
    return status === noWrite ? "missing_permit" : status;
  }

  async evidence(key: string) {
    const receipt = (await this.load()).permits.find(p => p.key === key && p.expires > Date.now());
    if (!receipt?.submittedAt) return { state: "unconfirmed" as const };
    return { state: "observed" as const, submittedAt: receipt.submittedAt, firstBashAt: receipt.postAt ?? null,
      eligible: !receipt.denied, automaticFolds: receipt.folded ?? 0,
      ...(receipt.supplied !== undefined && { suppliedFiles: receipt.supplied }) };
  }
}

export function turnKey(e: Record<string,unknown>) {
  if (![e.session_id,e.turn_id].every(id => typeof id === "string" && id.length > 0 && id.length <= 128)) return;
  return hash(JSON.stringify([e.session_id,e.turn_id]));
}

// Read-only total for the menu. Never return filenames, project notes,
// permits or cache keys. A broken project does not conceal healthy totals.
export async function dashboard(root: string) {
  const dir = join(root, ".v2");
  const volume = () => ({ before: 0, after: 0, saved: 0, folds: 0 });
  const result = { ...volume(), projects: 0, skipped: 0, logs: volume(), duplicate: volume(),
    changed: volume(), auto: volume(), manual: volume() };
  let latest: LastModel | undefined;
  const add = (out: ReturnType<typeof volume>, row: ReturnType<typeof volume>) => {
    for (const key of ["before", "after", "folds", "saved"] as const) {
      out[key] += row[key];
      if (!Number.isSafeInteger(out[key])) invalid();
    }
  };
  for (const path of [root, dir]) {
    const info = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") invalid();
    });
    if (!info) return result;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) invalid();
  }
  for (const name of await readdir(dir)) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const data = await read(join(dir, name), false).catch(() => undefined);
    if (!data) { result.skipped++; continue; }
    const stats = report(data.stats);
    if (data.lastModel && data.lastModel.at <= Date.now() + 60_000 &&
        data.lastModel.at > (latest?.at ?? 0)) latest = data.lastModel;
    result.projects++;
    add(result, stats);
    for (const key of ["auto", "manual", "logs", "duplicate", "changed"] as const) add(result[key], stats[key]);
  }
  return latest ? { ...result, lastModel: latest } : result;
}
