import { describe, expect, it } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { traceRequests } from "../optimize/requestTrace.js";
import { requestSummary } from "../optimize/requests.js";

const thread = "private-thread", turn = "private-turn";
const event = (type: string, extra: object = {}) =>
  ({ type: "event_msg", payload: { type, turn_id: turn, ...extra } });
const item = (type: string, call_id: string, extra: object = {}) =>
  ({ type: "response_item", payload: { type, call_id, ...extra } });
const call = (id: string, cmd = "cat private-file") =>
  item("function_call", id, { name: "exec_command", arguments: JSON.stringify({ cmd }) });
const output = (id: string, output: unknown) => item("function_call_output", id, { output });
const raw = (n: number) => ({ input_tokens: 3000 * n, cached_input_tokens: 2000 * n,
  output_tokens: 50 * n, total_tokens: 3050 * n });
const native = (n: number, extra: object = {}) => ({ type: "token_usage_record", payload: {
  thread_id: thread, session_id: thread, turn_id: turn, response_id: "private-response-" + n,
  usage: raw(1), turn_token_usage: raw(n), thread_token_usage: raw(n + 20), ...extra,
} });
const start = event("task_started"), done = event("task_complete");
const trace = (...rows: unknown[]) => traceRequests([start, ...rows, done], thread, turn);

describe("completed stage uncached input", () => {
  function records(...values: [uncached: number, cached: number, outputTokens?: number][]) {
    let input = 0, cache = 0, generated = 0;
    return values.map(([uncached, cached, outputTokens = 1], i) => {
      const usage = { input_tokens: uncached + cached, cached_input_tokens: cached, output_tokens: outputTokens };
      input += usage.input_tokens;
      cache += cached;
      generated += outputTokens;
      const total = { input_tokens: input, cached_input_tokens: cache, output_tokens: generated };
      return native(i + 1, { usage, turn_token_usage: total, thread_token_usage: total });
    });
  }

  it("compares previous model output with the current request's separate tool estimate", () => {
    const [first, second, third] = records([6000, 9000, 2991], [3382, 8000, 130], [5907, 9000, 7]);
    const report = trace(call("a"), first, output("a", " private".repeat(353)),
      call("b"), call("c"), second, output("b", " private".repeat(5000)),
      output("c", " private".repeat(764)), third)!;
    const before = JSON.stringify(report);
    const summary = requestSummary(report);
    expect(summary).toContain("후속 합계 9289토큰");
    expect(summary).toContain("원인 미확정");
    expect(summary).toContain("#2 비캐시 3382 · 직전 모델 출력 2991 · 이번 도구 출력 추정 353 · 캐시 입력 감소");
    expect(summary).toContain("#3 비캐시 5907 · 직전 모델 출력 130 · 이번 도구 출력 추정 5764\n");
    expect(summary).not.toContain("private");
    expect(JSON.stringify(report)).toBe(before);
  });

  it("does not report an incomplete or unpaired tool estimate as a total", () => {
    const [first, second, third] = records([1, 0], [2049, 0], [2050, 0]);
    const summary = requestSummary(trace(call("a"), call("b"), call("missing"), first,
      output("a", "private"), output("b", null), second, output("orphan", "private"), third));
    expect(summary).toContain("턴 내 결과 미연결 호출 1건");
    expect(summary).toContain("#2 비캐시 2049 · 직전 모델 출력 1 · 이번 도구 출력 추정 ?(계측 불완전)");
    expect(summary).toContain("#3 비캐시 2050 · 직전 모델 출력 1 · 이번 도구 출력 추정 ?(호출 미연결)");
    expect(summary).not.toMatch(/private|missing|orphan/u);
  });

  it("limits comparisons to the three largest spikes and excludes the threshold", () => {
    expect(requestSummary(trace(...records([6000, 0], [2048, 0])))).not.toContain("직전 모델 출력");
    const summary = requestSummary(trace(...records([6000, 0], [2050, 0], [2060, 0], [2070, 0], [2080, 0])));
    expect(summary.match(/직전 모델 출력/gu)).toHaveLength(3);
    expect(summary).not.toContain("#2 비캐시");
    expect(summary).toContain("#5 비캐시 2080 · 직전 모델 출력 1 · 이번 도구 출력 추정 기록 없음");
  });

  it("counts only follow-ups over the threshold and separates coincident cache drops", () => {
    const [first, ...rest] = records([5000, 9000], [2048, 8000], [2049, 7000], [3000, 8000], [2999, 8000]);
    const report = trace(call("large"), first, first, output("large", " private".repeat(3000)),
      output("unknown", null), ...rest)!;
    const summary = requestSummary(report);
    expect(summary).toContain("첫 요청 5000토큰 · 후속 합계 10096토큰 · 후속 최대 #4 3000토큰");
    expect(summary).toContain("후속 비캐시 입력 2,048토큰 초과 3회 · 이 중 직전 요청보다 캐시 입력 감소 1회");
    expect(summary).toContain("일부 계측 불가");
    expect(summary).not.toContain("private");
  });

  it("includes the entire stage while retaining the 24-row display limit", () => {
    const rows = records([11, 4], [4096, 0], ...Array<[number, number]>(24).fill([1, 1]));
    const summary = requestSummary(trace(...rows));
    expect(summary).toContain("첫 요청 11토큰 · 후속 합계 4120토큰 · 후속 최대 #2 4096토큰");
    expect(summary).toContain("#2 비캐시 4096 · 직전 모델 출력 1");
    expect(summary.match(/^#\d+ \//gmu)).toHaveLength(24);
    expect(summary).not.toContain("#2 /");
  });

  it("does not infer a peak from a single request or missing usage", () => {
    expect(requestSummary(trace(...records([4000, 0])))).toContain("첫 요청 4000토큰 · 후속 요청 없음");
    expect(requestSummary()).not.toContain("비캐시 입력");
  });
});

describe("completed native request trace", () => {
  it("pairs by call ID, keeps wrapped text, and reports one row per unique native response", () => {
    const text = "Chunk ID: private-123\nWall time: 0.25 seconds\nProcess exited with code 1\nOutput:\n비공개";
    const result = trace(call("private-a", "cat src/sample.ts"), call("private-b", "pnpm test"), native(1),
      output("private-b", text), event("token_count"), native(1), output("private-a", "hello"),
      call("private-c", "rg hello src/sample.ts"), native(2), output("private-c", text), native(3))!;
    expect(result).toMatchObject({ encoding: "o200k_base", partial: false, duplicateResponses: 1,
      unmatchedCalls: 0, trailingOutputs: 0 });
    expect(result.requests.map(r => r.index)).toEqual([1, 2, 3]);
    for (const { usage } of result.requests)
      expect(usage).toEqual({ input: 3000, cached: 2000, uncached: 1000, output: 50, total: 3050 });
    expect(result.requests[0].outputs).toEqual([]);
    expect(result.requests[1].outputs).toEqual([
      { tool: "check", bytes: Buffer.byteLength(text), tokens: countTokens(text),
        matched: true, failed: true, duplicate: false, oversized: false },
      { tool: "full", bytes: 5, tokens: 1, matched: true, failed: false, duplicate: false, oversized: false },
    ]);
    expect(result.requests[2].outputs[0]).toMatchObject({ tool: "search", duplicate: true });
    expect(JSON.stringify(result)).not.toMatch(/private|sample|비공개|hello|[a-f0-9]{64}/u);
    expect(trace(call("private-b"), native(1), output("private-b", text), native(2))!
      .requests[1].outputs[0].duplicate).toBe(false);
  });

  it("does not label private, unverified or unsupported commands as eligible by prefix", () => {
    const cmds = ["cat private-file", "head -n 3 private-file", "rg hello private-file",
      "rg --pre other pattern src", "grep word src | tee output", "cat .env", "pnpm test --token"];
    const result = trace(...cmds.map((cmd, i) => call("a" + i, cmd)), native(1),
      ...cmds.map((_, i) => output("a" + i, "sample")), native(2))!;
    expect(result.requests[1].outputs.map(x => x.tool)).toEqual(cmds.map(() => "shell"));
  });

  it("defers an early custom result and tokenizes each text part with its original wrapper", () => {
    const parts = ["private", " body".repeat(2049)];
    const result = trace(item("custom_tool_call", "one", { name: "exec",
      input: 'text((await tools.exec_command({cmd:"head -n 3 src/sample.ts"})).output)' }),
      item("custom_tool_call_output", "one", { output: parts.map(text => ({ type: "input_text", text })) }),
      native(1), native(2))!;
    expect(result.requests[0].outputs).toEqual([]);
    expect(result.requests[1].outputs).toEqual([{ tool: "range", bytes: Buffer.byteLength(parts.join("")),
      tokens: countTokens(parts[0]) + countTokens(parts[1]), oversized: true,
      matched: true, duplicate: false, failed: false }]);
  });

  it("reports missing calls, unsupported media, failed tools and trailing outputs without guessing", () => {
    const result = trace(call("unanswered"), item("function_call", "tool", { name: "private-name" }),
      native(1), output("orphan", "answer"), item("function_call_output", "tool",
        { status: "failed", output: [{ type: "input_image", image_url: "private-url" }] }),
      call("late"), native(2), output("late", "private-output"))!;
    expect(result).toMatchObject({ partial: true, unmatchedCalls: 1, trailingOutputs: 1 });
    expect(result.requests[1].outputs).toMatchObject([
      { tool: "other", matched: false, tokens: 1 },
      { tool: "other", matched: true, failed: true, bytes: null, tokens: null, oversized: null },
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("keeps unrecognized scripts opaque and does not infer a failure from a body line", () => {
    const result = trace(item("custom_tool_call", "one", { name: "exec",
      input: 'text(await tools.exec_command({cmd:"cat private" + dynamic + "file"}))' }),
      native(1), item("custom_tool_call_output", "one", { output: "Output:\nExit code: 1\n" }), native(2))!;
    expect(result.requests[1].outputs[0]).toMatchObject({ tool: "exec", failed: false });
  });

  it("rejects a foreign result or conflicting nested turn marker", () => {
    for (const owner of [{ thread_id: "other" }, { session_id: "other" }, { turn_id: "other" },
      { internal_chat_message_metadata_passthrough: { turn_id: "other" } }]) {
      const result = item("function_call_output", "one", { ...owner, output: "private" });
      expect(trace(call("one"), native(1), result, native(2))).toBeUndefined();
    }
  });

  it("declines oversized, unpaired-surrogate or quadratic tokenization inputs without reporting a prefix", () => {
    for (const text of ["a ".repeat(65537), "\ud800", "a".repeat(4096), " ".repeat(4096)]) {
      const result = trace(call("one"), native(1), output("one", text), native(2))!;
      expect(result.partial).toBe(true);
      expect(result.requests[1].outputs[0]).toMatchObject({ bytes: Buffer.byteLength(text), tokens: null, oversized: null });
    }
  });

  it("ignores quoted lookalikes and does not cross task boundaries", () => {
    const quoted = event("user_message", { message: JSON.stringify(native(1)) });
    expect(trace(quoted, event("token_count"), item("token_usage_record", "x", native(1).payload))).toBeUndefined();
    const result = traceRequests([event("task_started", { turn_id: "other" }), call("a"),
      event("task_complete", { turn_id: "other" }), start, quoted, native(1), done,
      event("task_started", { turn_id: "next" }), output("a", "text")], thread, turn);
    expect(result?.requests).toMatchObject([{ index: 1, outputs: [] }]);
    expect(result?.partial).toBe(false);
  });

  it.each([
    [start, native(1)], [native(1), done], [start, native(1), event("turn_aborted"), done],
    [start, native(1), event("context_compacted"), done], [start, native(1), { type: "compacted", payload: {} }, done],
    [start, native(1), event("task_complete", { turn_id: "different" })], [start, start, native(1), done],
    [start, native(1), done, start, native(1), done], [start, call("x"), call("x"), native(1), done],
    [start, native(2), done], [start, native(1), native(3), done],
    [start, native(1), native(2, { response_id: "private-response-1" }), done],
    [start, native(1), native(2, { thread_token_usage: raw(21) }), done],
  ])("rejects ambiguous, incomplete or contradictory histories (%#)", (...rows) => {
    expect(traceRequests(rows, thread, turn)).toBeUndefined();
  });

  it.each([
    { session_id: "other" }, { thread_id: "other" }, { turn_id: "other" }, { response_id: "" },
    { usage: { ...raw(1), cached_input_tokens: 3001 } }, { turn_token_usage: null },
    { usage: { ...raw(1), input_tokens: -1 } }, { usage: { ...raw(1), output_tokens: 1.5 } },
    { usage: { ...raw(1), total_tokens: 42 } }, { thread_token_usage: raw(0) },
  ])("rejects foreign or invalid native counters (%#)", extra => {
    expect(trace(native(1, extra))).toBeUndefined();
  });
});
