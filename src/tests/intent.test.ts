import { describe, expect, it } from "vitest";
import { cleanText, intent } from "../auto/intent.js";
import { EDIT_TEXT, TODO } from "../benchmark/fixtures.js";
import { route } from "../converter/route.js";

describe("automatic pre-model intent", () => {
  it.each(["NIX-IR 현재 상태 보여줘", "nix-ir 상태를 보여주세요.", "NIX-IR 요약해줘"])(
    "reserves explicit summary commands for the bound project: %s", text => {
      expect(intent(text)).toBe("summary");
    },
  );

  it.each([
    EDIT_TEXT,
    "NIX-IR listTodos 조회 한도를 5건으로 설정해 주세요.",
    "모든 조회 API의 한도를 8개로 변경해줘",
    "Todo 목록 정렬을 최신순에서 오래된 순으로 바꿔줘",
    "최신순으로 정렬해줘.",
    "오래된순으로 정렬해줘",
    "Add 버튼의 라벨을 '등록'으로 바꿔줘",
    "버튼 라벨을 'Add'에서 ‘저장’으로 수정해줘",
    "입력창 안내 문구를 “새 할 일”로 변경해줘",
    'Set input placeholder to "Next task"',
    "Change the Todo query limit from 20 to 12",
  ])("identifies one deterministic edit and agrees with the router: %s", text => {
    expect(intent(text)).toBe("request");
    expect(route(cleanText(text), TODO).kind).toBe("local");
  });

  it("only removes the command prefix and preserves literal whitespace", () => {
    const text = "NIX-IR Add 버튼을 '  NIX-IR 변경하고 저장  '으로 바꿔줘";
    expect(intent(text)).toBe("request");
    expect(route(cleanText(text), TODO)).toEqual({
      kind: "local", changes: [{ target: "submit", set: { l: "  NIX-IR 변경하고 저장  " } }],
    });
  });

  it.each([
    ["Todo 조회 개수를 절반으로 줄여줘", "lim"],
    ["Todo 조회 개수를 절반으로 바꿔줘", "lim"],
    ["Todo 조회 조건을 완료된 항목만 보이게 바꿔줘", "w"],
    ["조회 필터를 미완료 할 일만 보이게 설정해줘", "w"],
  ])("restricts a relative edit to the intended field: %s", (text, field) => {
    expect(intent(text)).toBe("request");
    expect(route(cleanText(text), TODO)).toEqual({ kind: "model", scope: { listTodos: [field] } });
  });

  it("bounds processing for long whitespace runs near the request limit", () => {
    const gap = " ".repeat(8100);
    expect(intent("Todo 조회 개수를 20개에서" + gap + "10개로 바꿔줘")).toBe("request");
    expect(intent("조회 개수를 20개에서" + gap + "10개로 바꿔줘?")).toBeUndefined();
    expect(intent("버튼의" + gap + "기능은 무엇인가요?")).toBeUndefined();
    expect(intent("조회" + gap + "예시를 알려줘")).toBeUndefined();
    expect(intent("버튼 라벨을 " + "‘".repeat(8100) + "으로 바꿔줘")).toBeUndefined();
    expect(intent("조회" + " ".repeat(8192) + "개수를 10개로 바꿔줘")).toBeUndefined();
  }, 1000);

  it.each([
    "Todo 조회 개수를 작은 화면에 어울리게 조절해줘",
    "모든 조회 개수를 작은 화면에 맞게 조절해줘. 각 조회는 네 줄에 한 건씩 빈 칸 없이 채워줘.",
    "NIX-IR 버튼 문구를 더 친근하게 바꿔줘",
  ])("allows a single scoped model edit: %s", text => {
    expect(intent(text)).toBe("request");
    expect(route(cleanText(text), TODO).kind).toBe("model");
  });

  it.each([
    "", "현재 상태 보여줘", "git 상태 보여줘", "NIX-IR이 뭐야?", "NIX-IR 요약해줘?",
    "저장해줘", "Todo 화면에 목록과 버튼을 추가해줘", "조회 기능 테스트를 작성해줘",
    "Todo 조회 개수를 20개에서 10개로 바꿔줘?", "조회 개수를 어떻게 바꿔?",
    "조회 개수를 10개로 바꾸지 말아줘", "조회 개수를 10개로 바꾸고 정렬도 변경해줘",
    "조회 개수를 절반으로 줄여줘. 그리고 파일도 저장해줘",
    "조회 조건을 완료된 항목만 보이게 바꿔줘?",
    "모든 조회 개수를 작은 화면에 맞게 조절해줘. 다른 파일도 삭제해줘.",
    "NIX-IR " + EDIT_TEXT + ". 다시 원복해줘", EDIT_TEXT + "\n그리고 버튼도 바꿔줘",
    "Add 버튼의 라벨을 '등록'으로 바꾸고 ‘취소’ 버튼을 수정해줘",
    "Add 버튼의 라벨을 '등록'으로 바꿔줘. 계속해줘",
    "Add 버튼의 라벨을 '등록’으로 바꿔줘", "Add 버튼의 라벨을 \0으로 바꿔줘",
    "“" + EDIT_TEXT + "”", "‘" + EDIT_TEXT + "’를 영어로 번역해줘",
    "NIX-IR '" + EDIT_TEXT + "'", "> " + EDIT_TEXT, "\x60" + EDIT_TEXT + "\x60",
    'const example = "' + EDIT_TEXT + '";', "function setLimit(limit) { return limit }",
    "Explain how to change the query limit to 5", "Change query limit to 10 and then run tests",
    "NIX-IR 조회 개수 변경 요청을 어떻게 만드는지 알려줘",
  ])("passes through other requests, examples and quotations: %s", text => {
    expect(intent(text)).toBeUndefined();
  });
});
