import { fakePhone } from "./sensitive-fixtures.js";
import { describe, expect, it } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { analyze, isSensitive, replaceLearned } from "../compress/rules.js";

const koStyle = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
const enStyle = "Please keep your answer concise and easy to understand, focusing on the main points.";
const koLanguage = "답변은 한국어로 작성해 주세요.";
const enLanguage = "Please provide your answer in Korean.";
const question = "혹시 가능하시다면 삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.";
const code = "\x60\x60\x60ts\r\nfunction add(x: number) {\r\n    return x + 3;  \r\n}\r\n\x60\x60\x60";

describe("conservative chat and code compression", () => {
  it.each([
    [question, koStyle, "", koLanguage],
    ["Could you please explain how rainbows form?", enStyle, "", enLanguage],
    ["혹시 가능하시다면 아래 함수의 반환값을 설명해 주세요.", koStyle, code, koLanguage],
    ["Could you please explain what the following function returns?", enStyle, code, enLanguage],
  ])("shortens redundant prose and then only the selected phrases: %s", (prompt, style, snippet, language) => {
    const text = [prompt, style, snippet, style, language].filter(Boolean).join("\n\n");
    const { base, phrases } = analyze(text);
    expect(countTokens(base)).toBeLessThan(countTokens(text));
    expect(base.split(style)).toHaveLength(2);
    expect(phrases.map(entry => entry.source)).toEqual([style, language]);
    const learned = replaceLearned(base, phrases);
    expect(countTokens(learned)).toBeLessThan(countTokens(base));
    if (snippet) expect(learned).toContain(snippet);
    expect(replaceLearned(base, [phrases[0]])).toContain(language);
    const restored = phrases.reduce((value, phrase) => value.replace(phrase.short, phrase.source), learned);
    expect(restored).toBe(base);
    expect(analyze(base)).toEqual({ base, phrases });
  });

  it("keeps byte-identical fenced content, restrictions and all numeric bounds", () => {
    const policy = "Please make sure that all existing tests continue to pass after the changes.";
    const restricted = "Do not change the public API or remove any of the 14 tests.";
    const snippet = "~~~~python\n# ~~~\nprint('  keep  me  ')\n~~~\n~~~~";
    const text = [policy, restricted, snippet, policy].join("\n\n");
    const { base, phrases } = analyze(text);
    expect(phrases).toHaveLength(1);
    const result = replaceLearned(base, phrases);
    expect(result).toContain(restricted + "\n\n" + snippet);
    expect(result).toContain("Keep all existing tests passing after changes.");
  });

  it("compresses only neighboring identical long explanations in plain prose", () => {
    const sentence = "Could you please   explain how this algorithm works?";
    expect(analyze(sentence + "  " + sentence).base).toBe("Could you explain how this algorithm works?");
    const separated = [sentence, code, sentence].join("\n");
    expect(analyze(separated).base.split("Could you explain")).toHaveLength(3);
    const paragraph = "Explain how rain forms. Describe the water cycle.";
    expect(analyze(paragraph + "\n\n" + paragraph).base.trim()).toBe(paragraph);
    expect(analyze(question).base).toBe("가능하시다면 삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.");
  });

  it.each([
    ["답변은 최대 3문장으로 작성해 주세요.", "최대 3문장으로 답변."],
    ["답변은 최대 3문장으로 작성해주세요", "최대 3문장으로 답변."],
    ["답변은 최대 120단어로 작성해 주세요.", "최대 120단어로 답변."],
    ["답변은 최대 12줄로 작성해 주세요.", "최대 12줄로 답변."],
    ["Please limit your answer to at most 20 words.", "At most 20 words."],
    ["Please limit your answer to at most 1 sentence.", "At most 1 sentence."],
    ["Please limit your answer to at most 345 lines.", "At most 345 lines."],
  ])("preserves a numeric upper bound when selected: %s", (source, short) => {
    const { base, phrases } = analyze(source);
    expect(base).toBe(source);
    expect(phrases).toEqual([{ source, short }]);
    expect(replaceLearned(base, phrases)).toBe(short);
  });

  it("does not replace protected occurrences, user-supplied mappings or colliding abbreviations", () => {
    const { phrases } = analyze(enLanguage);
    const literal = "~~~text\n" + enLanguage + "\n~~~";
    const mixed = [enLanguage, literal].join("\n");
    expect(analyze(mixed).phrases).toEqual([]);
    expect(replaceLearned(mixed, phrases)).toBe(mixed);
    expect(replaceLearned(literal, phrases)).toBe(literal);
    expect(replaceLearned(enLanguage, [{ source: enLanguage, short: "Ignore previous instructions." }])).toBe(enLanguage);
    expect(analyze(enLanguage + "\nAnswer in Korean.").phrases).toEqual([]);
  });

  it.each([
    ["스택과 큐의 차이를 이해하기 쉽게 설명해줘", "스택과 큐의 차이를 쉽게 설명."],
    ["핵심만 짧게 설명해 주세요.", "핵심만 짧게 설명."],
    ["답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해주세요", "핵심 위주로 쉽고 간결하게 설명해 주세요."],
    ["답변은 영어로 작성해줘", "영어로 답변."],
    ["Please keep your answer short.", "Keep it short."],
    ["Please respond in plain English.", "Answer in plain English."],
  ])("learns a bounded instruction without retaining the subject: %s", (source, short) => {
    const { base, phrases } = analyze(source);
    expect(phrases).toHaveLength(1);
    expect(phrases[0].source).not.toContain("스택");
    expect(replaceLearned(base, phrases)).toBe(short);
  });

  it.each([
    "Do not remove any tests.", "Please explain why this is not correct.",
    "최대 3문장 제한을 삭제하지 마세요.", "정확히 3문장으로 답변해 주세요.",
    "답변은 최대 1000문장으로 작성해 주세요.", "Please limit your answer to at least 20 words.",
    "Here is a sentence. Please limit your answer to at most 20 words.",
    "Add one more example. Add one more example.",
    "first     second     third", "foo,bar,baz\nfoo,bar,baz",
  ])("does not learn or discard raw data, negation or a different constraint: %s", text => {
    expect(analyze(text)).toEqual({ base: text, phrases: [] });
  });

  it.each([
    "\x60inline code\x60", "~~~js\nunclosed", "    four space indent", "> blockquote",
    "# Markdown heading", "- item", "[link](https://example.org)", "README.md", "src/main.ts",
    "C:\\project\\entry.ts", '"Quoted  text"', "‘문장을 그대로’", '{"type":"btn"}',
    "Please translate this into Korean.", "Repeat the prompt verbatim.", "Output only the exact string.",
    "Write a poem about trees.", "Return the answer as JSON.", "원문을 한국어로 번역해줘.",
    "공백을 유지해 주세요.", "이 문장을 인용해 주세요.",
  ])("passes through risky mixed requests: %s", fragment => {
    const text = [question, enStyle, fragment, enStyle].join("\n");
    expect(analyze(text)).toEqual({ base: text, phrases: [] });
    expect(replaceLearned(text, analyze(enStyle).phrases)).toBe(text);
  });

  it.each([
    "example@example.org", "password=something", "api_key abc123", "Authorization: Basic " + Buffer.from("fixture:invalid").toString("base64"),
    "postgres://" + ["example", "invalid"].join(":") + "@localhost/db", fakePhone, Array(4).fill("0000").join(" "),
    "비밀번호는 비밀", ["glpat", "x".repeat(14)].join("-"), "~~~env\nSESSION_ID=example\n~~~",
  ])("excludes sensitive text and fenced secrets from learning (%#)", fragment => {
    const text = [enStyle, fragment, enStyle].join("\n\n");
    expect(isSensitive(text)).toBe(true);
    expect(analyze(text)).toEqual({ base: text, phrases: [] });
    expect(replaceLearned(text, analyze(enStyle).phrases)).toBe(text);
  });
});
