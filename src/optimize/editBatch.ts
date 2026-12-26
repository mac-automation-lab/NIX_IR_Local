import { safePath, safeReadPath } from "./focus.js";

// The trusted part of a batch is a fixed ordering, never a command from a
// repo, prompt or tool response. Execution stays in the current host. A
// conditional continuation is possible with functions.exec, not with
// parallel tool calls. A host without that capability must use separate calls.
const disallow = /[;&|<>$\\\x60]|\s--?|금지|말고|제외|없이|취소|하지|마세요|읽기\s*전용|계획만|먼저|따로|하나씩|단계별|병렬|순서대로|승인\s*(?:후|전)|확인\s*받|\b(?:skip|avoid|except|not|never|don't|without|no|plan|only|separately|first|before|parallel|approval|permission|dry.run)\b/iu;

export function editBatch(text: string) {
  if (text.length > 1600) return;
  const plain = text.replace(/\x60[A-Za-z_$][\w$]*(?:\(\))?\x60/gu, " ");
  if (disallow.test(plain) ||
      !/수정|고쳐|고치|변경|추가|개선|구현|바꿔|\b(?:fix|edit|update|change|modify|implement|adjust|replace)\b/iu.test(text) ||
      !/실행|돌려|\brun\s+pnpm\b/iu.test(text)) return;
  // Require a literal requested check. Never infer permission from the
  // project having a test script or from an unqualified file reference.
  const checks = [...text.matchAll(/(?:^|\s)pnpm (?:exec vitest run ((?:\.\/)?[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)|test|typecheck)(?=\s|$)/gu)];
  if (!checks.length || checks.length > 3 || checks.length !== text.match(/\bpnpm\b/gu)?.length) return;
  for (const [,file] of checks) {
    const path = file?.replace(/^\.\//u, "");
    if (path && (!safePath(path) || !safeReadPath(path))) return;
  }
  return "Avoid rereads. Fetch only missing lines. If sufficient, use one functions.exec if available. Await one native patch (tools.apply_patch). On success run requested checks (tools.exec_command) and wait. Stop on failure.";
}
