import { deepStrictEqual, strictEqual } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enable } from "../auto/bindings.js";
import { projectFields, runAuto } from "../auto/gateway.js";
import { fromSpec } from "../converter/encode.js";
import { applyPatch } from "../converter/patch.js";
import { DEFAULT_POLICY } from "../converter/validate.js";
import { requestPatch } from "../host/codex.js";
import { modelInput, transition, type ModelInput } from "../host/project.js";
import { createTextStore } from "../host/textStore.js";
import { EDIT_TEXT, TODO } from "./fixtures.js";
import { metrics, saved, type Task, type Usage } from "./metrics.js";

const live = process.argv.includes("--live");
const cases = [
  { name: "limit", text: EDIT_TEXT, target: "listTodos", set: { lim: 10 } },
  { name: "label", text: "Add 버튼의 라벨을 '등록'으로 바꿔줘", target: "submit", set: { l: "등록" } },
  { name: "sort", text: "오래된순으로 정렬해줘", target: "listTodos", set: { ord: { created: "asc" } } },
  { name: "relative", text: "Todo 조회 개수를 절반으로 줄여줘", target: "listTodos", set: { lim: 10 } },
  { name: "filter", text: "Todo 조회 조건을 완료된 항목만 보이게 바꿔줘", target: "listTodos", set: { w: { done: true } } },
];

async function compare() {
  const root = await mkdtemp(join(tmpdir(), "nix-ir-compare-"));
  const store = createTextStore(root);
  const baseline: Task[] = [], auto: Task[] = [];
  try {
    const { next } = await transition({ rev: 0 }, { mode: "create", format: "ir", input: TODO });
    const original = fromSpec(next!.spec!);
    for (const { name, text, target, set } of cases) {
      const scope = { [target]: Object.keys(set) };
      const patch = { rev: 1, changes: [{ target, set }] };
      const expected = applyPatch(original, 1, patch, scope);
      const input = projectFields(modelInput(text, 1, original, scope, DEFAULT_POLICY));
      await store.save(name, 0, next!);
      await enable(root, root, name);

      // Same initial spec and patch protocol. The baseline already knows the target.
      async function measure(useAuto: boolean): Promise<Task> {
        const attempts: Usage[] = [];
        function send(payload: ModelInput) {
          deepStrictEqual(payload, input);
          const reply = live ? requestPatch(payload) : { usage: { input: 0, output: 0 }, answer: patch };
          attempts.push(reply.usage);
          return reply;
        }
        try {
          if (useAuto) {
            const outcome = await runAuto(root, root, text, send);
            strictEqual(outcome?.kind, attempts.length ? "model" : "local");
            const { state } = await store.load(name);
            strictEqual(state.rev, 2);
            deepStrictEqual(fromSpec(state.spec!), expected);
          } else {
            deepStrictEqual(applyPatch(original, 1, send(input).answer, scope), expected);
          }
          return { attempts, success: true };
        } catch (error) {
          // Missing usage must never be counted as a zero-cost attempt.
          if (!attempts.length) throw error;
          return { attempts, success: false };
        }
      }
      baseline.push(await measure(false));
      auto.push(await measure(true));
    }
    const base = metrics(baseline), optimized = metrics(auto);
    const valid = base.completed === cases.length && optimized.completed === cases.length;
    if (!valid) process.exitCode = 1;
    if (!live) return { mode: "fixture", valid, tasks: cases.length, baselineDispatches: base.calls, autoDispatches: optimized.calls };
    return {
      mode: "live", model: process.env.NIX_IR_MODEL || "codex-default",
      cases: cases.map(({ name }, i) => ({ name, baseline: baseline[i], auto: auto[i] })),
      baseline: base, auto: optimized, savedPct: valid ? saved(base.total, optimized.total) : null,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log(JSON.stringify(await compare(), null, 2));
