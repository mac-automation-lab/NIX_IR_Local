import { describe, expect, it } from "vitest";
import { TODO } from "../benchmark/fixtures.js";
import { route } from "../converter/route.js";
import { DEFAULT_POLICY, type IR } from "../converter/validate.js";

describe("routing development requests", () => {
  it.each([
    ["Todo 조회 개수를 20개에서 10개로 바꿔줘", "listTodos", { lim: 10 }],
    ["listTodos 조회 한도를 5건으로 설정해 주세요.", "listTodos", { lim: 5 }],
    ["Change the Todo query limit from 20 to 12", "listTodos", { lim: 12 }],
    ["조회 개수 20개 → 10개", "listTodos", { lim: 10 }],
    ["Change limit from 20 to 15", "listTodos", { lim: 15 }],
    ["Todo 목록 정렬을 최신순에서 오래된 순으로 바꿔줘", "listTodos", { ord: { created: "asc" } }],
    ["최신순으로 정렬해줘", "listTodos", { ord: { created: "desc" } }],
    ["정렬 방향을 오름차순으로 변경", "listTodos", { ord: { created: "asc" } }],
    ["Add 버튼을 ‘등록’으로 바꿔줘", "submit", { l: "등록" }],
    ["버튼 라벨을 'Add'에서 '저장'으로 수정해줘", "submit", { l: "저장" }],
    ["입력창 안내 문구를 “새 할 일”로 변경해줘", "new", { p: "새 할 일" }],
    ['Set input placeholder to "Do this"', "new", { p: "Do this" }],
    ["new 입력창의 플레이스홀더를 '  변경하고 저장  '으로 바꿔줘", "new", { p: "  변경하고 저장  " }],
  ] as const)("fully resolves %s", (request, target, set) => {
    expect(route(request, TODO)).toEqual({ kind: "local", changes: [{ target, set }] });
  });

  it("keeps the action-like button text literal", () => {
    const doc: IR = { ui: { t: "btn", id: "save", l: "저장" } };
    expect(route("저장 버튼을 ‘등록’으로 바꿔줘", doc)).toEqual({
      kind: "local", changes: [{ target: "save", set: { l: "등록" } }],
    });
    expect(doc.ui?.l).toBe("저장");
  });

  it.each([
    "저장해줘",
    "주문 조회 개수를 5개로 바꿔줘",
    "조회 개수를 30개에서 10개로 변경",
    "조회 개수를 30개에서 절반으로 변경",
    "정렬을 오래된 순에서 최신순으로 바꿔줘",
    "없는 버튼을 ‘등록’으로 바꿔줘",
    "입력창 안내 문구를 ‘Old’에서 ‘New’로 변경해줘",
    "조회 개수를 5개로 바꾸고 버튼을 ‘완료’로 바꿔줘",
    "버튼을 삭제해줘",
  ])("asks instead of applying a partial or uncertain request for %s", request => {
    expect(route(request, TODO).kind).toBe("ask");
  });

  it("handles multiple retrievals by stable ID only when unambiguous", () => {
    const doc: IR = { be: [...TODO.be!, { ...TODO.be![0], id: "other" }] };
    expect(route("Todo 조회 개수를 10개로 변경", doc).kind).toBe("ask");
    expect(route("other 조회 개수를 10개로 변경", doc)).toEqual({
      kind: "local", changes: [{ target: "other", set: { lim: 10 } }],
    });
  });

  it("scopes explicit group requests to every GET limit, without changing other operations", () => {
    const doc: IR = { be: [...TODO.be!, { ...TODO.be![0], id: "other" }] };
    expect(route("모든 조회 개수를 작은 화면에 맞게 조절해줘", doc)).toEqual({
      kind: "model", scope: { listTodos: ["lim"], other: ["lim"] },
    });
    expect(route("모든 조회 API의 한도를 10개로 바꿔줘", doc)).toEqual({
      kind: "local", changes: [
        { target: "listTodos", set: { lim: 10 } },
        { target: "other", set: { lim: 10 } },
      ],
    });
  });

  it("withholds the whole group when one member is unidentified or stale", () => {
    const doc: IR = { be: [...TODO.be!, { tbl: "todos", op: "get", auth: true, lim: 40 }] };
    expect(route("모든 조회 개수를 작은 화면에 맞게 조절해줘", doc).kind).toBe("ask");
    expect(route("모든 조회 개수를 10개로 변경", doc).kind).toBe("ask");
    doc.be![2].id = "other";
    expect(route("모든 조회 개수를 20개에서 10개로 변경", doc).kind).toBe("ask");
  });

  it("does not infer a date field when the table has none", () => {
    const { fields, operations } = DEFAULT_POLICY.tables.todos;
    const policy = { ...DEFAULT_POLICY, tables: { todos: { fields, operations } } };
    expect(route("최신순으로 정렬해줘", TODO, policy).kind).toBe("ask");
  });

  it("narrows the model's response to the relevant target and field", () => {
    expect(route("Todo 조회 개수를 작은 화면에 어울리게 조절해줘", TODO)).toEqual({
      kind: "model", scope: { listTodos: ["lim"] },
    });
    expect(route("버튼 문구를 더 친근하게 바꿔줘", TODO)).toEqual({
      kind: "model", scope: { submit: ["l"] },
    });
    expect(route("Todo 화면에 입력창과 추가 버튼을 만들어줘")).toEqual({ kind: "model", scope: {} });
  });

  it("rejects empty and sensitive input before planning a model request", () => {
    expect(() => route("   ")).toThrow("INVALID_INPUT");
    expect(() => route("이메일 user@example.org 등록")).toThrow("SENSITIVE_INPUT");
  });
});
