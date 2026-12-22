import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { snapshotLock } from "./snapshotLock.js";
import { z } from "zod";
import { decode } from "../converter/decode.js";
import { fromSpec, toWire } from "../converter/encode.js";
import { assertSafe, DEFAULT_POLICY, indexTargets, IRFailure, validate, type Policy } from "../converter/validate.js";
import { identifier } from "../schema/ui.schema.js";
import type { Project } from "./project.js";
import type { Store } from "./tools.js";

const revision = z.number().int().nonnegative();
const version = z.number().int().positive();
const proposal = z.object({
  id: z.string().uuid(),
  scope: z.record(identifier, z.array(z.enum(["d", "v", "l", "p", "w", "ord", "lim", "off"])).nonempty()),
  dict: z.record(z.string().regex(/^@d[1-9]\d*$/), identifier),
}).strict();

// v counts writes (including pending proposals); r counts committed document changes.
const envelope = z.union([
  z.object({ v: version, r: revision, i: z.unknown().optional(), p: proposal.optional() }).strict(),
  z.object({
    version,
    state: z.object({ rev: revision, spec: z.unknown().optional(), pending: proposal.optional() }).strict(),
  }).strict(),
]);

function parseRecord(raw: unknown, policy: Policy) {
  assertSafe(raw);
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) throw new IRFailure("INVALID_PROJECT", "storage");
  const data = parsed.data;
  const record = "v" in data ? {
    v: data.v, r: data.r, p: data.p,
    i: data.i === undefined ? undefined : validate(data.i, policy),
  } : {
    v: data.version, r: data.state.rev, p: data.state.pending,
    i: data.state.spec === undefined ? undefined : fromSpec(data.state.spec, policy),
  };
  const { r, i, p } = record;
  // Revision zero exists on disk only while a creation proposal is outstanding.
  if ((i && r === 0) || (!i && (r !== 0 || !p))) {
    throw new IRFailure("INVALID_PROJECT", "storage");
  }
  if (p) {
    const targets = Object.keys(p.scope);
    const index = i && indexTargets(i);
    if ((i && !targets.length) || targets.some(id => !index?.has(id))
      || Object.values(p.dict).some(table => !Object.hasOwn(policy.tables, table))) {
      throw new IRFailure("INVALID_PROJECT", "storage");
    }
  }
  return record;
}

async function checkDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new IRFailure("INVALID_PROJECT", "storage");
}

async function readRecord(dir: string, path: string, policy: Policy) {
  try {
    await checkDirectory(dir);
    if (!(await lstat(path)).isFile()) throw new IRFailure("INVALID_PROJECT", "read");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      // Even with JSON escapes the maximum accepted IR fits into two MiB.
      // An open old snapshot can have zero links after an atomic replacement.
      if (!stat.isFile() || stat.nlink > 1 || stat.size > 2 * 1024 * 1024) {
        throw new IRFailure("INVALID_PROJECT", "read");
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.readFile());
      return parseRecord(JSON.parse(text), policy);
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new IRFailure("INVALID_PROJECT", "read");
  }
}

/** Persist an entire project as one replaceable UTF-8 JSON snapshot. */
export function createTextStore(root: string, policy: Policy = DEFAULT_POLICY): Store {
  const dir = resolve(root);
  function projectPath(name: string) {
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      throw new IRFailure("INVALID_PROJECT", "storage");
    }
    assertSafe(name);
    return join(dir, name + ".json");
  }

  return {
    async load(name) {
      const record = await readRecord(dir, projectPath(name), policy);
      if (!record) return { version: 0, state: { rev: 0 } };
      const state: Project = { rev: record.r };
      if (record.i) state.spec = decode(record.i, policy);
      if (record.p) state.pending = record.p;
      return { version: record.v, state };
    },

    async save(name, expectedVersion, state) {
      const path = projectPath(name);
      const { v, r, i, p } = parseRecord({ version: expectedVersion + 1, state }, policy);
      const text = JSON.stringify({ v, r, i: i && toWire(i, policy), p });
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await checkDirectory(dir);
        const release = await snapshotLock(path, {
          realpath: false,
          retries: { retries: 60, minTimeout: 10, maxTimeout: 250, randomize: true },
        });
        try {
          const current = await readRecord(dir, path, policy);
          if ((current?.v ?? 0) !== expectedVersion) throw new IRFailure("REV_CONFLICT", "save", "rev");
          const temp = path + "." + randomUUID() + ".tmp";
          try {
            await writeFile(temp, text, { mode: 0o600, flag: "wx", flush: true });
            await rename(temp, path);
          } finally {
            await rm(temp, { force: true });
          }
        } finally {
          await release();
        }
      } catch (error) {
        if (error instanceof IRFailure) throw error;
        throw new IRFailure("PROJECT_WRITE_FAILED", "save");
      }
    },
  };
}
