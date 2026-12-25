import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { v3Enabled, type Binding } from "../auto/bindings.js";
import { IRFailure } from "../schema/safety.js";
import { isSensitive } from "../compress/rules.js";
import { active } from "./project.js";
import { inScope } from "./resultRoute.js";
import { safePath, safeReadPath, trackedDiff, trackedText } from "./focus.js";
import { structure } from "./structure.js";
import { VERSION } from "../version.js";

const id = z.string().max(96).regex(/^[\p{L}_$][\p{L}\p{M}\p{N}_$]*$/u);
const item = z.object({
  path: z.string().max(240).refine(safePath).refine(safeReadPath),
  symbol: id.optional(), start: z.number().int().positive().optional(),
  end: z.number().int().positive().optional(), diff: z.boolean().optional(),
  previous: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
}).strict().refine(q => q.start !== undefined || q.end !== undefined
  ? !!q.start && !!q.end && q.start <= q.end && q.end - q.start < 80 && !q.symbol && !q.diff
  : Number(!!q.symbol) + Number(!!q.diff) === 1);
const spec = z.object({files: z.array(item).min(1).max(6)}).strict();
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function reject(): never { throw new IRFailure("GATHER_UNAVAILABLE", "v3"); }

export async function scopedSource(root: string, cwd: string, owner: Binding, path: string) {
  const dir = dirname(join(cwd, path));
  if (!safeReadPath(path) || !safePath(path) || !await inScope(root, owner, dir)) reject();
  return trackedText(dir, basename(path), owner.directory);
}

// Explicit receipts are provided by the caller, never taken from a project file.
// The receipt describes the input and the rendered view, not test validity.
export async function gather(root: string, cwd: string, value: unknown, session = process.env.CODEX_THREAD_ID) {
  const parsed = spec.safeParse(value), owner = await active(root, cwd);
  if (!parsed.success || !owner || !await v3Enabled(root)) reject();
  const { files } = parsed.data;
  const scope = digest([VERSION, owner.directory, owner.project, cwd, session]);
  const snapshot = async () => {
    const inputs = new Map<string, {source: string; diff?: string}>();
    for (const { path, diff } of files) {
      const input = inputs.get(path) ?? {source: await scopedSource(root, cwd, owner, path)};
      if (diff && input.diff === undefined)
        input.diff = await trackedDiff(dirname(join(cwd, path)), basename(path), owner.directory);
      inputs.set(path, input);
    }
    return inputs;
  };
  const before = await snapshot();
  type View = Omit<z.infer<typeof item>, "previous"> & (
    {unchanged: true; receipt?: never; text?: never} | {unchanged?: never; receipt?: string; text: string}
  );
  const results: View[] = [];
  for (const { previous, ...query } of files) {
    const { path, start, end, symbol, diff } = query;
    const { source, diff: patch } = before.get(path)!;
    let text: string;
    if (diff) text = patch!;
    else if (symbol) {
      const found = await structure(root, digest([owner.directory,owner.project]), path, source, [symbol], true, symbol, true);
      if (!found.text || !found.hits.includes(symbol)) reject();
      text = found.text;
    } else {
      const lines = source.split(/\r?\n/u);
      if (lines.at(-1) === "") lines.pop();
      if (end! > lines.length) reject();
      text = lines.slice(start! - 1, end).join("\n");
    }
    if (isSensitive(text) || Buffer.byteLength(text) > 8192) reject();
    const receipt = digest([scope, query, source, text]).slice(0, 32);
    results.push(session && previous === receipt ? { ...query, unchanged: true } :
      { ...query, ...(session && {receipt}), text });
  }
  if (Buffer.byteLength(JSON.stringify(results)) > 24576 || !isDeepStrictEqual(before, await snapshot()) ||
      !isDeepStrictEqual(owner, await active(root, cwd)) || !await v3Enabled(root)) reject();
  return { untrusted: true, files: results };
}
