import { DIR_MAP, KEY_MAP } from "../dictionary/core.dict.js";
import { assertSafe, DEFAULT_POLICY, IRFailure, validate, type IR, type Policy } from "./validate.js";

const uiKeys = new Set(["type", "id", "value", "direction", "children", "label", "placeholder", "action"]);
const apiKeys = new Set(["operation", "id", "table", "where", "order", "limit", "offset", "auth", "call"]);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new IRFailure("INVALID_SPEC", "encode");
  return value as Record<string, unknown>;
}

// Translate structural keys only. Keep field names and literal values opaque.
function translate(input: unknown, allowed: Set<string>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object(input))) {
    if (!allowed.has(key)) throw new IRFailure("INVALID_SPEC", "encode");
    const target = KEY_MAP[key as keyof typeof KEY_MAP];
    if (key === "children") {
      if (!Array.isArray(value)) throw new IRFailure("INVALID_SPEC", "encode");
      result.c = value.map(child => translate(child, uiKeys));
    } else if (key === "direction") {
      if (value !== "row" && value !== "col") throw new IRFailure("INVALID_DIRECTION", "encode");
      result.d = DIR_MAP[value];
    } else {
      result[target] = value;
    }
  }
  return result;
}

export function fromSpec(input: unknown, policy: Policy = DEFAULT_POLICY): IR {
  assertSafe(input);
  const spec = object(input);
  const raw: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === "ui") raw.ui = translate(value, uiKeys);
    else if (key === "be" && Array.isArray(value)) raw.be = value.map(api => translate(api, apiKeys));
    else throw new IRFailure("INVALID_SPEC", "encode");
  }
  return validate(raw, policy);
}

export function toWire(input: unknown, policy: Policy = DEFAULT_POLICY) {
  const { ui, be } = validate(input, policy);
  // Zod establishes schema order. Preserve precedence in multi-column order clauses.
  const operations = be?.map(({ auth, ...api }) => {
    const where = api.w;
    if (where) {
      api.w = Object.fromEntries(Object.keys(where).sort().map(key => {
        const value = where[key];
        if (typeof value !== "object") return [key, value];
        return [key, Object.fromEntries(Object.keys(value).sort().map(op => [op, value[op as keyof typeof value]]))];
      }));
    }
    return auth ? api : { ...api, auth };
  });
  return { ...(ui && { ui }), ...(operations && { be: operations }) };
}

export function encode(input: unknown, policy: Policy = DEFAULT_POLICY) {
  return toWire(fromSpec(input, policy), policy);
}
