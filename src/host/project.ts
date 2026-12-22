import { decode, summarize, type StandardSpec } from "../converter/decode.js";
import { fromSpec, toWire } from "../converter/encode.js";
import { applyPatch, type Scope } from "../converter/patch.js";
import { route } from "../converter/route.js";
import type { Patch } from "../schema/patch.schema.js";
import { assertSafe, DEFAULT_POLICY, indexTargets, IRFailure, validate, type IR, type Policy, type UI } from "../converter/validate.js";

interface Proposal {
  id: string;
  scope: Scope;
  dict: Record<string, string>;
}
export interface Project {
  rev: number;
  spec?: StandardSpec;
  pending?: Proposal;
}

export interface ModelInput {
  request: string;
  rev: number;
  format: string;
  scope?: Scope;
  context?: object[];
  policy?: object;
  dict?: Record<string, string>;
}

export type Optimize = (input: ModelInput, id: string) => Promise<ModelInput>;

export function modelInput(request: string, rev: number, doc: IR | undefined, scope: Scope, policy: Policy): ModelInput {
  if (!doc) {
    return {
      request, rev,
      format: 'Return only {"ui":node,"be":[api]}. Omit unused sections. UI t:box(d:r|c,c:children),txt(v),inp(p),btn(l,a),lst(c:[]),chk(l,v:boolean,a). Every api requires op and tbl, including handlers. Examples: {"op":"get","tbl":"TABLE","w":{"FIELD":false},"ord":{"DATE":"desc"},"lim":10}, {"op":"add","tbl":"TABLE","call":"HANDLER"}. Use policy names, positive limits, unique id per editable node. Use registered a/call. Omit auth=true, first-page off and all templates.',
      policy,
    };
  }
  const index = indexTargets(validate(doc, policy));
  const context = Object.keys(scope).map(target => {
    const node = index.get(target);
    if (!node) throw new IRFailure("UNKNOWN_TARGET", "prepare");
    if ("op" in node) {
      const { auth, ...api } = node;
      return auth ? api : node;
    }
    const { c, ...ui } = node;
    return ui;
  });
  const limits: Record<string, unknown> = {};
  for (const [id, fields] of Object.entries(scope)) {
    if (fields.includes("lim")) limits.maxLimit = policy.maxLimit;
    if (fields.includes("off")) limits.maxOffset = policy.maxOffset;
    const node = index.get(id);
    if (node && "op" in node && (fields.includes("w") || fields.includes("ord"))) {
      limits[id] = policy.tables[node.tbl];
    }
  }
  return {
    request, rev, scope, context,
    ...(Object.keys(limits).length && { policy: limits }),
    format: 'Return {"rev":number,"changes":[{"target":id,"set":{field:value}}]} within scope.' +
      (context.length > 1 ? " Include every target exactly once." : ""),
  };
}

// Assign deterministic IDs once when importing an older, partially identified document.
function identify(doc: IR) {
  const ids = new Set(indexTargets(doc).keys());
  let next = 1;
  function visit(node: UI | { id?: string; op: string }) {
    if (!node.id) {
      while (ids.has("node" + next)) next++;
      node.id = "node" + next++;
      ids.add(node.id);
    }
    if ("t" in node) node.c?.forEach(visit);
  }
  if (doc.ui) visit(doc.ui);
  doc.be?.forEach(visit);
}

export type Command =
  | { mode: "read"; format: "ir" | "spec" | "summary" }
  | { mode: "create"; input: unknown; format: "ir" | "spec" }
  | { mode: "request"; text: string; rev: number }
  | { mode: "apply"; proposal: string; input: unknown; rev: number };

export async function transition(
  state: Project, command: Command, policy: Policy = DEFAULT_POLICY, optimize?: Optimize,
): Promise<{ result: object; next?: Project }> {
  assertSafe(command);
  const doc = state.spec ? fromSpec(state.spec, policy) : undefined;
  const rev = state.rev;

  function save(updated: IR, changes?: unknown) {
    identify(updated);
    const next = { rev: rev + 1, spec: decode(updated, policy) };
    const result = changes ? { rev: next.rev, changes } : { rev: next.rev, ir: toWire(updated, policy) };
    return { result, next };
  }

  if (command.mode === "read") {
    if (!doc) throw new IRFailure("NOT_FOUND", "read");
    if (command.format === "summary") return { result: { rev, summary: summarize(doc, policy) } };
    if (command.format === "spec") return { result: { rev, spec: state.spec } };
    return { result: { rev, ir: toWire(doc, policy) } };
  }
  if (command.mode === "create") {
    if (doc) throw new IRFailure("ALREADY_EXISTS", "create");
    return save(command.format === "spec" ? fromSpec(command.input, policy) : validate(command.input, policy));
  }
  if (command.rev !== rev) throw new IRFailure("REV_CONFLICT", "save", "rev");

  if (command.mode === "apply") {
    const pending = state.pending;
    if (!pending || command.proposal !== pending.id) throw new IRFailure("PROPOSAL_EXPIRED", "apply");
    if (!doc) return save(validate(command.input, policy, pending.dict));
    const updated = applyPatch(doc, rev, command.input, pending.scope, policy);
    const { changes } = command.input as Patch;
    // The patch validator already rejects duplicate or out-of-scope targets.
    if (changes.length !== Object.keys(pending.scope).length) {
      throw new IRFailure("INCOMPLETE_PATCH", "apply", "changes");
    }
    return save(updated, changes);
  }

  const decision = route(command.text, doc, policy);
  if (decision.kind === "ask") return { result: { rev, ...decision } };
  if (decision.kind === "local") {
    if (!doc) throw new IRFailure("NOT_FOUND", "route");
    const scope = Object.fromEntries(decision.changes.map(change => [change.target, Object.keys(change.set)]));
    const patch = { rev, changes: decision.changes };
    return save(applyPatch(doc, rev, patch, scope, policy), patch.changes);
  }
  const id = crypto.randomUUID();
  const raw = modelInput(command.text, rev, doc, decision.scope, policy);
  const input = optimize ? await optimize(raw, id) : raw;
  assertSafe(input);
  const pending = { id, scope: decision.scope, dict: input.dict ?? {} };
  return {
    next: { ...state, pending },
    result: { kind: "model", proposal: id, input },
  };
}
