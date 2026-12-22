import { deepStrictEqual, ok } from "node:assert";
import { decode } from "../converter/decode.js";
import { encode, toWire } from "../converter/encode.js";
import { applyPatch } from "../converter/patch.js";
import { route } from "../converter/route.js";
import { DEFAULT_POLICY, validate, type IR, type Policy } from "../converter/validate.js";
import { compress, emptyState } from "../dictionary/autoLearn.js";
import { modelInput } from "../host/project.js";
import { CREATE_TEXT, EDIT_TEXT, REFERENCE_CODE, TODO } from "./fixtures.js";
import { countTokens, encoding, size } from "./tokens.js";
import { metrics, saved, type Task } from "./metrics.js";
import { live } from "../host/codex.js";

const liveMode = process.argv.includes("--live");
const fixedOnly = process.argv.includes("--fixed");
const model = process.env.NIX_IR_MODEL || "codex-default";
const spec = decode(TODO);
const wire = encode(spec);
deepStrictEqual(validate(wire), TODO);
const prompt = countTokens(CREATE_TEXT);
const code = countTokens(REFERENCE_CODE);
const standard = size(spec);
const keys = size(TODO);
const ir = size(wire);
const representation = {
  prompt, code, standard, keys, ir,
  keysOnlyPct: saved(standard, keys), defaultOmissionPct: saved(keys, ir),
  standardToWirePct: saved(standard, ir), codeToWirePct: saved(code, ir),
  samePromptCodeToWirePct: saved(prompt + code, prompt + ir),
};
function measure(input: object, expected: unknown, check: (answer: unknown) => void): Task {
  const text = "Return only JSON. No tools or code fences.\n" + JSON.stringify(input);
  const { usage, answer } = liveMode ? live(text, model) : {
    usage: { input: countTokens(text), output: size(expected) }, answer: expected,
  };
  try {
    check(answer);
    return { attempts: [usage], success: true };
  } catch {
    return { attempts: [usage], success: false };
  }
}

const create = measure(modelInput(CREATE_TEXT, 0, undefined, {}, DEFAULT_POLICY), wire, answer => {
  const doc = validate(answer);
  const children = doc.ui?.c ?? [];
  ok(doc.ui?.t === "box" && doc.ui.d === "c");
  ok(children.some(node => node.t === "txt" && node.v === "Todo"));
  ok(children.some(node => node.t === "inp" && node.p === "Task"));
  ok(children.some(node => node.t === "btn" && node.l === "Add" && node.a === "addTodo"));
  ok(children.some(node => node.t === "lst"));
  const get = doc.be?.find(entry => entry.op === "get");
  ok(get?.auth && get.lim === 20 && get.ord?.created === "desc" && get.w?.done === false);
  ok(doc.be?.length === 2 && doc.be.some(entry => entry.auth && entry.op === "add" && entry.call === "addTodo"));
});

const localDecision = route(EDIT_TEXT, TODO);
ok(localDecision.kind === "local");
const patch = { rev: 7, changes: localDecision.changes };
const scope = { listTodos: ["lim"] };
const edited = structuredClone(TODO);
edited.be![0].lim = 10;
const checkPatch = (answer: unknown) => deepStrictEqual(applyPatch(TODO, 7, answer, scope), edited);
checkPatch(patch);
const full = measure({
  request: EDIT_TEXT, rev: 7, context: wire, format: "Return only the modified context object with top-level keys ui and be. Change only listTodos.lim.",
}, toWire(edited), answer => deepStrictEqual(validate(answer), edited));
const partial = measure(modelInput(EDIT_TEXT, 7, TODO, scope, DEFAULT_POLICY), patch, checkPatch);
const local = { attempts: [], success: true };
const edit = {
  full: metrics([full]), patch: metrics([partial]), local: metrics([local]),
  patchPct: saved(metrics([full]).perSuccess, metrics([partial]).perSuccess),
  localPct: saved(metrics([full]).perSuccess, metrics([local]).perSuccess),
};

// A growing set of independent dashboard queries against the same long table.
// Both arms see exactly the same fixtures, including the first two unprofitable ones.
function repeated(learn: boolean) {
  let state = emptyState();
  const table = "customer_identity_and_subscription_audit_history_view";
  const policy: Policy = { ...DEFAULT_POLICY, tables: { [table]: DEFAULT_POLICY.tables.todos } };
  const tasks = [1, 2, 4, 6, 8].map((n, i) => {
    const doc: IR = { be: Array.from({length: n}, (_, j) => ({
      id: "q" + j, op: "get", tbl: table, lim: 20, auth: true, w: { id: j + 1 },
    })) };
    const rev = i + 1;
    const text = "모든 조회 개수를 작은 화면에 맞게 조절해줘. 각 조회는 네 줄에 한 건씩 빈 칸 없이 채워줘.";
    const decision = route(text, doc, policy);
    ok(decision.kind === "model");
    const raw = modelInput(text, rev, doc, decision.scope, policy);
    let request = raw;
    if (learn) {
      const optimized = compress(raw, { state, requestId: "run" + rev, allowed: [table], countTokens });
      state = optimized.state;
      request = optimized.payload;
      deepStrictEqual(validate({ be: request.context }, policy, request.dict), doc);
    }
    const changes = doc.be!.map(api => ({ target: api.id, set: { lim: 4 } }));
    const expected = { be: doc.be!.map(api => ({ ...api, lim: 4 })) };
    return measure(request, { rev, changes }, answer => {
      deepStrictEqual(applyPatch(doc, rev, answer, decision.scope, policy), expected);
    });
  });
  return {
    first: metrics(tasks.slice(0, 1)), fifth: metrics(tasks.slice(4)),
    cumulative: metrics(tasks), perRun: tasks.map(t => metrics([t]).total),
    promoted: Object.keys(state.learned).length,
  };
}
const fixed = repeated(false);
const learned = fixedOnly ? undefined : repeated(true);
const change = learned && {
  firstPct: saved(fixed.first.perSuccess, learned.first.perSuccess),
  fifthPct: saved(fixed.fifth.perSuccess, learned.fifth.perSuccess),
  cumulativePct: saved(fixed.cumulative.total, learned.cumulative.total),
  perSuccessPct: saved(fixed.cumulative.perSuccess, learned.cumulative.perSuccess),
};
console.log(JSON.stringify({
  measurement: liveMode ? "Codex CLI usage (including host overhead)" : "fixture replay (serialized input + expected output)",
  model: liveMode ? model : null, encoding, dictionary: "1.0",
  representation, creation: metrics([create]), edit, repeated: { fixed, learned, change },
}, (_, value) => value === null ? "N/A" : value, 2));
