import { describe, expect, it } from "vitest";
import { editBatch } from "../optimize/editBatch.js";

describe("native edit and verification ordering", () => {
  const request = "src/math.ts의 totalPrice() 고쳐줘. pnpm exec vitest run tests/math.test.ts 실행해줘";
  it.each([request, "Fix parser.ts function parseData and run pnpm test",
    "parser.ts의 parseData() 수정하고 pnpm typecheck 및 pnpm test 실행해줘"])("orders the native steps for %s", text => {
    const hint = editBatch(text)!;
    expect(hint).toContain("functions.exec");
    expect(hint).toMatch(/Await native patch\. On success await checks verbatim in SAME call\. Print pass counts or failures\. Stop on failure\./);
    expect(hint).not.toMatch(/pnpm|tests\/|math|parseData|shell/);
  });
  it("narrows fallback searches without echoing a tag, path or command", () => {
    const tagged = "item_missing 오류를 수정하고 pnpm exec vitest run tests/cart.test.ts 실행해줘";
    const hint = editBatch(tagged, "search")!;
    expect(hint).toContain("exact error tag");
    expect(hint).toContain("two context lines");
    expect(hint).not.toMatch(/item_missing|tests|cart|pnpm/);
    expect(editBatch(tagged)).not.toContain("Search");
    expect(editBatch(tagged + " 승인 후 실행", "search")).toBeUndefined();
  });
  it("only asks for a status and a value guard when both are requested", () => {
    for (const prefix of ["값이 있을 때만 ", "승인된 경우에만 "]) {
      expect(editBatch(prefix + request)).toContain("Preserve requested conditions.");
    }
    expect(editBatch("승인된 주문에 값이 있을 때만 " + request)).toContain("Guard status AND presence.");
  });
  it("limits the reuse suggestion to supplied code while keeping conditional execution", () => {
    expect(editBatch(request)).not.toContain("Skip redundant reads.");
    expect(editBatch(request, "search")).not.toContain("Skip redundant reads.");
    const hint = editBatch(request, "source")!;
    expect(hint).toContain("Skip redundant reads.");
    expect(hint).toMatch(/One functions.exec if ready.*Await native patch.*On success await checks verbatim.*Stop on failure/);
    expect(editBatch(request+" 승인 후 실행", "source")).toBeUndefined();
  });
  it("offers counts for clean checks only with an explicit request for brevity", () => {
    const brief = request + " 결과를 간단히 알려줘";
    const hint = editBatch(brief)!;
    expect(hint).toContain("No pipes. JS prints ONLY counts or issues.");
    expect(hint).toMatch(/On success await checks verbatim.*Stop on failure/);
    for (const detail of ["전체", "원문", "로그", "상세히", "verbatim", "full logs"]) {
      expect(editBatch(brief + " " + detail)).not.toContain("ONLY counts");
    }
    expect(editBatch(request)).not.toContain("ONLY counts");
    expect(editBatch(brief + " 승인 후 실행")).toBeUndefined();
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

it("includes only a referenced adjacent optional flag with a missing field", async()=>{
  const { contracts } = await import("../optimize/contracts.js");
  const details = (decl: string, member="pending") => contracts("orders.ts",
    "const schema = z.object({ rows: z.array(z.object({ id: count, "+decl+" description: text.optional() })) });"+
    "function detail(state: Data) { const row = state.rows.find(x => x.id); return [row.id, row."+member+"]; }",
    "detail",["detail","productDescription"],undefined,undefined,true);
  expect(await details("pending: z.boolean().optional(),")).toContain("row{pending?:boolean,description?:text,…}");
  for (const decl of ["pending: z.string().optional(),", "hidden: z.boolean().optional(),",
    "pending: z.boolean().optional(), tag: z.custom(),"]) {
    expect(await details(decl)).toContain("row{description?:text,…}");
  }
});

it("batches checks to completion without adding a second tool request or an unrequested guard", async () => {
  const { countTokens } = await import("../benchmark/tokens.js");
  const text = "src/cart.ts의 cartTotal() 수정하고 pnpm test 실행해줘";
  const plain = editBatch(text)!;
  expect(plain).toContain("One functions.exec if ready:");
  expect(plain).not.toContain("status");
  const guarded = editBatch("승인된 요청에서 값이 있을 때만 " + text)!;
  expect(guarded).toContain("Guard status AND presence.");
  for (const hint of [plain, guarded, editBatch(text, "search")!]) {
    expect(countTokens(hint)).toBeLessThanOrEqual(45);
    expect(hint).not.toContain("cartTotal");
    expect(hint).toContain("in SAME call. Print pass counts or failures.");
    expect(hint).toMatch(/Await native patch.*On success await checks verbatim.*Stop on failure/);
  }
});
