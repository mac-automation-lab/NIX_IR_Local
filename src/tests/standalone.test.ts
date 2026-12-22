import { fakeApiKey } from "./sensitive-fixtures.js";
import { describe, expect, it } from "vitest";
import { standalone } from "../compress/standalone.js";

const question = "혹시 가능하시다면 HTTP와 HTTPS의 차이를 간략하게 설명해 주세요.";
const explanation = "혹시 가능하시다면 아래 함수의 반환값을 설명해 주세요.";
const code = "\x60\x60\x60js\nfunction answer() { return 6 * 7; }\n\x60\x60\x60";
const koStyle = "답변을 작성할 때는 핵심 내용을 중심으로 간결하고 이해하기 쉽게 설명해 주세요.";
const enStyle = "Please keep your answer concise and easy to understand, focusing on the main points.";

describe("isolated question routing", () => {
  it.each([
    question,
    "혹시 가능하시다면 삼각형의 세 내각의 합이 몇 도인지 설명해 주세요.",
    "스택과 큐의 차이를 설명해줘",
    "혹시 가능하시다면 이진 탐색의 동작 원리를 설명해 주세요.",
    "알고리즘이 뭐야?",
    "Could you please explain the design of a binary search tree?",
    "What is an algorithm?",
    "광합성이 뭐야?",
    "6 * 7은 얼마야?",
    "What is 6 * 7?",
    "What is a binary tree?",
    "Why is the sky blue?",
    "Could you please compare HTTP and HTTPS?",
    "What is the difference between X and Y?",
    "가능하면 중력의 원리를 설명해 주세요. 핵심만 짧게 설명해 줘.",
    "한국어로 답해줘.\n광합성이 뭐야?\n초보자도 이해하기 쉽게 설명해 주세요.",
    "What is a triangle?\nPlease respond in plain English.",
    "답변은 최대 3문장으로 작성해 주세요.\n\n" + question,
    "Explain gravity. Please limit your answer to at most 20 words.",
    "Explain gravity. Please limit your answer to at most 2 sentences.",
    "Please limit your answer to at most 100 lines.\nExplain gravity.",
    [koStyle, question, koStyle, "답변은 한국어로 작성해 주세요."].join("\n\n"),
    [enStyle, "Explain photosynthesis.", enStyle, "Please provide your answer in Korean."].join(" "),
  ])("accepts a complete standalone question (%#)", text => {
    expect(standalone(text)).toBe("chat");
  });

  it.each([
    [explanation, code],
    [explanation, code.replace("6 * 7", "Math.max(6, 7)")],
    [explanation, code.replace("6 * 7", "[6, 7].map(x => x * x)")],
    [explanation, code.replace("function answer", "function double(x) { return 2*x; }\nfunction answer").replace("6 * 7", "double(21)")],
    [explanation, code.replace("js\nfunction answer() { return 6 * 7; }", "py\ndef total(xs):\n    return sum(xs)")],
    [koStyle, koStyle, explanation, code, "답변은 한국어로 작성해 주세요."],
    ["Could you please explain what this function returns?", code, enStyle, enStyle],
    [code, "What does this code do?", "Please provide your answer in Korean."],
    ["이 함수의 반환값은 뭐야?", code],
    ["아래 코드가 무엇을 하는지 설명해줘.", code, "초보자도 쉽게 이해할 수 있도록 설명해 주세요."],
    ["How does this code work?", code, "Please explain this in simple terms that a beginner can understand."],
  ])("recognizes one included sample (%#)", (...parts) => {
    expect(standalone(parts.join("\r\n\r\n"))).toBe("code");
  });

  it.each([
    "", "그럼?", "왜?", "간단하게 다시 설명해줘", "이전에 말한 내용을 설명해 주세요.",
    "이 차이를 설명해줘", "우리 회사의 인증 방식을 설명해 주세요.", "첨부한 문서를 설명해 주세요.",
    "이 프로젝트의 API를 설명해줘.", "src/app.ts를 읽고 설명해 줘", "현재 날씨를 알려줘.",
    "HTTP를 검색해서 출처와 함께 알려줘", "HTTP를 설명하고 저장해 줘", "원문 그대로 번역해 주세요.",
    "/status", "git status", "What is this?", "Compare the previous two options.",
    "Explain it briefly", "Describe the project", "Explain the attached document.",
    "What is the weather today?", "What is the latest Python version?",
    "Compare the two.", "What is the difference?", "이유를 설명해줘.", "2026-12-22",
    "혹시 가능하시다면 두 번째 방법을 설명해 주세요.", "두번째 방법의 장단점을 설명해줘",
    "혹시 가능하시다면 관련 내용을 설명해 주세요.", "혹시 가능하시다면 원인을 자세히 설명해 주세요.",
    "혹시 가능하시다면 동작 원리를 설명해 주세요.", "설계 의도를 설명해 주세요.", "제2단계를 설명해줘",
    "Could you please explain the second option.", "Could you please explain step two.",
    "Could you please explain the implementation.", "Describe the approach in detail.",
    "How does the system work?", "Explain option 3.",
    "이건 뭐야?", "그걸 설명해줘.", "한국어로 설명해줘", "자세히 설명해주세요", "NIX-IR 상태를 알려줘",
    "주식 투자가 뭔가요?", "두통 약을 설명해 주세요.", "최신 보안 취약점을 설명해 주세요.",
    "What is the current interest rate?", "What are the symptoms of diabetes?",
    "Explain how to secure a database.", "Explain how to use these credentials.",
    "Explain gravity. Please limit your answer to at most 1050 words.",
    "What is my API key?", "Please explain HTTP and write a tutorial.", "Translate hello into Korean.",
    "What is HTTP? Also explain HTTPS.", "Calculate the cost of these files.",
    koStyle, enStyle, explanation, "What does this function return?", code,
    [question, "README를 수정해줘"].join("\n"),
    [explanation, code, code].join("\n"),
    [explanation, code.slice(0, -3)].join("\n"),
    ["Run this function and explain what it returns", code].join("\n"),
    ["Explain this code", code, "Now fix it."].join("\n"),
    ["Explain this code", code.replace("js\n", "sh\n")].join("\n"),
    ["Explain this code", code.replace("6 * 7", "fetch(url)")].join("\n"),
    ...["lookup(config)", "getAccountBalance()", "store.getAccount()", "조회(주소)"].map(call =>
      [explanation, code.replace("6 * 7", call)].join("\n")),
    ["Explain this code", code.replace("6 * 7", JSON.stringify(fakeApiKey))].join("\n"),
  ])("leaves context, side effects and unsupported requests with the host (%#)", text => {
    expect(standalone(text)).toBeUndefined();
  });
});
