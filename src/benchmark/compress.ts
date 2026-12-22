import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAll, setCompression } from "../auto/bindings.js";
import { prepare, runGeneral } from "../compress/general.js";
import { answerStandalone, type TextReply } from "../host/codex.js";
import { metrics, saved, type Task } from "./metrics.js";

const live = process.argv.includes("--live");
const style = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
const code = "```js\nfunction answer() { return 6 * 7; }\n```";
const examples = [
  {
    kind: "chat",
    text: ["혹시 가능하시다면 삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.", style, style,
      "답변은 최대 1문장으로 작성해 주세요."].join("\n\n"),
    correct: (s: string) => /180\s*(?:°|도)/u.test(s) && /[가-힣]/u.test(s),
  },
  {
    kind: "code",
    text: ["Could you please explain what this function returns?",
      "Please keep your answer concise and easy to understand, focusing on the main points.",
      code, "Please limit your answer to at most 20 words."].join("\n\n"),
    correct: (s: string) => /\b42\b/u.test(s) && s.trim().split(/\s+/u).length <= 20,
  },
];

async function benchmark() {
  const root = await mkdtemp(join(tmpdir(), "nix-ir-compression-"));
  const raw: Task[] = [], cold: Task[] = [], warm: Task[] = [];
  const rows = [];
  try {
    await setAll(root, true);
    await setCompression(root, true);
    for (const example of examples) {
      const { text, kind, correct } = example;
      function record(group: Task[], reply: TextReply) {
        const task = { attempts: [reply.usage], success: correct(reply.answer) };
        group.push(task);
        return { ...reply.usage, success: task.success, answer: reply.answer };
      }
      // The live control uses exactly the same isolated transport and model.
      const baseline = live && record(raw, answerStandalone(text));
      const run = async (n: number, group: Task[]) => {
        const id = kind + n;
        if (!live) {
          const result = await prepare(root, root, text, { eventId: id });
          assert.ok(result);
          if (kind === "code") assert.ok(result.text.includes(code));
          return { ...result, usage: undefined };
        }
        const result = await runGeneral(root, root, text, id);
        assert.ok(result);
        return { ...result, usage: record(group, result) };
      };
      const first = await run(1, cold);
      // Observe the second example locally. It is not a billed measurement.
      await prepare(root, root, text, { eventId: kind + 2 });
      const third = await run(3, warm);
      assert.equal(first.kind, kind);
      assert.equal(first.learned, 0);
      assert.ok(third.learned > 0 && third.after < first.after && first.after < first.before);
      rows.push({
        kind, estimated: { raw: first.before, first: first.after, third: third.after },
        ...(live && { raw: baseline, first: first.usage, third: third.usage }),
      });
    }
    const estimated = rows.reduce((sum, { estimated: e }) => ({
      raw: sum.raw + e.raw, first: sum.first + e.first, third: sum.third + e.third,
    }), { raw: 0, first: 0, third: 0 });
    if (!live) return { mode: "o200k_base", rows, estimated };
    const usage = { raw: metrics(raw), first: metrics(cold), third: metrics(warm) };
    const valid = [raw, cold, warm].every(group => group.every(t => t.success));
    if (!valid) process.exitCode = 1;
    return {
      mode: "live", model: process.env.NIX_IR_MODEL || "codex-default", rows, estimated, usage,
      savedPct: valid ? {
        promptEstimate: saved(estimated.raw, estimated.third),
        input: saved(usage.raw.input, usage.third.input),
        total: saved(usage.raw.total, usage.third.total),
      } : null,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify(await benchmark(), null, 2));
