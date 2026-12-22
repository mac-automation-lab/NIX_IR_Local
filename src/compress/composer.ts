import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { composerScope, compressionEnabled, lookup } from "../auto/bindings.js";
import { intent } from "../auto/intent.js";
import { memoryKey } from "./general.js";
import { analyzeInline, replaceInline } from "./inline.js";
import { compactKorean } from "./korean.js";
import { counts, observe } from "./memory.js";

export const pass = { kind: "pass", forwarded: false } as const;

// "NIX_IR없이" is a condition in prose. Keep routing every actual command,
// including the no-space prefix forms, outside conversational compression.
const reserved = (s: string) => /^\s*NIX[-_]IR\b(?!없이(?:\s|$))/iu.test(s) || !!intent(s);

async function reduce(root: string, project: string, text: string, preview: boolean) {
  if (!text || text.length > 32768 || reserved(text)) return pass;
  const { base, phrases } = analyzeInline(text);
  const keys = phrases.map(p => createHash("sha256").update(p.source).digest("hex"));
  const seen = !project || !keys.length ? {} : preview
    ? await counts(root, project, keys) : await observe(root, project, keys);
  const learned = phrases.filter((_, i) => seen[keys[i]] >= 3);
  const shorter = replaceInline(base, learned);
  const korean = /[가-힣]/u.test(text);
  if (shorter === text && base === text && !korean) return pass;
  const { countTokens } = await import("../benchmark/tokens.js");
  const candidates = new Map<string, number>([[base, 0]]);
  if (shorter !== base) candidates.set(shorter, learned.length);
  if (korean) {
    for (const [input, n] of [...candidates]) {
      const chat = analyzeInline(input, s => compactKorean(s, countTokens)).base;
      if (!candidates.has(chat)) candidates.set(chat, n);
    }
  }
  if (candidates.size === 1 && candidates.has(text)) return pass;
  const before = countTokens(text);
  let best = { kind: "inline" as const, before, after: before, text, learned: 0 };
  for (const [candidate, n] of candidates) {
    if (!candidate.trim() || candidate === best.text || candidate === text) continue;
    // An ordinary question must never turn into an executable spec command.
    if (reserved(candidate)) continue;
    const after = countTokens(candidate);
    if (after < best.after) best = { ...best, text: candidate, learned: n, after };
  }
  return best.after < before ? best : pass;
}

// Local text transformation only. There is deliberately no send callback.
export async function inline(root: string, cwd: string, text: string, preview = false) {
  if (!await compressionEnabled(root)) return pass;
  const binding = await lookup(root, cwd);
  if (!binding) return pass;
  const result = await reduce(root, memoryKey(binding), text, preview);
  if (!await compressionEnabled(root) || !isDeepStrictEqual(binding, await lookup(root, cwd))) return pass;
  return result;
}

export async function compose(root: string, label: string, text: string, preview = false) {
  const key = await composerScope(root, label);
  if (key === undefined) return pass;
  const result = await reduce(root, key, text, preview);
  return key === await composerScope(root, label) ? result : pass;
}

// A private parent/child pipe keeps tokenizer startup off the Enter key path.
// Neither prompts nor answers go through process arguments, clipboard or logs.
export async function serveComposer(root: string) {
  const { countTokens } = await import("../benchmark/tokens.js");
  countTokens("ready");
  console.log(JSON.stringify({ ready: true }));
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const msg = line.length <= 262144 && JSON.parse(line);
      if (typeof msg?.text === "string" && typeof msg.label === "string" && msg.label.length <= 256) {
        console.log(JSON.stringify(await compose(root, msg.label, msg.text, msg.preview === true)));
        continue;
      }
    } catch { /* No content or diagnostics should escape into other sessions. */ }
    console.log(JSON.stringify(pass));
  }
}
