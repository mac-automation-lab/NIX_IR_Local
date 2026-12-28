import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { delegation, delegationDigest, implicitParents, type Binding } from "../auto/bindings.js";
import { safeReadOperand } from "./focus.js";
import { delegatedRequest } from "./usage.js";
import { canFold } from "./logs.js";
import { recoveryRequest } from "./resume.js";
import { active, Project, turnKey } from "./project.js";

// A parent never gains a new permit. Look up the exact session/turn receipt,
// including denials, and never fall through a more specific receipt.
export async function resultOwner(root: string, cwd: string, local: Binding, key: string) {
  const submittedHere = async (binding: Binding) =>
    (await new Project(root, binding).evidence(key)).state === "observed";
  if (!local.automatic || await submittedHere(local)) return local;
  for await (const path of implicitParents(root, cwd)) {
    if (!safeReadOperand(relative(path, cwd))) break;
    const candidate = await active(root, path);
    if (!candidate) break;
    if (candidate.directory === path && await submittedHere(candidate)) return candidate;
  }
}

// Recheck effective exclusions for every operand, including directories
// themselves. Do not treat a sibling, symlink or independent checkout as
// part of a submitted workspace merely because its name shares a prefix.
export async function inScope(root: string, owner: Binding, directory: string) {
  if (directory !== owner.directory && !directory.startsWith(owner.directory + "/")) return false;
  if (await realpath(directory) !== directory) return false;
  const local = await active(root, directory, owner.directory);
  if (!local) return false;
  if (isDeepStrictEqual(owner, local)) return true;
  if (!local.automatic || !safeReadOperand(relative(owner.directory, directory))) return false;
  for await (const parent of implicitParents(root, directory)) {
    if (parent === owner.directory) return isDeepStrictEqual(owner, await active(root, parent));
  }
  return false;
}

export function resultScope(root: string, owner: Binding, cwd: string) {
  const operands = new Map<string, boolean>();
  const accepts = async (path: string, file = false) => {
    try {
      const target = join(cwd, path);
      const info = await lstat(target);
      if (!info.isFile() && (file || !info.isDirectory())) return false;
      const directory = info.isDirectory() ? target : dirname(target);
      if (!await inScope(root, owner, directory)) return false;
      operands.set(path, file);
      return true;
    } catch { return false; }
  };
  // Paired releases compare already-emitted output from two independent
  // checkouts. Check each directory's own exclusion; do not grant read
  // access, a binding, or a context cache entry in the other project.
  const releaseRoots = new Set<string>();
  const releaseAccepts = async (path: string) => {
    try {
      if (!/^(?:\.|(?:\.\.\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*)$/u.test(path)) return false;
      const dir = join(cwd, path);
      if (await realpath(dir)!==dir || !await active(root,dir)) return false;
      releaseRoots.add(path);
      return true;
    } catch { return false; }
  };
  const valid = async () => {
    for (const dir of releaseRoots) if (!await releaseAccepts(dir)) return false;
    if (!await inScope(root, owner, cwd)) return false;
    for (const [path, file] of operands) if (!await accepts(path, file)) return false;
    return true;
  };
  return { accepts, releaseAccepts, valid };
}

// The normal path requires a direct receipt. Recovery needs a validated
// host task, or an explicitly paired delegation. A warning is never proof.
// No new model request, working-set prefetch, memo or file action occurs.
export async function resultAccess(root: string, cwd: string, local: Binding, key: string,
  session: string, turn: string) {
  const direct = await resultOwner(root, cwd, local, key);
  const prior = direct && await new Project(root, direct).evidence(key);
  if (direct && prior?.state === "observed" && !prior.delegatedAt && !prior.resumedAt && !prior.recoveredAt)
    return { binding: direct, valid: async () => true };
  const proof = await recoveryRequest(session, turn);
  if (proof && !("previous" in proof)) {
    if (prior?.state === "observed" && !prior.recoveredAt) return;
    const binding = await active(root, proof.cwd);
    if (!binding || (direct && !isDeepStrictEqual(direct,binding)) ||
        !await inScope(root,binding,proof.cwd) || !await inScope(root,binding,cwd)) return;
    const project = new Project(root,binding);
    if (prior?.state !== "observed") await project.recover(key, proof.started, proof.verify);
    const receipt = await project.evidence(key);
    if (receipt.state !== "observed" || !receipt.recoveredAt || !receipt.eligible) return;
    return { binding, valid: async () => isDeepStrictEqual(binding, await active(root,proof.cwd)) &&
      isDeepStrictEqual(proof, await recoveryRequest(session,turn)) };
  }
  if (prior?.state === "observed" && prior.recoveredAt) return;
  if (proof) {
    const previous = turnKey({session_id:session, turn_id:proof.previous});
    const binding = await active(root, proof.cwd);
    if (!previous || !binding || !await inScope(root,binding,proof.cwd) ||
        (direct && !isDeepStrictEqual(direct,binding)) || !await inScope(root,binding,cwd)) return;
    const project = new Project(root, binding);
    // Parallel tool callbacks may race to recover the same key.
    if (prior?.state === "observed" && prior.resumedAt) {
      if (!prior.eligible) return;
    } else if (!await project.resume(previous, key, proof)) {
      const other = await project.evidence(key);
      if (other.state !== "observed" || !other.resumedAt || !other.eligible) return;
    }
    return { binding, valid: async () => isDeepStrictEqual(binding, await active(root,proof.cwd)) };
  }
  if (prior?.state === "observed" && prior.resumedAt) return;
  const pair = await delegation(root, session);
  if (!pair) return;
  const request = await delegatedRequest(session, turn);
  if (!request || !canFold(request.prompt) || request.prompt.trimStart().startsWith("<")) return;
  const binding = await active(root, request.cwd);
  if (!binding || binding.directory !== request.cwd || (direct && !isDeepStrictEqual(direct, binding)) ||
      pair !== delegationDigest(binding, session, request.source) || !await inScope(root, binding, cwd)) return;
  const valid = async () => await delegation(root, session) === pair;
  if (!await valid()) return;
  if (prior?.state !== "observed") {
    const verify = /^\[NIX-IR verify\](?=\s|$)/u.test(request.prompt);
    await new Project(root, binding).permit(key, true, "raw_requested", session, true, verify);
  }
  return { binding, valid };
}
