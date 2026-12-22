import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { IRFailure, assertSafe } from '../converter/validate.js';
import { compress, type LearnOptions } from './autoLearn.js';

const stateSchema = z.object({
  learned: z.record(z.string(), z.string()),
  misses: z.record(z.string(), z.number().int().positive()),
  requestIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
}).strict();

async function read(path: string, fallback: unknown): Promise<unknown> {
  try {
    if (!(await lstat(path)).isFile()) throw new IRFailure('INVALID_DICTIONARY', 'dictionary');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw new IRFailure('INVALID_DICTIONARY', 'dictionary');
  }
}

async function replace(path: string, data: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Use a host-owned data root. Each project has its own lock and retry history. */
export async function compressForProject<T extends object>(
  root: string,
  project: string,
  payload: T,
  options: Omit<LearnOptions, 'state'>,
) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(project)) {
    throw new IRFailure('INVALID_PROJECT', 'dictionary');
  }
  assertSafe(options.requestId);
  if (typeof options.requestId !== 'string' || !options.requestId.trim()) {
    throw new IRFailure('INVALID_LEARN_REQUEST', 'dictionary');
  }
  const requestId = createHash('sha256').update(options.requestId).digest('hex');
  const dir = join(root, project);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new IRFailure('INVALID_PROJECT', 'dictionary');
  const release = await lockfile.lock(join(dir, '.learn'), {
    realpath: false,
    retries: { retries: 60, minTimeout: 10, maxTimeout: 250, randomize: true },
  });
  try {
    const learned = join(dir, 'learned.dict.json');
    const misses = join(dir, 'miss-log.json');
    const ids = join(dir, '.request-ids.json');
    const journal = join(dir, '.pending.json');
    // After interruption the pending snapshot takes precedence over partial projections.
    const pending = await read(journal, undefined);
    const stored = stateSchema.safeParse(pending === undefined ? {
      learned: await read(learned, {}),
      misses: await read(misses, {}),
      requestIds: await read(ids, []),
    } : pending);
    if (!stored.success) throw new IRFailure('INVALID_DICTIONARY', 'dictionary');
    const result = compress(payload, { ...options, state: stored.data, requestId });
    if (pending === undefined && JSON.stringify(stored.data) === JSON.stringify(result.state)) {
      return result;
    }
    await replace(journal, result.state);
    await replace(learned, result.state.learned);
    await replace(misses, result.state.misses);
    await replace(ids, result.state.requestIds);
    await rm(journal);
    return result;
  } finally {
    await release();
  }
}
