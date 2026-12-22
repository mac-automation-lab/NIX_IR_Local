import { isDeepStrictEqual } from "node:util";
import { assertSafe, DEFAULT_POLICY, IRFailure } from "../converter/validate.js";
import { requestPatch, type Reply, type Usage } from "../host/codex.js";
import { transition, type ModelInput } from "../host/project.js";
import { createTextStore } from "../host/textStore.js";
import { enable, lookup, registerRoot } from "./bindings.js";
import { cleanText, intent } from "./intent.js";
import { setup } from "./setup.js";

export interface AutoResult {
  project: string;
  kind: "local" | "ask" | "summary" | "model";
  result: object;
  usage?: Usage;
}

function creationInput(input: ModelInput): ModelInput {
  // The model can otherwise confuse a UI action with an API's name.
  return {
    ...input,
    format: 'Return {"ui":node,"be":[api]} with only requested sections. ' +
      'API keys only: id (API name), op, tbl, w, ord, lim, off, auth, call. ' +
      'Every API needs id, op and tbl. Example {"id":"listItems","op":"get","tbl":"TABLE","lim":5}. ' +
      'Use registered tables, actions and fields. Omit auth=true, unused keys and defaults. ' +
      'UI nodes need unique id and t. Other keys per t: box(d:r|c,c:children),txt(v),inp(p),btn(l,a),lst(c:[]),chk(l,v:boolean,a). ' +
      'Only UI actions use a. A backend handler uses call. Never emit templates.',
  };
}

// Keep the target's current editable fields, not its unrelated values or handlers.
export function projectFields(input: ModelInput): ModelInput {
  if (!input.scope || !input.context?.length) throw new IRFailure("EMPTY_SCOPE", "auto");
  const context = input.context.map(node => {
    const { id } = node as { id: string };
    const fields = input.scope![id];
    if (!fields?.length) throw new IRFailure("UNKNOWN_TARGET", "auto");
    const selected = Object.fromEntries(Object.entries(node).filter(([key]) =>
      key === "id" || key === "t" || key === "op" || fields.includes(key)));
    // The only automatic filter intent is completion status. Keep other
    // criteria (e.g. id, title) local even when they belong to the same API.
    if (selected.w) selected.w = Object.hasOwn(selected.w, "done") ? { done: selected.w.done } : {};
    return selected;
  });
  // Spell out the nesting of compound fields (e.g. set.w.done). A field name
  // must never replace the target id in a patch.
  let format = input.format;
  const [[target, fields]] = Object.entries(input.scope);
  if (context.length === 1 && fields.length === 1) {
    const field = fields[0];
    const value = field === "w" ? "a filter object with scalar equality values"
      : field === "ord" ? "a sort object" : "the new value";
    format = 'Return {"rev":' + input.rev + ',"changes":[{"target":' + JSON.stringify(target)
      + ',"set":{' + JSON.stringify(field) + ':VALUE}}]}. Replace VALUE with ' + value + '.';
  }
  return { ...input, context, format };
}

export async function runAuto(
  root: string, cwd: string, text: string,
  send: (input: ModelInput) => Reply | Promise<Reply> = requestPatch, readOnly = false,
): Promise<AutoResult | undefined> {
  const type = intent(text);
  if (!type && !/^NIX-IR +/iu.test(text.trimStart())) return;
  const binding = await lookup(root, cwd);
  if (!binding) return;
  const init = type ? undefined : setup(text);
  if (!type && !init) return;
  const { project } = binding;
  const store = createTextStore(root);
  if (init?.kind === "link") {
    if (readOnly) throw new IRFailure("READ_ONLY", "auto");
    const linked = await enable(root, cwd, init.project);
    const { state } = await store.load(linked.project);
    return { project: linked.project, kind: "local", result: { rev: state.rev, summary: "이 폴더에 기존 명세를 연결했습니다." } };
  }
  const { state, version } = await store.load(project);
  if (!state.spec && !init) {
    if (!binding.automatic) throw new IRFailure("NOT_FOUND", "auto");
    // Don't intercept normal coding requests just because a folder is eligible.
    if (cleanText(text) === text.trim()) return;
    const summary = "자동 활성화됨 · 아직 명세가 없습니다. ‘NIX-IR 생성 <화면과 API 설명>’ 또는 ‘NIX-IR 연결 <기존 명세 이름>’을 입력하세요.";
    return { project, kind: "summary", result: { rev: 0, summary } };
  }
  assertSafe(text);
  if (type === "summary") {
    const { result } = await transition(state, { mode: "read", format: "summary" });
    return { project, kind: type, result };
  }
  if (readOnly) throw new IRFailure("READ_ONLY", "auto");
  if (state.pending) throw new IRFailure("PROPOSAL_PENDING", "auto");
  if (init && state.spec) throw new IRFailure("ALREADY_EXISTS", "auto");

  // Stage the proposal in memory. A failed call must not orphan a proposal on disk.
  const command = init?.kind === "import"
    ? { mode: "create", format: "ir", input: init.input } as const
    : { mode: "request", rev: state.rev, text: init?.request ?? cleanText(text) } as const;
  let step = await transition(state, command, DEFAULT_POLICY,
    async input => state.spec ? projectFields(input) : creationInput(input));
  if (!step.next) return { project, kind: "ask", result: step.result };
  let usage: Usage | undefined;
  if (step.next.pending) {
    const { input } = step.result as { input: ModelInput };
    const reply = await send(input);
    usage = reply.usage;
    step = await transition(step.next, {
      mode: "apply", proposal: step.next.pending.id, input: reply.answer, rev: state.rev,
    });
    if (!step.next) throw new IRFailure("INVALID_PATCH", "auto");
    for (const api of step.next.spec?.be ?? []) {
      if (!api.id || !input.scope?.[api.id]?.includes("w")) continue;
      if (!api.where || Object.keys(api.where).length !== 1 || typeof api.where.done !== "boolean") {
        throw new IRFailure("OUT_OF_SCOPE", "auto");
      }
      const previous = state.spec?.be?.find(item => item.id === api.id);
      api.where = { ...previous?.where, done: api.where.done };
    }
  }

  // A project may have been disconnected, rebound or edited while Codex was running.
  if (!isDeepStrictEqual(binding, await lookup(root, cwd))) throw new IRFailure("BINDING_CHANGED", "auto");
  const kind = usage ? "model" : "local";
  if (isDeepStrictEqual(state.spec, step.next.spec)) {
    if ((await store.load(project)).version !== version) throw new IRFailure("REV_CONFLICT", "auto");
    return { project, kind, result: { rev: state.rev, changes: [], unchanged: true }, usage };
  }
  if (init && binding.automatic) await registerRoot(root, binding.directory);
  await store.save(project, version, step.next);
  if (init) {
    const { result } = await transition(step.next, { mode: "read", format: "summary" });
    return { project, kind, result, usage };
  }
  return { project, kind, result: step.result, usage };
}
