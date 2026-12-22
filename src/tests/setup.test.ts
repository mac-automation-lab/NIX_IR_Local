import { describe, expect, it } from "vitest";
import { setup } from "../auto/setup.js";
import { IRFailure } from "../schema/safety.js";

describe("explicit NIX-IR project setup", () => {
  it("identifies a single existing project without changing its slug", () => {
    expect(setup("  nix-ir  연결   Todo_demo-2  ")).toEqual({ kind: "link", project: "Todo_demo-2" });
  });

  it("keeps literal text and spacing in a creation request", () => {
    const request = "‘예시를  볼까요?’ 버튼과 할 일 목록을 만들어줘.";
    expect(setup("NIX-IR 생성 " + request)).toEqual({ kind: "create", request });
    expect(setup("NIX-IR 생성 Todo 목록 UI와 조회 API")).toEqual({
      kind: "create", request: "Todo 목록 UI와 조회 API",
    });
  });

  it("accepts compact IR without filling in omitted fields", () => {
    const input = { ui: { t: "txt", v: "예시?" }, be: [{ op: "get", tbl: "todos", lim: 10 }] };
    expect(setup("NIX-IR 가져오기 " + JSON.stringify(input))).toEqual({ kind: "import", input });
  });

  it.each([
    "", "연결 demo", "이 프로젝트에 NIX-IR 연결 demo", "NIX-IR 현재 상태 보여줘",
    "NIX-IR 생성해줘", "NIX-IR 가져오기를 설명해줘", "NIX-IR 연결된 프로젝트",
    "‘NIX-IR 연결 demo’", "> NIX-IR 연결 demo", "\x60NIX-IR 생성 Todo\x60",
    "NIX-IR 생성 'Todo 화면을 만들어줘'", "NIX-IR 연결 demo?", "NIX-IR 생성 어떻게 하나요",
    "NIX-IR 가져오기 예제 좀 보여줘", "NIX-IR 생성 방법 알려줘", "NIX-IR 연결 사용법",
    "NIX-IR 생성 Todo UI를 만들 수 있나요?", "NIX-IR 가져오기 {\"ui\":{\"t\":\"txt\"}} 예시",
    "NIX-IR 생성 간단한 앱도 만들 수 있어", "NIX-IR 연결 <slug>", "NIX-IR 생성 <개발 요청>",
    "NIX-IR 연결 demo\n다른 명령", "NIX-IR 생성 UI\r\nNIX-IR 연결 demo",
    "NIX-IR 가져오기 {\u2028\"ui\":{\"t\":\"txt\"}}", "NIX-IR 연결 demo\n",
  ])("leaves non-command prompts untouched: %s", text => {
    expect(setup(text)).toBeUndefined();
  });

  it.each([
    ["연결", "INVALID_SETUP"],
    ["생성   ", "INVALID_SETUP"],
    ["가져오기", "INVALID_SETUP"],
    ["연결 ../outside", "INVALID_PROJECT"],
    ["연결 first second", "INVALID_PROJECT"],
    ["연결 " + "a".repeat(65), "INVALID_PROJECT"],
    ["생성 " + "a".repeat(8193), "INPUT_LIMIT"],
    ["생성 {}", "INVALID_SETUP"],
    ["가져오기 {bad json", "INVALID_JSON"],
    ["가져오기 []", "INVALID_IR"],
    ["가져오기 {}", "INVALID_IR"],
    ['가져오기 {"ui":{"t":"txt","onclick":"demo"}}', "INVALID_IR"],
    ['가져오기 {"ui":{"t":"txt","__proto__":{}}}', "UNSAFE_KEY"],
    ["생성 user@example.test 주소를 표시해줘", "SENSITIVE_INPUT"],
    ['가져오기 {"ui":{"t":"txt","v":"user\\u0040example.test"}}', "SENSITIVE_INPUT"],
  ])("rejects invalid commands with a safe error (%#)", (body, code) => {
    const run = () => setup("NIX-IR " + body);
    expect(run).toThrow(IRFailure);
    expect(run).toThrow(code);
  });

  it("does not include raw malformed JSON in the returned error", () => {
    const privateValue = "private-value-to-suppress";
    try {
      setup("NIX-IR 가져오기 {" + privateValue);
      expect.fail("Expected malformed JSON to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(IRFailure);
      expect(String(error)).not.toContain(privateValue);
      expect(JSON.stringify(error)).not.toContain(privateValue);
    }
  });
});
