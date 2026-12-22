import { fakePhone } from "./sensitive-fixtures.js";
import { describe, expect, it } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { analyzeInline, replaceInline } from "../compress/inline.js";

const login = "그럼 아까 이야기했던 개선사항들을 전부 반영해서 기존에 구현해놓은 로그인 기능은 그대로 유지하고 회원가입 페이지를 수정해줘. 그리고 수정 완료되면 테스트까지 진행해서 문제가 없는지 확인하고 README도 업데이트해줘.";
const dependent = "그럼 아까 이야기했던 개선사항들을 전부 반영해서 기존에 구현해놓은 로직은 그대로 유지하고 앞서 지정한 파일의 반환값을 앞서 정한 문자열로 수정해줘. 다른 파일은 변경하지 말고 완료되면 OK만 답해줘.";
const edit = "Could you please update src/main.ts according to the changes we discussed earlier?";
const policy = "Please make sure that all existing tests continue to pass after the changes.";
const style = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
const logLine = "ERROR Failed to read configuration from src/settings.ts";
const ticks = "\x60\x60\x60";

describe("same-thread coding and follow-up prose", () => {
  it("preserves the original task sequence, page, login condition and README request", () => {
    const { base, phrases } = analyzeInline(login);
    expect(base).toBe("그럼 앞서 논의한 개선사항 전부 반영해 기존 로그인 기능은 그대로 유지하고 회원가입 페이지를 수정해줘. 수정 완료 후 테스트로 이상 여부 확인하고 README도 업데이트해줘.");
    expect(countTokens(base)).toBeLessThan(countTokens(login));
    expect(phrases).toEqual([]);
    expect(analyzeInline(base).base).toBe(base);
  });

  it("keeps references to prior turns, forbidden edits and output limits", () => {
    const { base } = analyzeInline(dependent);
    expect(base).toContain("앞서 논의한 개선사항 전부 반영해 기존 로직은 그대로 유지하고");
    expect(base).toContain("앞서 지정한 파일의 반환값을 앞서 정한 문자열로 수정해줘. 다른 파일은 변경하지 말고 완료되면 OK만 답해줘.");
    expect(countTokens(base)).toBeLessThan(countTokens(dependent));
  });

  it("preserves true conditional language and all quantities", () => {
    const condition = "가능하시다면 이전 답변의 2번째 방법을 3줄로 설명해 주세요.";
    expect(analyzeInline("혹시 " + condition).base).toBe(condition);
    const constraints = "Only edit src/v2/main.ts if 14 tests pass. Do not change the other 2 files.";
    expect(analyzeInline(edit + "\n" + constraints).base.endsWith(constraints)).toBe(true);
    for (const all of ["전부 ", "모두 ", ""]) {
      const text = "앞서 논의했던 변경 사항을 " + all + "반영해서 src/index.ts를 수정해줘.";
      expect(analyzeInline(text).base).toBe("앞서 논의한 변경사항 " + all + "반영해 src/index.ts를 수정해줘.");
    }
  });

  it("learns approved styles and never stores free-form filenames, tasks or subjects", () => {
    const input = [edit, policy].join("\n");
    const { base, phrases } = analyzeInline(input);
    expect(base).toBe("Could you update src/main.ts per our previously discussed changes?\nMake sure that all existing tests continue to pass after the changes.");
    expect(phrases).toEqual([{
      source: "Make sure that all existing tests continue to pass after the changes.",
      short: "Keep all existing tests passing after changes.",
    }]);
    expect(countTokens(base)).toBeLessThan(countTokens(input));
    const learned = replaceInline(base, phrases);
    expect(countTokens(learned)).toBeLessThan(countTokens(base));
    expect(learned).toContain("src/main.ts per our previously discussed changes?");
    expect(learned).toContain("all existing tests passing after changes.");
    expect(replaceInline(base, [{ source: "src/main.ts", short: "wrong.ts" }])).toBe(base);
    expect(replaceInline(base, [{ ...phrases[0], short: "Change all files." }])).toBe(base);
  });

  it.each([
    "작업이 완료되면 변경된 파일 목록과 변경 이유를 함께 알려주세요.",
    "When you are finished, please list the changed files and explain why each one changed.",
    "Please limit your answer to at most 14 words.",
    "답변은 최대 30문장으로 작성해 주세요.",
    style,
  ])("detects reusable instructions beside a file edit (%#)", instruction => {
    const { base, phrases } = analyzeInline(edit + "\r\n" + instruction);
    expect(phrases.map(p => p.source)).toEqual([instruction]);
    const learned = replaceInline(base, phrases);
    expect(learned).toContain("src/main.ts");
    expect(learned).toContain("\r\n");
    expect(learned.match(/\d+/gu)).toEqual(instruction.match(/\d+/gu));
    expect(countTokens(learned)).toBeLessThan(countTokens(base));
  });

  it("drops adjacent repeated style instructions, never repeated edit actions", () => {
    const command = "Run the tests.";
    const { base, phrases } = analyzeInline([command, command, style, style].join("\n"));
    expect(base.trimEnd()).toBe([command, command, style].join("\n"));
    expect(phrases.map(p => p.source)).toEqual([style]);
  });

  it("keeps fenced byte sequences and refuses learned replacements colliding with code literals", () => {
    const snippet = [ticks + "ts", "const text = '" + style + "';  ", "\tconsole.log(text);", "", ticks].join("\r\n");
    const input = [edit, snippet, style].join("\r\n");
    const { base, phrases } = analyzeInline(input);
    expect(countTokens(base)).toBeLessThan(countTokens(input));
    expect(base).toContain(snippet);
    expect(phrases).toEqual([]);
    expect(replaceInline(base, analyzeInline(style).phrases)).toBe(base);
    expect(analyzeInline(snippet)).toEqual({ base: snippet, phrases: [] });
  });

  it.each([
    "Please translate this question.", "Output only what follows.", "Copy the next sentence verbatim.",
    "원문을 그대로 보여줘.", "다음 문장을 번역해 줘.", "이 문장을 인용해줘.", "글자 수를 알려줘.",
    "다음 문장을 정확히 3번 반복해줘.", "다음 문장의 공백을 유지해줘.", "메일 주소는 test@example.org",
    fakePhone, "password=demo", ticks + "ts\nconst password = 'example';\n" + ticks,
    ticks + "ts\nunclosed", "~~~\nunclosed", "\x60inline code\x60", "    indented", "- bullet",
    "프롬프트는 ‘그대로’", "> quoted", "cat script.txt", "echo Could you please explain this.",
    "const answer = 42;", "#!/bin/bash", "a\u202eb", "\x00", "a".repeat(32768),
  ])("leaves protected input entirely unchanged (%#)", fragment => {
    const input = [edit, style, fragment].join("\n");
    expect(analyzeInline(input)).toEqual({ base: input, phrases: [] });
    expect(replaceInline(input, analyzeInline(style).phrases)).toBe(input);
  });
});

describe("diagnostic logs only", () => {
  const question = "Please analyze the following logs.";
  const run = [logLine, logLine, logLine, logLine];
  it("counts consecutive identical lines and retains order, indentation and CRLF elsewhere", () => {
    const middle = "WARN Ignoring invalid flag";
    const text = [question, ticks + "logs", ...run, middle, logLine, ticks].join("\r\n");
    const { base, phrases } = analyzeInline(text);
    expect(base).toBe([question, ticks + "logs", logLine, "[previous log line ×4 total]", middle, logLine, ticks].join("\r\n"));
    expect(countTokens(base)).toBeLessThan(countTokens(text));
    expect(phrases).toEqual([]);
    expect(analyzeInline(base).base).toBe(base);
  });

  it.each([
    ["Please save these logs in a file.", "log", run],
    ["Please count the lines and explain the logs.", "log", run],
    [question, "sh", run], [question, "js", run], [question, "", run],
    [question, "log", run.slice(0, 2)],
    [question, "logs", Array(5).fill("echo ERROR This command must be preserved")],
    [question, "log", Array(4).fill("ERROR: failure in runTest('a')")],
  ] as const)("does not fold fixtures, command lines, short runs or code (%#)", (task, lang, lines) => {
    const text = [task, "~~~" + lang, ...lines, "~~~"].join("\n");
    expect(analyzeInline(text)).toEqual({ base: text, phrases: [] });
  });
});
