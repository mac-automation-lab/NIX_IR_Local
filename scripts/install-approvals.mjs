// Approval is only observed. No stdin, privileged helper, trust writes or
// background daemon. The same checkpoint remains usable after a timeout.
import { readFile, writeFile, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export async function withSetupLock(path, task) {
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(path, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || attempt) throw error;
      const pid = Number(await readFile(path, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("설치 잠금을 확인하세요.");
      try { process.kill(pid, 0); }
      catch (e) {
        if (e.code !== "ESRCH") throw e;
        await unlink(path);
        continue;
      }
      throw Error("이미 진행 중인 설치가 있습니다.");
    }
  }
  try { return await task(); }
  finally { await unlink(path); }
}

export async function awaitApprovals({ advance, ready, pending, show, sleep = delay,
  now = () => performance.now(), timeout = 15 * 60 * 1000 }) {
  let result = await advance();
  const deadlines = new Map();
  while (result.status === "waiting") {
    const { phase } = result;
    if (!["hooks", "access"].includes(phase)) throw Error("Unknown permission stage.");
    if (!deadlines.has(phase)) {
      deadlines.set(phase, now() + timeout);
      await show(result);
    }
    for (;;) {
      const remaining = deadlines.get(phase) - now();
      if (remaining <= 0) return { ...result, timedOut: true };
      await sleep(Math.min(remaining, phase === "hooks" ? 5000 : 2500));
      // Another shell may have rolled back or completed this checkpoint.
      if (!await pending(phase)) return { status: "interrupted", phase };
      if (await ready(phase)) break;
    }
    // Re-enter the verifier so an approval alone never counts as success.
    result = await advance();
  }
  return result;
}
