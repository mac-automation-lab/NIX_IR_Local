import { lstat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import type { Binding } from "../auto/bindings.js";
import { safeReadPath, sameCheckout } from "./focus.js";
import { inScope } from "./resultRoute.js";

// Only direct, literal relative module names. Do not enumerate a workspace,
// consult tsconfig/package metadata, or guess between multiple candidates.
export async function directTarget(root: string, cwd: string, binding: Binding, owner: string, specifier: string) {
  if (specifier.length > 210 || !/^(?:\.\/|(?:\.\.\/){1,4})[\p{L}\p{M}\p{N}_./-]+$/u.test(specifier)) return;
  const tail = specifier.replace(/^(?:\.\.?\/)+/u, "");
  if (tail.split("/").some(part => !part || part.startsWith("."))) return;
  const origin = dirname(join(cwd, owner));
  const path = relative(cwd, resolve(origin, specifier));
  const ext = extname(path);
  const alternatives: Record<string, string[]> = {
    "": [".ts", ".tsx", ".js", ".jsx"],
    ".js": [".js", ".ts", ".tsx"], ".jsx": [".jsx", ".tsx"],
    ".mjs": [".mjs", ".mts"], ".cjs": [".cjs", ".cts"],
  };
  const endings = alternatives[ext] ?? (/^\.[cm]?tsx?$/u.test(ext) ? [ext] : []);
  const paths = endings.map(e => path.slice(0, path.length - ext.length) + e);
  if (!paths.length || !paths.every(safeReadPath)) return;
  const dir = dirname(join(cwd, path));
  if (!await inScope(root, binding, dir) || !await sameCheckout(origin, dir)) return;
  let found: string | undefined;
  for (const candidate of paths) {
    const st = await lstat(join(cwd, candidate)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!st) continue;
    if (found || !st.isFile() || st.nlink !== 1 || candidate === owner) return;
    found = candidate;
  }
  return found;
}
