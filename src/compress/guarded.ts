import { createHash } from "node:crypto";
import { composerScope } from "../auto/bindings.js";
import { intent } from "../auto/intent.js";
import { countTokens } from "../benchmark/tokens.js";
import { compose, pass } from "./composer.js";
import { dictionaryCandidates } from "./dictionary.js";
import { immutableCheck, maskProtected } from "./protected.js";

const reserved = (text: string) => /^\s*NIX[-_]IR\b(?!없이(?:\s|$))/iu.test(text) || !!intent(text);

// This is a private pipe integrity check, never a receipt, log or stored digest.
// Bind the independently validated candidate to this exact AX draft.
function stamp(original: string, replacement: string) {
  return createHash("sha256").update(original).update("\0").update(replacement).digest("hex");
}

export function checkedReplacement(original: string, candidate: string) {
  if (!candidate.trim() || candidate === original || candidate.length > 32768 ||
      reserved(candidate) || !immutableCheck(original, candidate)) return pass;
  // Tokenizing placeholders would measure a message the user never submits.
  const before = countTokens(original);
  const after = countTokens(candidate);
  if (after <= 0 || after >= before) return pass;
  return { kind: "inline" as const, text: candidate, before, after, verified: stamp(original, candidate) };
}

// The menu bundles this entry separately from the stable, trusted Codex hooks.
// Even on plain prose, re-lex the final candidate (it may introduce a token).
export async function guardedCompose(root: string, label: string, text: string, preview = false) {
  if (!text || text.length > 32768 || reserved(text) ||
      /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\u200b\u2028-\u202e\u2066-\u2069\ufffc]|\r(?!\n)/u.test(text)) return pass;
  const lock = maskProtected(text);
  if (!lock) return pass;
  // Only prose and opaque IDs reach rewriting and phrase learning. Never split
  // into stand-alone partial requests or apply a style mapping to a raw token.
  const project = await composerScope(root, label);
  if (project === undefined) return pass;
  const result = await compose(root, label, lock.masked, preview);
  const options = await dictionaryCandidates(root, project, lock.masked, preview,
    result.kind === "inline" ? result.text : undefined);
  // Score the familiar and first-use forms against the existing compressor,
  // with the actual values restored. Keep the old answer on ties.
  if (result.kind === "inline") options.unshift(result.text);
  let best: ReturnType<typeof checkedReplacement> = pass;
  for (const option of new Set(options)) {
    const candidate = lock.restore(option);
    if (candidate === undefined) continue;
    const checked = checkedReplacement(text, candidate);
    if (checked.kind === "inline" && (best.kind === "pass" || checked.after < best.after)) best = checked;
  }
  return best.kind === "inline" && project === await composerScope(root, label) ? best : pass;
}
