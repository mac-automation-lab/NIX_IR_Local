import { describe, expect, it } from "vitest";
import { canFold } from "../optimize/logs.js";

describe("Korean save requests", () => {
  it.each([
    "이제 예약을 실제로 저장해 줘.",
    "이제 예약을 실제로 저장해 줘. 입력을 검증하고, 목록과 재접속 복원까지 구현해 줘.",
    "주문 정보를 DB에 저장해주세요. 경계값 테스트도 추가해 줘.",
    "화면을 수정해 줘. 장바구니를 로컬 스토리지에 저장해줘.",
  ])("allows application persistence in %s", prompt => {
    expect(canFold(prompt)).toBe(true);
  });

  it.each([
    "저장해", "저장해줘", "이제 실제로 저장해 줘.", "이걸 저장해 줘.", "데이터를 저장해 줘.",
    "파일을 실제로 저장해 줘.", "명령 출력을 저장해 줘.", "테스트 결과를 DB에 저장해 줘.",
    "로그와 예약을 실제로 저장해 줘.", "예약을 파일로 저장해 줘.", "로그에 예약을 저장해 줘.",
    "예약을 저장해 줘. 로그도 저장해 줘.", "저장해 줘. 예약을 저장해 줘.",
    "예약을 저장해 줘. 전체 코드도 보여 줘.", "예약을 저장해 줘. 원문 그대로 출력해.",
    "예약을 저장해 줘. Show full output.", "예약을 저장해 줘. password=private",
  ])("keeps ambiguous, raw and sensitive requests protected in %s", prompt => {
    expect(canFold(prompt)).toBe(false);
  });
});
