import { patchSchema } from "../schema/patch.schema.js";
import { parseSafe } from "../schema/safety.js";
import { DEFAULT_POLICY, indexTargets, IRFailure, validate, type IR, type Policy } from "./validate.js";

export type Scope = Record<string, string[]>;
export type { Patch } from "../schema/patch.schema.js";

export function applyPatch(
  doc: IR,
  rev: number,
  patch: unknown,
  scope: Scope,
  policy: Policy = DEFAULT_POLICY,
): IR {
  const proposal = parseSafe(patchSchema, patch, "patch");
  if (proposal.rev !== rev) throw new IRFailure("REV_CONFLICT", "patch", "rev");

  // Work only on the independently parsed copy, including nested conditions.
  const copy = validate(doc, policy);
  const targets = indexTargets(copy);
  const changed = new Set<string>();
  for (const { target, set } of proposal.changes) {
    const node = targets.get(target);
    if (!node) throw new IRFailure("UNKNOWN_TARGET", "patch");
    if (changed.has(target)) throw new IRFailure("DUPLICATE_TARGET", "patch");
    changed.add(target);
    if ("op" in node && node.op !== "get") throw new IRFailure("READ_ONLY_TARGET", "patch");

    const fields = Object.hasOwn(scope, target) ? scope[target] : [];
    if (Object.keys(set).some(key => !fields.includes(key))) throw new IRFailure("OUT_OF_SCOPE", "patch");
    Object.assign(node, set);
  }

  return validate(copy, policy);
}
