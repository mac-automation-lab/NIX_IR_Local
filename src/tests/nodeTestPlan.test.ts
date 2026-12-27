import { expect, it } from "vitest";
import { nodeTestPlan, nodeAdvice, uiCheck } from "../optimize/editBatch.js";
import { countTokens } from "../benchmark/tokens.js";

it("keeps plain Node checks in the parent and out of the hook", () => {
  const hint = nodeTestPlan("Edit src/a.js, add tests and run node --test.");
  expect(hint).toContain("on success");
  expect(hint).not.toMatch(/src\/a|node --test/);
  expect(countTokens(hint!)).toBeLessThanOrEqual(24);
  for (const text of ["입력과 확인 단계를 구현하고 node --test로 확인해 줘.",
    "주문 취소를 완성해 주고 node --test를 실행해 줘.", "옵션 변경 후 node --test와 문법 확인 부탁해."])
    expect(nodeTestPlan(text)).toEqual(hint);
});
it.each(["run node --test","fix it and run node --test --watch","modify and run node --test; echo ok",
  "fix separately then run node --test", "수정 후 node --test를 실행하지 마세요.",
  "수정 후 node --test 실행은 보류", "node --test 실행 전 승인 후 수정", "수정 후 node --test 실행 방법?",
  "수정 후 node --test 실행하지 않아도 돼.", "Fix and run node --test twice, node --test.",
  "fix and run node --test /tmp/tool","수정 후 node --test를 실행 말고 설명해줘"])
  ("does not widen the scope of %s", text => expect(nodeTestPlan(text)).toBeUndefined());

it("distinguishes blocked business operations from a command veto", () => {
  expect(nodeTestPlan("중복 결제 금지를 검증해 줘. 테스트 추가하고 node --test로 확인해 줘.")).toBeTruthy();
  for (const stop of ["검사 금지", "실행 금지", "원격 실행 금지", "실행하지 마세요"])
    expect(nodeTestPlan("중복 결제 금지를 검증해 줘. "+stop+". 수정하고 node --test로 확인해 줘.")).toBeUndefined();
});

it("minimizes the diff and report without discarding explicit detail requests",()=>{
  const prompt="기능 변경, 경계 테스트를 추가하고 node --test로 확인해 줘. 요약해 줘.";
  const plan=nodeTestPlan(prompt)!;
  expect(plan).toContain("minimal native diff");
  const hint=nodeAdvice(prompt,plan,true);
  expect(hint).toContain("minimal patch");
  expect(hint).toMatch(/parameterize/i);
  expect(hint).toContain("counts and issues");
  expect(hint).not.toContain("browser");
  for(const detail of ["상세 설명 필요","로그 그대로","출력 전체","full logs","explain failures"])
    expect(nodeAdvice(prompt+" "+detail,plan,true)).not.toContain("counts and issues");
  expect(countTokens(hint)).toBeLessThanOrEqual(24);
});
it("chooses one reuse hint and never adds a UI probe to a layout-only edit",()=>{
  const prompt="반응형 화면을 구현하고 테스트를 만들어 줘. node --test 실행 후 짧게 알려 줘.";
  const plan=nodeTestPlan(prompt)!;
  const first=nodeAdvice(prompt,plan,false);
  expect(first).toContain("Share markup and styles");
  expect(first).not.toMatch(/Parameterize|Probe|browser/);
  const next=nodeAdvice(prompt,plan,true);
  expect(next).toMatch(/Reuse visible edits.*on success.*Parameterize/);
  expect(next).not.toContain("Share markup");
  expect(countTokens(first)).toBeLessThanOrEqual(28);
  expect(countTokens(next)).toBeLessThan(countTokens(first));
});
it("keeps all static hint combinations within the small plan budget",()=>{
  const plan=nodeTestPlan("수정하고 node --test로 확인")!;
  for(const followup of [false,true]) for(const browser of ["unknown","no-local","playwright","puppeteer"] as const){
    for(const text of ["화면 변경","테스트 추가","모바일 화면 점검","fix tests"]){
      const hint=nodeAdvice(text+" 간단히",plan,followup,browser);
      expect(hint).toContain("on success");
      expect(countTokens(hint)).toBeLessThanOrEqual(40);
      expect(hint.includes("Report unverified UI")).toBe(uiCheck(text));
    }
  }
});
it("reduces capability search to a status and makes unverified checks visible",()=>{
  expect(uiCheck("화면에 표를 추가")).toBe(false);
  expect(uiCheck("키보드와 모바일 화면도 점검해 줘.")).toBe(true);
  for(const t of ["unknown","playwright","puppeteer","no-local"] as const){
    const prompt="화면 수정하고 브라우저 점검 후 node --test로 확인해 줘.";
    const hint=nodeAdvice(prompt,nodeTestPlan(prompt)!,true,t);
    expect(hint).toMatch(/Probe once.*availability only.*unverified UI/);
    expect(hint).not.toMatch(/install|npm|node --test|\//u);
    expect(countTokens(hint)).toBeLessThan(48);
  }
});
