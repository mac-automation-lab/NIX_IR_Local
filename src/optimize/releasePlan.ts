import { z } from "zod";
import { IRFailure } from "../schema/safety.js";

// This is a scheduling aid, never a shell runner or a permission check.
// A host can run a stage in one round-trip with stop-on-error semantics.
// Never cache a successful check across a source change.
const groups = [
  ["inventory", "compare", "policy", "inspect"],
  ["stage", "audit", "staged", "checks"],
  ["commit", "publish"],
] as const;
const tasks = groups.flat();
const receipt = z.object({
  step: z.enum(tasks), ok: z.boolean(), tree: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
}).strict();
const input = z.object({
  completed: z.array(receipt).max(tasks.length), reviewed: z.boolean().default(false),
}).strict();

export function releasePlan(value: unknown) {
  const data = input.safeParse(value);
  if (!data.success) throw new IRFailure("INVALID_RELEASE_PLAN","v3");
  const {completed,reviewed} = data.data;
  if (completed.some(({step},i)=>step!==tasks[i])) throw new IRFailure("INVALID_RELEASE_ORDER","v3");
  const failed = completed.find(r=>!r.ok);
  if (failed) return { stop: failed.step, next: [] };
  if (completed.some(r=>r.tree!==completed[0].tree)) return { stop:"source_changed",next:[] };
  const cursor=completed.length;
  if (cursor>=tasks.length-groups[2].length && !reviewed) return { stop:"review_required",next:[] };
  if (cursor===tasks.length) return { next:[], done:true };
  const group=groups.find(g=>g.some(step=>step===tasks[cursor]))!;
  return { next:group.filter(step=>tasks.indexOf(step)>=cursor), stopOnFailure:true,
    ...(group===groups[0]?{}:{requiresAuthorization:true}) };
}

// UserPromptSubmit only supplies the plan. The original thread remains in
// control, including the decision to stop, inspect more, or ask for approval.
export const releaseHint = 'Batch inventory+compare, checks, then authorized publish. Keep parent and verify refs. ' +
  'If delegating independent review use fork_turns="none" with scope and full patch. ' +
  'Reuse only unchanged evidence. Wait for completion. For trusted projects, node ~/plugins/nix-ir-local/auto.cjs ' +
  'accepts checks (stdin {"checks":["diff","types","test"]}), gather, release-diff (Git --full-index --no-renames) or release-tests (Vitest). Inspect failures.';
