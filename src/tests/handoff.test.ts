import { expect, it } from "vitest";
import { handoff, reviewHint } from "../optimize/handoff.js";

const task = {scope:"working", files:["README.md","src/item.ts","src/item.ts"], checks:["privacy","tests"]};
it("builds a bounded fresh-thread brief from a strict list of fields", () => {
  const payload = handoff(task);
  expect(payload.fork_turns).toBe("none");
  expect(payload.message.match(/src\/item\.ts/g)).toHaveLength(1);
  expect(payload.message).toContain("Read-only");
  for (const file of ["../private", ".env", "test/.keys", "/tmp/file.txt", "test | sh", "id.pem", "data.log"]) {
    expect(()=>handoff({...task,files:[file]})).toThrow();
  }
  expect(()=>handoff({...task,transcript:"private"})).toThrow();
  expect(()=>handoff({...task,checks:["push"]})).toThrow();
});
it("never delegates by itself, honors explicit history/agent choices", () => {
  expect(reviewHint("독립 검토해줘")).toContain("if delegating");
  expect(reviewHint("push both repos to main")).toContain("scope");
  expect(reviewHint("간단한 질문")).toBeUndefined();
  expect(reviewHint("GitHub에 올리고 에이전트 사용 금지")).toBeUndefined();
  expect(reviewHint("review git diff and share the conversation")).toBeUndefined();
});

it("leaves cache and fork selection with the host for implicit hints",()=>{
  for(const prompt of ["GitHub main에 올려줘","독립 검토해줘","independent review"]) {
    const hint=reviewHint(prompt);
    expect(hint).toMatch(/scope/i);
    expect(hint).not.toMatch(/fork_turns|inherit|share history/i);
  }
  expect(reviewHint("independent review fork_turns=none")).toBeUndefined();
  expect(handoff(task).fork_turns).toBe("none");
});
