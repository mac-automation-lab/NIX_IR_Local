import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { implicitParents, type Binding } from "../auto/bindings.js";
import { safeReadOperand } from "./focus.js";
import { active, Project } from "./project.js";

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
  const valid = async () => {
    if (!await inScope(root, owner, cwd)) return false;
    for (const [path, file] of operands) if (!await accepts(path, file)) return false;
    return true;
  };
  return { accepts, valid };
}
