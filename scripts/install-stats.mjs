import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

// Call only after Codex reports the installed hooks trusted and the installer
// has matched the selected cache entry to the reviewed build. Never run the
// command string from hooks.json or start a model turn to test the hook.
export async function verifyStats({ worker, cwd, threadId }) {
  let temp;
  try {
    if (!isAbsolute(worker) || basename(worker) !== "auto.cjs" || !isAbsolute(cwd)) throw Error();
    const file = await lstat(worker);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o022)) throw Error();
    const env = {
      HOME: homedir(), NIX_IR_HOME: process.env.NIX_IR_HOME || join(homedir(), ".nix-ir"),
      CODEX_HOME: process.env.CODEX_HOME || join(homedir(), ".codex"),
      NIX_IR_LOCAL_ONLY: "1", NIX_IR_CHILD: "", PATH: "/usr/bin:/bin",
    };
    if (!isAbsolute(env.NIX_IR_HOME) || !isAbsolute(env.CODEX_HOME)) throw Error();
    const invoke = (args, event) => JSON.parse(execFileSync(process.execPath, [worker, ...args], {
      cwd, env, encoding: "utf8", input: JSON.stringify(event), stdio: ["pipe", "pipe", "ignore"],
      timeout: 15000, maxBuffer: 65536,
    }));
    const { enabled, compression, optimize } = invoke(["status"]);
    if (![enabled, compression, optimize].every(flag => typeof flag === "boolean")) throw Error();
    if (!enabled || !compression || !optimize) {
      // Do not change a project exclusion, an explicit opt-out or the user's
      // statistics just to obtain a passing test.
      temp = await mkdtemp(join(tmpdir(), "nix-stats-"));
      cwd = join(temp, "project-a");
      await mkdir(cwd, { mode: 0o700 });
      Object.assign(env, { HOME: temp, NIX_IR_HOME: join(temp, "profile"), CODEX_HOME: join(temp, ".codex") });
      for (const flag of ["all", "compression", "optimize"]) {
        if (invoke([flag, "on"])[flag] !== true) throw Error();
      }
    }
    const session = !temp && typeof threadId === "string" && threadId ? threadId : undefined;
    // Plan mode skips receipts, usage synchronization and the query counter.
    const { decision, reason } = invoke(["hook"], {
      hook_event_name: "UserPromptSubmit", prompt: "NIX-IR 통계", cwd, session_id: session,
      permission_mode: "plan",
    });
    if (decision !== "block" || !reason.startsWith("[NIX-IR Local] ") ||
        !reason.endsWith("이번 입력 훅 확인 · 통계 조회 모델 호출 0회")) throw Error();
    return {
      mode: temp ? "isolated" : "project", directHook: true, liveSubmission: false,
      threadProvided: !!session, modelCalls: 0, decision,
    };
  } catch {
    // Child-process exceptions can include local paths, project names or output.
    throw Error("NIX-IR 통계 로컬 훅 검증에 실패했습니다.");
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}
