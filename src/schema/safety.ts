import type { z } from "zod";

export class IRFailure extends Error {
  constructor(
    readonly code: string,
    readonly stage = "validate",
    readonly path = "",
  ) {
    super(code);
  }

  toJSON() {
    return { code: this.code, stage: this.stage, path: this.path };
  }
}

const sensitiveKey = /^(?:password|passwd|비밀번호|api[-_ ]?key|secret|(?:access[-_ ]?|refresh[-_ ]?)?token|authorization)$/i;
const sensitiveValues = [
  /[\w.%+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,}/i,
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{6,}/i,
  /\b(?:bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i,
  /(?:password|passwd|비밀번호|비밀키|api[-_ ]?key|secret(?:[-_ ]?key)?|token|토큰)["']?\s*(?:[:=]\s*|is\s+|[은는]\s+)\S/i,
  /\b(?:\+?82[- ]?10|01[016789])[- ]?\d{3,4}[- ]?\d{4}\b/,
  /\b\d{6}-[1-4]\d{6}\b/,
  /-----BEGIN (?:\w+ )?PRIVATE KEY-----/,
];

// Run before Zod or dictionary collection, even for malformed objects and prose.
export function assertSafe(input: unknown): void {
  let nodes = 0;
  let characters = 0;

  function checkText(value: string) {
    characters += value.length;
    if (characters > 262144) throw new IRFailure("INPUT_LIMIT");
    if (sensitiveValues.some(pattern => pattern.test(value))) throw new IRFailure("SENSITIVE_INPUT");
  }

  function visit(value: unknown, depth: number): void {
    if (++nodes > 10000 || depth > 32) throw new IRFailure("INPUT_LIMIT");
    if (typeof value === "string") return checkText(value);
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
    if (typeof value !== "object") throw new IRFailure("INVALID_JSON");

    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array && value.length > 10000) throw new IRFailure("INPUT_LIMIT");
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      throw new IRFailure("INVALID_JSON");
    }
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) throw new IRFailure("INVALID_JSON");
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) {
        throw new IRFailure("UNSAFE_KEY");
      }
      if (array && !/^(0|[1-9]\d*)$/.test(key)) throw new IRFailure("INVALID_JSON");
      checkText(key);
      if (sensitiveKey.test(key)) throw new IRFailure("SENSITIVE_INPUT");
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !("value" in property)) throw new IRFailure("INVALID_JSON");
      visit(property.value, depth + 1);
    }
  }

  visit(input, 0);
}

// Zod paths can contain user-supplied record keys. Expose only schema keys.
const safeKeys = new Set([
  "ui", "be", "id", "t", "c", "d", "p", "a", "v", "l", "op", "tbl", "w", "ord",
  "lim", "off", "auth", "call", "rev", "changes", "target", "set",
]);

export function parseSafe<T>(schema: z.ZodType<T>, input: unknown, stage = "validate"): T {
  assertSafe(input);
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  let path = "";
  for (const key of issue.path) {
    if (typeof key === "number") path += "[" + key + "]";
    else if (typeof key === "string" && safeKeys.has(key)) path += (path ? "." : "") + key;
    else break;
  }
  const code = stage === "patch" ? "INVALID_PATCH" : "INVALID_IR";
  throw new IRFailure(path.endsWith(".lim") ? "LIMIT_OUT_OF_RANGE" : code, stage, path);
}
