import lockfile, { type LockOptions } from "proper-lockfile";

// Different store instances can target the same JSON file. Queue local
// writers before asking the OS for the lock so two callbacks cannot attempt
// to reclaim one stale directory at once. Keep the cross-process lock.
const waiting = new Map<string, Promise<void>>();

export async function snapshotLock(path: string, options: LockOptions) {
  const previous = waiting.get(path);
  let ready!: () => void;
  const current = new Promise<void>(resolve => { ready = resolve; });
  waiting.set(path, current);
  const advance = () => {
    if (waiting.get(path) === current) waiting.delete(path);
    ready();
  };
  await previous;
  try {
    const release = await lockfile.lock(path, options);
    return async () => {
      try { await release(); }
      finally { advance(); }
    };
  } catch (error) {
    advance();
    throw error;
  }
}
