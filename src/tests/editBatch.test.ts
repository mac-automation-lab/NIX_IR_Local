import { describe, expect, it } from "vitest";
import { editBatch } from "../optimize/editBatch.js";

describe("native edit and verification ordering", () => {
  const request = "src/math.ts의 totalPrice() 고쳐줘. pnpm exec vitest run tests/math.test.ts 실행해줘";
  it.each([request, "Fix parser.ts function parseData and run pnpm test",
    "parser.ts의 parseData() 수정하고 pnpm typecheck 및 pnpm test 실행해줘"])("orders the native steps for %s", text => {
    const hint = editBatch(text)!;
    expect(hint).toContain("functions.exec");
    expect(hint).toMatch(/Await.*tools\.apply_patch.*On success.*tools\.exec_command.*wait/);
    expect(hint).not.toMatch(/pnpm|tests\/|math|parseData|shell/);
  });
  it.each(["", "pnpm test 실행", "fix function totalPrice", "fix parser.ts run pnpm build",
    "fix parser.ts run pnpm test; echo untrusted", "fix parser.ts run pnpm test --watch",
    "fix parser.ts run pnpm test and pnpm other", "fix parser.ts run pnpm exec vitest run ../test/a.test.ts",
    "fix parser.ts run pnpm exec vitest run .env.test.ts",request+" 실행하지 마세요",request+" 먼저 확인",
    request+" 따로 실행",request+" 취소",request+" 승인 후 실행", request+" | cat",request+" without edits",
    request+" plan only",request+" step before checks",request+" "+ "x".repeat(1700)])("declines unsupported request %#", text => {
    expect(editBatch(text)).toBeUndefined();
  });
});

it("keeps a unique nearby member name without values, shadowed uses or method bodies",async()=>{
  const { contracts } = await import("../optimize/contracts.js");
  const sample=(next:string,param="x") => 'function run() {\n const state = init();\n const read = ('+param+':string) => link(state, x);\n '+next+'\n}';
  const details=(source:string,compact=true)=>contracts("src/main.ts",source,"read",["read"],undefined,undefined,compact);
  const allowed=sample('const info = inspect(state.root, "hidden");');
  expect(await details(allowed)).toEqual(["adjacent state.root"]);
  for (const source of [sample("inspect(state.root,state.home);"),sample("const other = (state:any) => state.root;"),
    sample("inspect(state.root);","state"),sample("inspect(another.root);")])
    expect(await details(source)).toEqual([]);
  expect(await details(allowed,false)).toEqual([]);
});

it("uses the same sequencing without forwarding user text if a target cannot be attached",async()=>{
  const { developmentHint } = await import("../optimize/handoff.js");
  const prompt="Fix billing error and run pnpm typecheck";
  const plan=developmentHint(prompt)!;
  expect(plan).toContain("Batch targeted search");
  expect(plan).toContain("Stop on failure");
  expect(plan).not.toMatch(/billing|pnpm|typecheck/);
  expect(developmentHint(prompt+" separately")).toBeUndefined();
});
