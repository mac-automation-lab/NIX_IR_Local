import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { locationPaths, saveLocationPaths, v3Enabled, type Binding } from "../auto/bindings.js";
import { isSensitive } from "../compress/rules.js";
import { IRFailure } from "../schema/safety.js";
import { safeReadPath, sameCheckout } from "./focus.js";
import { scopedSource } from "./gather.js";
import { active } from "./project.js";

const paths = z.array(z.string().max(160).regex(/\.[cm]?[jt]sx?$/u).refine(safeReadPath))
  .max(4).refine(p => new Set(p).size === p.length);
const config = z.object({paths}).strict();
function reject(): never { throw new IRFailure("LOCATIONS_UNAVAILABLE", "v3"); }

async function scan(root: string, cwd: string, binding: Binding, files: string[]) {
  let bytes = 0;
  const sources = [];
  for (const path of files) {
    if (!await sameCheckout(cwd, dirname(join(cwd,path)))) reject();
    const source = await scopedSource(root, cwd, binding, path);
    if ((bytes += Buffer.byteLength(source)) > 256 * 1024) reject();
    sources.push(source);
  }
  return sources;
}

// Explicit user configuration. Never infer an allowlist from the checkout.
export async function configureLocations(root: string, cwd: string, input: unknown) {
  const owner = await active(root,cwd), parsed = config.safeParse(input);
  if (!owner || !parsed.success) reject();
  const files = parsed.data.paths;
  if (files.length) {
    if (!await v3Enabled(root)) reject();
    await scan(root,cwd,owner,files);
    if (!isDeepStrictEqual(owner,await active(root,cwd))) reject();
  }
  await saveLocationPaths(root,owner,cwd,files);
  return {registered:files.length};
}

// Pathless requests only get a location, never the body, an exported
// constant, or an inferred instruction. Ambiguous/malformed projects pass.
export async function locate(root: string, cwd: string, owner: Binding, symbol: string) {
  if (isSensitive(symbol) || !/^[A-Za-z_$][\w$]{1,95}$/u.test(symbol)) return;
  const files = paths.parse(await locationPaths(root,owner,cwd));
  if (!files.length) return;
  const sources = await scan(root,cwd,owner,files);
  const { default: ts } = await import("typescript");
  let result;
  for (const [i,path] of files.entries()) {
    const ast = ts.createSourceFile(path,sources[i],ts.ScriptTarget.Latest,true);
    if ((ast as typeof ast & {parseDiagnostics?: unknown[]}).parseDiagnostics?.length !== 0) return;
    for (const statement of ast.statements) {
      const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations :
        ts.isFunctionDeclaration(statement) ? [statement] : [];
      for (const decl of declarations) {
        if (decl.name?.getText(ast) !== symbol) continue;
        if (result || !(ts.isFunctionDeclaration(decl) ? decl.body :
            decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)))) return;
        result = { path, line:ast.getLineAndCharacterOfPosition(decl.getStart(ast)).line+1 };
      }
    }
  }
  if (!result || !isDeepStrictEqual(sources,await scan(root,cwd,owner,files)) ||
      !isDeepStrictEqual(files,await locationPaths(root,owner,cwd)) ||
      !isDeepStrictEqual(owner,await active(root,cwd)) || !await v3Enabled(root)) return;
  return result;
}
