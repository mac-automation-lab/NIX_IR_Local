import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  composerScope, disable, lookup, registerLabel, setAll, setComposer, setCompression,
} from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { pass } from "../compress/composer.js";
import { guardedCompose } from "../compress/guarded.js";
import { forget, learningStats } from "../compress/memory.js";
import { immutableCheck } from "../compress/protected.js";

let temp: string, root: string, key: string;
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "composer-dictionary-")));
  root = join(temp, "memory");
  await setAll(root, true);
  await setCompression(root, true);
  await setComposer(root, true);
  for (const label of ["alpha", "beta"]) {
    const dir = join(temp, label);
    await mkdir(join(dir, ".git"), { recursive: true });
    await registerLabel(root, (await lookup(root, dir))!, label);
  }
  key = (await composerScope(root, "alpha"))!;
});
afterEach(async () => { await rm(temp, { recursive: true, force: true }); });

const prompt = (topic: string) => topic + " 차이점이 뭔지 설명해줘";
const run = (text: string, label = "alpha", preview = false) => guardedCompose(root, label, text, preview);

describe("local phrase dictionary", () => {
  it("recognizes the same phrasing with new subjects, without storing them or learning across projects", async () => {
    const topic = "결제 요청의";
    const cold = topic + " 차이점을 설명해줘";
    const familiar = topic + " 차이를 설명해줘";
    await run(prompt("옵션 설정의"), "alpha", true);
    await run(prompt(topic), "");
    expect(await readdir(root)).toEqual([".bindings"]);
    expect(await run(prompt("검색 결과의") + ". " + prompt("목록의"))).toMatchObject({ kind: "inline" });
    expect(await run(prompt("설정 파일의"))).toMatchObject({ text: "설정 파일의 차이점을 설명해줘" });
    expect(await learningStats(root, key)).toEqual({ entries: 1, learned: 0 });
    expect(await run(prompt(topic), "alpha", true)).toMatchObject({ text: cold });
    expect(await run(prompt(topic))).toMatchObject({ text: familiar });
    expect(await learningStats(root, key)).toEqual({ entries: 1, learned: 1 });
    const dir = join(root, ".phrases");
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const state = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
    expect(state).toEqual({ c: { [Object.keys(state.c)[0]]: 3 }, e: [] });
    expect(Object.keys(state.c)[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(await run(prompt(topic), "alpha", true)).toMatchObject({ text: familiar });
    expect(await run(prompt(topic), "beta")).toMatchObject({ text: cold });
    expect(await run(prompt(topic), "unrecognized")).toMatchObject({ text: cold });
    await forget(root, key);
    expect(await run(prompt(topic), "alpha", true)).toMatchObject({ text: cold });
  });

  it("preserves constraints, protected bytes, order, questions and negations", async () => {
    const literals = 'src/a.ts:12 @파일명 #21 [해설](https://example.org) "모델 호출 횟수"';
    const original = "업데이트할때마다 권한이 필요해?\r\n" + literals +
      "\r\n설치는 하지 말고 조회·검증에서 모델 호출 횟수 줄이고 테스트까지 진행해줘";
    const expected = "업데이트마다 권한이 필요해?\r\n" + literals +
      "\r\n설치는 하지 말고 조회·검증에서 모델 호출 수 줄이고 테스트까지 해줘";
    expect(await run(original)).toMatchObject({
      text: expected, before: countTokens(original), after: countTokens(expected),
    });
    expect(immutableCheck(original, expected)).toBe(true);
    expect(countTokens(expected)).toBeLessThan(countTokens(original));
  });

  it("retains all targets, limits and timing, and never uses more tokens than the cold result", async () => {
    const msg = "기존 대화 문맥이랑 파일 수정 권한 유지하면서 " +
      "모델 호출 횟수 줄이고 v4.5 대비 20% 이상 줄어드는지 검증해서 공개랑 비공개 레포 main에 둘 다 올려둬";
    const a = await run(msg);
    await run(msg);
    const b = await run(msg);
    if (a.kind !== "inline" || b.kind !== "inline") throw Error("Expected compact requests");
    expect(b.text).toBe("기존 대화 문맥과 파일 수정권 유지하며 모델 호출 수 줄이고 v4.5 대비 20% 이상 감소 여부 검증 후 공개와 비공개 레포 main에 모두 올려");
    expect(b.after).toBeLessThan(a.after);
    expect(a.after).toBeLessThan(countTokens(msg));
  });

  it.each(["원문을 그대로 출력해줘", "다음 문장을 번역해줘", "hello@example.org",
    "  들여쓰기", "~~~~ts\n미완성", "들어간\ufffc첨부", "선택\u200b"])(
    "does not learn from a message vetoed on a later line (%#)", async tail => {
      expect(await run(prompt("제품의") + "\n" + tail)).toEqual(pass);
      expect(await readdir(root)).toEqual([".bindings"]);
    });

  it("does not learn a phrase inside a literal or command, or without consent", async () => {
    const value = prompt("제품의");
    for (const literal of ['"' + value + '"', "pnpm test " + value, "NIX-IR " + value]) {
      expect(await run(literal)).toEqual(pass);
    }
    await setComposer(root, false);
    expect(await run(value)).toEqual(pass);
    await setComposer(root, true);
    await setCompression(root, false);
    expect(await run(value)).toEqual(pass);
    await setCompression(root, true);
    await disable(root, join(temp, "alpha"));
    expect(await run(value)).toEqual(pass);
    expect(await run(value, "")).toEqual(pass);
    expect(await readdir(root)).toEqual([".bindings"]);
  });
});
