import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compressionEnabled, lookup, type Binding } from "../auto/bindings.js";
import { answerStandalone, type TextReply } from "../host/codex.js";
import { counts, observe } from "./memory.js";
import { analyze, replaceLearned } from "./rules.js";
import { standalone } from "./standalone.js";

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Two folders can share a UI specification while retaining separate language habits.
export const memoryKey = (binding: Binding) => digest(binding.directory);

interface Options {
  preview?: boolean;
  eventId?: string;
}

export interface Prepared {
  kind: "chat" | "code";
  text: string;
  before: number;
  after: number;
  learned: number;
}

/** Only a supported standalone request can reach the phrase store. */
export async function prepare(root: string, cwd: string, text: string, options: Options = {}): Promise<Prepared | undefined> {
  if (!text || text.length > 32768 || !await compressionEnabled(root)) return;
  const binding = await lookup(root, cwd);
  if (!binding) return;
  const kind = standalone(text);
  if (!kind) return;
  const { base, phrases } = analyze(text);
  const keys = phrases.map(p => digest(p.source));
  const project = memoryKey(binding);
  const seen = options.preview ? await counts(root, project, keys) : await observe(root, project, keys, options.eventId);
  const promoted = phrases.filter((_, i) => seen[keys[i]] >= 3);
  const compact = replaceLearned(base, promoted);
  if (!options.preview && compact === text && base === text) return;
  // Loading the tokenizer is relatively expensive. Skip it on ordinary pass-through.
  const { countTokens } = await import("../benchmark/tokens.js");
  const before = countTokens(text);
  let best: Prepared = { kind, text, before, after: before, learned: 0 };
  for (const [candidate, learned] of [[base, 0], [compact, promoted.length]] as const) {
    if (!candidate.trim() || candidate === text || candidate === best.text) continue;
    const after = countTokens(candidate);
    if (after < best.after) best = { kind, text: candidate, before, after, learned };
  }
  if (!options.preview && best.after >= before) return;
  if (!await compressionEnabled(root) || !isDeepStrictEqual(binding, await lookup(root, cwd))) return;
  return best;
}

export type GeneralResult = Omit<Prepared, "text"> & TextReply;
export async function runGeneral(
  root: string, cwd: string, text: string, eventId?: string,
  send: (compressed: string) => TextReply | Promise<TextReply> = answerStandalone,
): Promise<GeneralResult | undefined> {
  if (process.env.NIX_IR_CHILD === "1" || process.env.NIX_IR_LOCAL_ONLY === "1") return;
  // Before any dispatch a broken optional dictionary should leave normal Codex usable.
  const plan = await prepare(root, cwd, text, { eventId }).catch(() => undefined);
  if (!plan) return;
  const { text: prompt, ...metrics } = plan;
  // From here on, propagate failures. The hook must stop the original turn
  // even on failure so that a timeout never triggers a second model request.
  const reply = await send(prompt);
  return { ...metrics, answer: reply.answer, usage: reply.usage };
}

export function permitsGeneral(event: Record<string, unknown>) {
  if (event.permission_mode === "plan" || event.agent_id || event.agent_type) return false;
  // Host versions differ in whether they expose attachments to command hooks.
  return !Object.entries(event).some(([key, value]) =>
    /image|attachment|(?:^|_)files?(?:_|$)|selection|mention|context|input_items/iu.test(key)
      && (Array.isArray(value) ? value.length > 0 : Boolean(value)));
}
