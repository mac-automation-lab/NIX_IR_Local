import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { z } from "zod";
import { v3Enabled } from "../auto/bindings.js";
import { assertSafe, IRFailure } from "../schema/safety.js";
import { active } from "./project.js";
import { inScope } from "./resultRoute.js";
import { safeReadPath } from "./focus.js";
import { handoff, reviewSpec } from "./handoff.js";
import { gather } from "./gather.js";
import { checkSchema, runChecks } from "./runChecks.js";

// A single foreground call. No queue, stored commands, automatic project
// scripts or transferred permissions. Read selectors are validated by gather.
const work = z.object({
  read: z.array(z.unknown()).min(1).max(6),
  verify: checkSchema,
  review: reviewSpec.optional(),
  returnSource: z.enum(["always", "failure"]).default("always"),
}).strict();

function unavailable(): never { throw new IRFailure("WORK_UNAVAILABLE", "v3"); }

export async function checkScope(root: string, cwd: string, files: unknown) {
  const binding = await active(root, cwd);
  if (!binding || !await v3Enabled(root)) unavailable();
  if (Array.isArray(files)) {
    if (files.length > 16) unavailable();
    for (const path of files) {
      if (typeof path !== "string" || !safeReadPath(path) ||
          !await inScope(root, binding, dirname(join(cwd, path)))) unavailable();
    }
  }
  return binding;
}

export async function localWork(root: string, cwd: string, value: unknown) {
  assertSafe(value);
  const parsed = work.safeParse(value);
  if (!parsed.success) unavailable();
  const { read, verify, returnSource } = parsed.data;
  const owner = await checkScope(root, cwd, verify.files);
  // Fail the entire request before launching scripts if any read is invalid.
  const view = () => gather(root, cwd, { files: read });
  const before = await view();
  // A small optional brief for an independent review. Neither the source nor
  // project output enters this message. The host decides whether to delegate.
  const brief = parsed.data.review && handoff({ ...parsed.data.review, files: before.files.map(f => f.path) });
  if (!isDeepStrictEqual(owner, await checkScope(root, cwd, verify.files))) unavailable();
  const report = await runChecks(cwd, verify);
  // No assertion about a mixed snapshot, even after a zero exit.
  if ("error" in report) return { ok: false, error: report.error,
    attempted: report.results.map(row => row.id) };
  try {
    if (!isDeepStrictEqual(owner, await checkScope(root, cwd, verify.files)) ||
        !isDeepStrictEqual(before, await view())) unavailable();
  } catch {
    return { ok: false, error: "view_changed", attempted: report.results.map(row => row.id) };
  }
  // Never replay successful stdout or suppress warnings, failing checks or
  // omitted failure details. On request, skip source entirely after success.
  const results = report.results.map(row => row.ok && !row.stderrBytes
    ? { id: row.id, ok: true, ...(row.passed !== undefined && { files: row.files, passed: row.passed }) }
    : row);
  const hide = report.ok && returnSource === "failure";
  return { ok: report.ok, untrusted: true, inputs: report.inputs, results,
    ...(report.ok && brief && { review: brief }),
    ...(hide ? { sourceOmitted: true } : { files: before.files }) };
}
