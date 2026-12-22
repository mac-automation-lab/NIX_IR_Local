import { fakePhone } from "./sensitive-fixtures.js";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAll, setComposer, setCompression } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { compose } from "../compress/composer.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nix-kr-")));
  await setAll(root,true);
  await setComposer(root,true);
  await setCompression(root,true);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const question = "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?";
const shorter = "그럼 아까 말한 두 방법 중 뭐가 나을까?";
const pass = { kind: "pass", forwarded: false };
const preview = (text: string) => compose(root, "", text, true);
const fence = "\x60\x60\x60";

describe("everyday Korean conversation in the original thread", () => {
  it.each([
    [question, shorter],
    ["그러면 혹시 가능하다면 두 번째 후보만 다시 검토해 주시기 바랍니다.",
      "그럼 가능하면 두 번째 후보만 다시 검토해줘."],
    ["혹시 가능하다면 지금 내가 보내는 이 질문도 실제로 압축돼서 전송된 거야?",
      "가능하면 이번 내 질문도 실제로 압축 전송됐어?"],
    ["궁금한 게 있는데, 아까 얘기했던 두 가지 선택지 중에서 어떤 게 더 좋을까?",
      "아까 말한 두 선택지 중 뭐가 나을까?"],
    ["이거 다른 노트북에서도 똑같이 사용할 수 있는 거야?",
      "이거 다른 노트북에서도 똑같이 사용 가능해?"],
    ["혹시 가능하다면 토요일 말고 다음 주 일요일에 갈 수 있는 곳만 3개 추천해 주세요.",
      "가능하면 토요일 말고 다음 주 일요일에 갈 수 있는 곳만 3개 추천해줘."],
    ["혹시 가능하다면 삭제하지 말고 10개 미만인 항목만 확인해 주세요.",
      "가능하면 삭제하지 말고 10개 미만인 항목만 확인해줘."],
    ["혹시 가능하다면 프로젝트 V1.5 대신 V2.0만 설치해 주세요.",
      "가능하면 프로젝트 V1.5 대신 V2.0만 설치해줘."],
    ["혹시 가능하시다면 서울에서 3시간 안에 갈 수 있는 여행지를 추천해 주세요.",
      "가능하면 서울에서 3시간 안에 갈 수 있는 여행지를 추천해줘."],
    ["내일 비가 오면 야외 일정은 빼고 실내에서 할 수 있는 것만 추천해 줘.",
      "내일 비가 오면 야외 일정은 빼고 실내에서 가능한 것만 추천해 줘."],
  ])("preserves intent and reduces the measured input (%#)", async (text, expected) => {
    expect(await preview(text)).toEqual({
      kind: "inline", before: countTokens(text), after: countTokens(expected), text: expected, learned: 0,
    });
    expect(countTokens(expected)).toBeLessThan(countTokens(text));
    expect(await preview(expected)).toEqual(pass);
    expect(await readdir(root)).toEqual([".bindings"]);
  });

  it.each([
    ["혹시 가능하다면 2분 후에만 알림이 자동으로 실행되게 설정해줘.", ["가능하면", "2분 후에만", "알림", "자동", "설정해줘"]],
    ["혹시 가능하다면 문서가 자동으로 저장되지 않게 설정해 주세요.", ["가능하면", "문서", "자동", "저장되지 않게"]],
    ["지난번에 제안한 방식대로 사진도 자동으로 저장되게 할 방법은 없음?", ["지난번", "제안", "사진도", "자동", "저장", "없음?"]],
    ["매번 사용할 때마다 자동으로 사용되게는 못하나", ["사용할 때마다", "자동", "못하나"]],
    ["자동으로 사용자 목록을 정리해 주시기 바랍니다.", ["자동으로 사용자 목록을", "정리해줘"]],
    ["자동으로 저장소를 정리해 주시기 바랍니다.", ["자동으로 저장소를", "정리해줘"]],
    ["자동으로 실행 파일을 분석해 주시기 바랍니다.", ["자동으로 실행 파일을", "분석해줘"]],
    ["설명할 때 네 가지 조건을 전부 적용해 주시기 바랍니다.", ["네 가지 조건을 전부", "적용해줘"]],
    ["제가 회의 진행하면 회의록을 정리해 주시기 바랍니다.", ["제가 회의 진행하면", "회의록을", "정리해줘"]],
    ["그럼 아까 지정한 폴더에만 저장해줘. " + question, ["아까 지정한 폴더에만 저장해줘.", shorter]],
  ] as const)("retains conditions, referents, polarity and ordering (%#)", async (input, words) => {
    const result = await preview(input);
    if (result.kind !== "inline") throw Error("Expected a shorter message");
    let offset = 0;
    for (const word of words) {
      const found = result.text.indexOf(word, offset);
      expect(found).toBeGreaterThanOrEqual(offset);
      offset = found + word.length;
    }
    expect(result.after).toBeLessThan(result.before);
  });

  it("never rewrites matching words inside a code block or normalizes line breaks", async () => {
    const code = fence + "ts\r\nconst example = '" + question + "';  \r\n" + fence;
    const body = " \r\n\r\n" + code + "\r\n";
    expect(await preview(question + body)).toMatchObject({ kind: "inline", text: shorter + body });
  });

  it.each([
    "이 문장을 그대로 보여줘.", "문장 부호를 고쳐줘.", "앞 문장의 맞춤법을 알려 주세요.",
    "위의 내용을 영어로 번역해줘.", "이 문장의 줄 수를 알려줘.", "첫 문장을 세 번 반복해줘.",
    "이 문구를 버튼에 넣어줘.", "형태를 정확히 재현해줘.", "원문을 포함해줘.", "이 문장을 인용해줘.",
    "이 문장을 카톡으로 보내줘.", "위 메시지를 제목으로 저장해줘.", "몇 토큰인지 알려줘.", "토큰 수를 계산해줘.",
    "비밀번호 확인해줘.", "문의는 hello@example.com", fakePhone, "git push origin main",
    "  들여쓰기", "# 제목", "https://example.org", "'말 그대로'", "\x60source\x60", fence + "js",
  ])("leaves protected messages unchanged (%#)", async fragment => {
    expect(await preview(question + "\n" + fragment)).toEqual(pass);
  });

  it.each([
    "다른 곳에선 못 써?", "지금도 가능한가?", "내일은 어때?", "NIX-IR " + question,
    "궁금한 게 있는데, NIX-IR 생성 메인 화면?",
    "조회 개수를 5개로 바꿔줘", "이메일 알림을 끄지 마.", "그건 삭제해도 돼?",
    "로그인 화면은 아직 안 바뀐 거 아니야?", "오늘 진짜 힘든 일이 있었어.",
    "이거 안 사용할 수 있는 건가요?", "이거 안 적용할 수 있는 방법이 있나요?",
    "제 설명은 안 요약해 주실 수 있을까요?", "이거 못 사용할 수 있는 건가요?",
    "자동으로 사용자 목록을 정리해 주세요.", "자동으로 저장소를 정리해 주세요.",
    "자동으로 실행 파일을 분석해 주세요.", "설명할 때 네 가지 조건을 전부 적용해 주세요.",
    "제가 회의 진행하면 회의록을 정리해 주세요.",
  ])("skips unchanged, ambiguous or reserved inputs (%#)", async text => {
    expect(await preview(text)).toEqual(pass);
  });

  it("does not override the per-device switches", async () => {
    await setCompression(root,false);
    expect(await preview(question)).toEqual(pass);
    await setCompression(root,true);
    await setComposer(root,false);
    expect(await preview(question)).toEqual(pass);
  });
});
