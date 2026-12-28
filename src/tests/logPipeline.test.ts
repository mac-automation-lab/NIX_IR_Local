import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import * as codec from "../optimize/logCodec.js";
import { canFold, evaluateManual, evaluateTool, reduceLog } from "../optimize/logs.js";
import { active, Project } from "../optimize/project.js";

const line = "ERROR failed to retrieve product from the local catalog\n";
const raw = line.repeat(50);
const response = { exit_code: 0, stdout: raw };
const tool = (tool_response: unknown, command = "cat trace.log") => ({
  hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response,
});
const types = Array.from({ length: 46 }, (_, i) =>
  "main.ts(" + (i+1) + ",7): error TS2322: Type 'string' is not assignable to type 'number'.\r\n").join("");
const summary = "not ok 1 - payment acceptance\n# fail 1\n";
const exception = "TypeError: missing item\n    at run (/app/checkout.ts:9:15)\n    at next (node_modules/test/main.js:11:2)\n";
afterEach(() => { vi.restoreAllMocks(); });

describe("V2.1 log decision", () => {
  it("distinguishes status questions from commands and rechecks the remaining text", () => {
    for (const prompt of ["이번 턴은 왜 원문 유지로 판정된 거야? 원인을 확인해줘",
      "왜 ‘원문 유지’로 표시됐어?", "원문 유지로 판정된 이유를 찾아줘", "원문 유지 판정의 원인을 확인해줘"])
      expect(canFold(prompt), prompt).toBe(true);
    for (const prompt of ["입력 훅 기록이 누락되는 원인과 전체 출력", "로그 누락 없이 보여줘", "원문 유지", "원문 유지로 판정해 줘", "로그를 원문 유지로 처리했으면 좋겠어",
      "왜 원문 유지로 판정된거야? 전체 로그도 보여줘", "왜 원문 유지로 판정됐어? 원문을 보여줘",
      "왜 원문 유지로 판정됐어? 요약하지 말고 그대로 출력", "원문 유지 판정의 원인, 압축 없이 알려줘",
      "왜 원문 유지로 판정된 거야? password=private"])
      expect(canFold(prompt), prompt).toBe(false);
  });

  it("exempts only an echoed declaration about retaining access, never output or an answer", () => {
    const answer = "기존 훅만 등록";
    const reply = (question: string, choice = answer) => "<send_user_message_question_reply>\n" + JSON.stringify([{
      questionItemId: JSON.stringify(["request_user_input_async", "call_access_example", 0]),
      question, answer: choice,
    }]) + "\n</send_user_message_question_reply>";
    const notice = "기존 훅만 등록할까요? 설치 범위를 제한하며, 기존 Composer와 손쉬운 사용 권한은 그대로 유지합니다.";
    expect(canFold(reply(notice))).toBe(true);
    const storage = "명령을 대신 실행하거나 원문을 따로 저장하지 않습니다. 등록할까요? Composer와 손쉬운 사용 권한은 그대로 둡니다.";
    expect(canFold(reply(storage))).toBe(true);
    expect(canFold(reply(storage, "원문으로 보여줘"))).toBe(false);
    expect(canFold(reply(storage+" 원문으로 보낼까요?"))).toBe(false);
    const metrics = "앱만 바꿀까요? 기존 훅과 통계는 그대로 유지합니다.";
    expect(canFold(reply(metrics, "네"))).toBe(true);
    expect(canFold(reply(metrics, "출력은 그대로 보여줘"))).toBe(false);
    expect(canFold(reply(metrics + " 전체 로그를 보여드릴까요?", "네"))).toBe(false);
    expect(canFold(reply("기존 훅과 통계는 그대로 유지할까요?", "네"))).toBe(false);
    expect(canFold(metrics)).toBe(false);
    expect(canFold(reply("기존 설정을 그대로 유지합니다. 계속할까요?"))).toBe(true);
    expect(canFold(reply(notice, "전체 출력도 그대로 보여줘"))).toBe(false);
    expect(canFold(reply(notice, "기존 설정을 그대로 유지합니다."))).toBe(false);
    expect(canFold(reply(notice + " 로그를 그대로 유지할까요?", "네"))).toBe(false);
    expect(canFold(reply("로그는 그대로 유지합니다. 계속할까요?", "네"))).toBe(false);
    expect(canFold(reply(notice + " password=private"))).toBe(false);
    expect(canFold(notice)).toBe(false);
  });

  it("distinguishes a clarification answer from quoted diagnostics without relaxing direct opt-outs", () => {
    const row = {
      questionItemId: JSON.stringify(["request_user_input_async", "call_example", 0]),
      question: "현상을 재현했습니다. 설정을 바꾸셨나요?",
      answer: "설정을 변경했습니다.",
    };
    const wrap = (...items: unknown[]) =>
      "<send_user_message_question_reply>\n" + JSON.stringify(items) + "\n</send_user_message_question_reply>";
    expect(canFold(wrap(row))).toBe(true);
    expect(canFold(row.question)).toBe(false);
    expect(canFold(wrap(row, { ...row, answer: "원문으로 출력해줘" }))).toBe(false);
    expect(canFold(wrap({ ...row, question: "전체 로그를 보여드릴까요?", answer: "네" }))).toBe(false);
    expect(canFold(wrap({ ...row, question: "문제를 재현했습니다. 전체 로그를 보여드릴까요?", answer: "네, 해주세요" }))).toBe(false);
    expect(canFold(wrap({ ...row, question: "오류를 재현할까요?", answer: "예" }))).toBe(false);
    expect(canFold(wrap({ ...row, question: "password=private" }))).toBe(false);
    expect(canFold(wrap({ ...row, answer: ["API_KEY","invalid"].join("=") }))).toBe(false);
    expect(canFold(wrap({ ...row, questionItemId: "malformed" }))).toBe(false);
    expect(canFold(wrap({ ...row, unexpected: "follow-up" }))).toBe(false);
    expect(canFold(wrap({ ...row, answer: "문제를 재현했습니다" }))).toBe(false);
    expect(canFold(wrap({ ...row, question: "오류를 재현했습니다. 설정 변경이 끝났나요?" }))).toBe(true);
    expect(canFold(wrap(row) + " 추가 지시")).toBe(false);
    expect(canFold(wrap())).toBe(false);
  });

  it("rejects ambiguous fields before choosing any output (including empty values)", async () => {
    for (const output of [raw + "unique second\n", "", null, 12]) {
      const r = Object.freeze({ stdout: raw + "unique first\n", output, exit_code: 0 });
      expect(await evaluateTool(tool(r))).toEqual({ reason: "conflicting_output_fields" });
      expect(await evaluateTool(tool(r, "custom-build"))).toEqual({ reason: "conflicting_output_fields" });
      expect(r.stdout).toContain("unique first");
      expect(r.output).toBe(output);
    }
    const result = await evaluateTool(tool({ ...response, output: raw }));
    expect(result).toMatchObject({ before: countTokens(raw) });
  });

  it("classifies one reason, preserves command restrictions and handles invalid metadata", async () => {
    for (const [r, code] of [
      [null, "parse_error"], [{ stdout: raw }, "parse_error"], [{ exit_code: 0, stdout: 2 }, "parse_error"],
      [{ ...response, exitCode: 1 }, "parse_error"], [{ ...response, timedOut: true }, "unsafe_output"],
      [{ ...response, truncated: true }, "truncated"], [{ ...response, exit_code: 1 }, "non_zero_exit"],
      [{ ...response, stdout: raw + "Output truncated" }, "truncated"],
      [{ ...response, stdout: raw + "api_key=protected" }, "sensitive_detected"],
      [{ ...response, stdout: raw + "\ud800" }, "parse_error"],
      [{ ...response, stdout: line }, "short_log"],
      [{ ...response, stdout: "arbitrary source code\n".repeat(100) }, "no_exact_repeat"],
      [{ ...response, stdout: line.repeat(6) + "more unrelated material\n".repeat(70) }, "below_threshold"],
    ] as const) expect(await evaluateTool(tool(r))).toEqual({ reason: code });
    for (const command of ["npm test | cat", "npm run build; echo", "tsc && echo", "cat ../foo.log",
      "node -e script.js", "pnpm build > test.log", "node run.js\nls", "cat script.ts"]) {
      expect(await evaluateTool(tool(response, command))).toEqual({
        reason: ["npm test | cat", "npm run build; echo", "tsc && echo", "node run.js\nls"].includes(command)
          ? "unsupported_compound" : "unsupported_command",
      });
    }
    for (const command of ["npm test", "npm run build", "node index.js", "cat app.log"]) {
      expect(await evaluateTool(tool({ ...response, exit_code: 1 }, command))).toEqual({ reason: "non_zero_exit" });
    }
  });

  it("rejects long dividers and blank lines without mistaking them for failure diagnostics", async () => {
    for (const [command, stdout] of [
      ["npm test", "=".repeat(64000)],
      ["node crash.cjs", "TypeError: failure\n" + "\n".repeat(64000)],
    ]) expect(await evaluateTool(tool({ exit_code: 1, stdout }, command))).toEqual({ reason: "non_zero_exit" });
  });

  it("keeps failure summaries, status, stderr and words from distinct failures in the actual replacement", async () => {
    for (const [command, r, expected, status] of [
      ["tsc --noEmit", { exit_code: 2, stdout: types }, types, "Exit 2"],
      ["npm test", { exitCode: 1, output: raw + summary }, raw + summary, "Exit 1"],
      ["node --test", { exit_code: 1, stdout: raw + summary, stderr: "a distinct final assertion\n" },
        raw + summary + "\n[stderr follows]\na distinct final assertion\n", "Exit 1"],
      ["node crash.js", { exit_code: 1, stderr: exception.repeat(24) }, exception.repeat(24), "Exit 1, stderr"],
      ["pnpm run typecheck", "Exit code: 2\n" + types, "Exit code: 2\n" + types, "Exit code: 2"],
      ["vitest run", "Process exited with code 1\nFAIL cart.ts\n" + raw, "Process exited with code 1\nFAIL cart.ts\n" + raw, "exited with code 1"],
      ["pnpm build", types, types, "Exit not reported"],
      ["cat trace.log", exception.repeat(24), exception.repeat(24), "Exit not reported"],
    ] as const) {
      const result = await evaluateTool(tool(r, command));
      if ("reason" in result) throw Error(command + ": " + result.reason);
      expect(result.feedback).toContain(status);
      expect(result.feedback.endsWith(result.body)).toBe(true);
      expect(codec.expandLog(result.body)).toEqual(expected);
      expect(result.after).toBe(countTokens(result.feedback));
      expect(result.before - result.after).toBeGreaterThanOrEqual(128);
    }
  });

  it("rejects a candidate even if only a trailing byte was lost or the decoder throws", async () => {
    const decode = vi.spyOn(codec, "expandLog").mockReturnValue(raw.slice(0, -1));
    expect(reduceLog(raw)).toBeUndefined();
    expect(await evaluateManual(raw)).toEqual({ reason: "roundtrip_mismatch" });
    expect(await evaluateTool(tool(response))).toEqual({ reason: "roundtrip_mismatch" });
    decode.mockImplementation(() => { throw Error("decode failed"); });
    expect(await evaluateTool(tool(response))).toEqual({ reason: "roundtrip_mismatch" });
    expect(await evaluateManual(raw)).toEqual({ reason: "roundtrip_mismatch" });
  });

  it("keeps automatic folding after a settings confirmation but never reopens a genuine opt-out", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "nix-clarification-")));
    const root = join(cwd, "profile");
    try {
      for (const enable of [setAll, setOptimization, setCompression]) await enable(root, true);
      const project = new Project(root, (await active(root, cwd))!);
      const ids = { cwd, session_id: "session", turn_id: "turn" };
      const submit = (prompt: string) => submitted(root, { ...ids, prompt, hook_event_name: "UserPromptSubmit" });
      const run = () => lifecycle(root, "result", { ...ids, ...tool(response) });
      const answer = "<send_user_message_question_reply>\n" + JSON.stringify([{
        questionItemId: JSON.stringify(["request_user_input_async", "call_repro", 0]),
        question: "현상을 재현했습니다. 설정을 다시 켰나요?",
        answer: "다시 켰어요",
      }]) + "\n</send_user_message_question_reply>";
      await submit("테스트 결과는 왜 원문 유지로 판정된거죠? 이유를 알려주세요.");
      await submit(answer.replace("현상을 재현했습니다.", "기존 Composer와 손쉬운 사용 권한은 그대로 유지합니다."));
      await submit(answer);
      expect(await run()).toMatchObject({ decision: "block" });
      await submit("이제 전체 로그를 그대로 보여줘");
      await submit(answer);
      expect(await run()).toBeUndefined();
      expect((await project.stats()).auto).toMatchObject({ commands: 2, folds: 1, reasons: { raw_requested: 1 } });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it("accounts for failed verification, denied turns and successful folds exactly once in the real hooks", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "nix-v21-")));
    const root = join(cwd, "profile");
    try {
      for (const enable of [setAll, setOptimization, setCompression]) await enable(root, true);
      const project = new Project(root, (await active(root, cwd))!);
      const ids = { cwd, session_id: "test-session", turn_id: "one" };
      const submit = (prompt: string) => submitted(root, { ...ids, prompt, hook_event_name: "UserPromptSubmit" });
      const run = (input: unknown) => lifecycle(root, "result", { ...ids, ...tool(input) });
      await submit("Review the build");
      const fault = vi.spyOn(codec, "expandLog").mockReturnValueOnce(raw + "\n");
      expect(await run(response)).toBeUndefined();
      fault.mockRestore();
      expect(await run({ ...response, output: raw + "distinct second error" })).toBeUndefined();
      expect(await run(null)).toBeUndefined();
      expect(await run(response)).toMatchObject({decision: "block"});
      await submit("원문 유지");
      expect(await run(response)).toBeUndefined();
      await submit("api_key=example");
      expect(await run(response)).toBeUndefined();
      await project.skip("short_log");
      await project.record(500, 50, 17);
      const stats = await project.stats();
      expect(stats.auto.commands).toBe(6);
      expect(stats.auto.folds).toBe(1);
      expect(stats.auto.reasons).toEqual({ roundtrip_mismatch: 1, conflicting_output_fields: 1, parse_error: 1,
        raw_requested: 1, sensitive_detected: 1 });
      expect(stats.manual).toMatchObject({commands: 2, folds: 1, saved: 450, reasons: {short_log: 1}});
      const text = await submit("NIX-IR 통계");
      expect(text).toContain("자동 6건 중 축약 1회");
      expect(text).toContain("수동 2건 중 축약 1회");
      expect(text).toContain("conflicting_output_fields 1");
      expect(text).toContain("short_log 1");
      const trend = await submit("NIX-IR 통계 추이");
      expect(trend).toContain(stats.auto.saved + " / 450");
      const dir = join(root, ".v2");
      const state = await readFile(join(dir, (await readdir(dir))[0]), "utf8");
      for (const literal of ["failed to retrieve", "distinct second", "test-session", "trace.log", "api_key", cwd])
        expect(state).not.toContain(literal);
    } finally { await rm(cwd, {recursive: true, force: true}); }
  });
});
