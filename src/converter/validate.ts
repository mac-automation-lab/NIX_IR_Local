import { DEFAULT_POLICY, type Backend, type Policy, type TablePolicy } from "../schema/backend.schema.js";
import { irSchema, type IR } from "../schema/ir.schema.js";
import { assertSafe, IRFailure, parseSafe } from "../schema/safety.js";
import { identifier, type UI } from "../schema/ui.schema.js";

export { BE_OPERATIONS, DEFAULT_POLICY, type Backend, type Policy } from "../schema/backend.schema.js";
export type { IR } from "../schema/ir.schema.js";
export { assertSafe, IRFailure } from "../schema/safety.js";
export { UI_COMPONENTS, type UI } from "../schema/ui.schema.js";

// Conditions are structured scalar data, never SQL expressions.
const sqlSyntax = /--|\/\*|\*\/|;\s*\w|\b(?:select\s+\S+\s+from|union\s+(?:all\s+)?select|drop\s+table|insert\s+into|delete\s+from|(?:or|and)\s+['"\w]+\s*=)/i;

function checkConditions(api: Backend, table: TablePolicy, path: string) {
  for (const key of Object.keys(api.ord ?? {})) {
    if (!Object.hasOwn(table.fields, key)) throw new IRFailure("FIELD_FORBIDDEN", "validate", path + ".ord");
  }
  for (const [key, expression] of Object.entries(api.w ?? {})) {
    const fieldPath = path + ".w";
    if (!Object.hasOwn(table.fields, key)) throw new IRFailure("FIELD_FORBIDDEN", "validate", fieldPath);
    const operators = table.operators && Object.hasOwn(table.operators, key) ? table.operators[key] : [];
    const conditions = typeof expression === "object" ? expression : { eq: expression };
    for (const [operator, value] of Object.entries(conditions)) {
      if (operator !== "eq" && !operators.some(op => op === operator)) {
        throw new IRFailure("OPERATOR_FORBIDDEN", "validate", fieldPath);
      }
      if (typeof value !== table.fields[key] || (typeof value === "string" && sqlSyntax.test(value))) {
        throw new IRFailure("INVALID_CONDITION", "validate", fieldPath);
      }
    }
  }
}

function checkApi(api: Backend, policy: Policy, dict: Readonly<Record<string, string>>, path: string) {
  if (api.tbl.startsWith("@")) {
    if (!Object.hasOwn(dict, api.tbl)) throw new IRFailure("UNKNOWN_ALIAS", "validate", path + ".tbl");
    const table = dict[api.tbl];
    assertSafe(table);
    if (!identifier.safeParse(table).success) throw new IRFailure("INVALID_ALIAS", "validate", path + ".tbl");
    api.tbl = table;
  }

  if (!Object.hasOwn(policy.tables, api.tbl)) throw new IRFailure("TABLE_FORBIDDEN", "validate", path + ".tbl");
  const table = policy.tables[api.tbl];
  if (!table.operations.includes(api.op)) throw new IRFailure("OP_FORBIDDEN", "validate", path + ".op");
  if (!api.auth && !table.publicOps?.includes(api.op)) throw new IRFailure("AUTH_REQUIRED", "validate", path + ".auth");
  if (api.call && !policy.actions.includes(api.call)) throw new IRFailure("CALL_FORBIDDEN", "validate", path + ".call");

  if (api.op !== "get" && (api.lim !== undefined || api.off !== undefined || api.ord)) {
    throw new IRFailure("INVALID_QUERY", "validate", path);
  }
  if (api.lim !== undefined && api.lim > policy.maxLimit) throw new IRFailure("LIMIT_OUT_OF_RANGE", "validate", path + ".lim");
  if (api.off !== undefined && api.off > policy.maxOffset) throw new IRFailure("OFFSET_OUT_OF_RANGE", "validate", path + ".off");
  checkConditions(api, table, path);
}

export function indexTargets(doc: IR): Map<string, UI | Backend> {
  const index = new Map<string, UI | Backend>();

  function visit(node: UI | Backend) {
    if (node.id) {
      if (index.has(node.id)) throw new IRFailure("DUPLICATE_ID");
      index.set(node.id, node);
    }
    if ("t" in node) node.c?.forEach(visit);
  }

  if (doc.ui) visit(doc.ui);
  doc.be?.forEach(visit);
  return index;
}

export function validate(
  input: unknown,
  policy: Policy = DEFAULT_POLICY,
  dict: Readonly<Record<string, string>> = {},
): IR {
  const doc = parseSafe(irSchema, input);
  function checkActions(node: UI, path: string) {
    if (node.a && !policy.actions.includes(node.a)) throw new IRFailure("ACTION_FORBIDDEN", "validate", path + ".a");
    node.c?.forEach((child, i) => checkActions(child, path + ".c[" + i + "]"));
  }
  if (doc.ui) checkActions(doc.ui, "ui");
  doc.be?.forEach((api, i) => checkApi(api, policy, dict, "be[" + i + "]"));
  indexTargets(doc);
  return doc;
}
