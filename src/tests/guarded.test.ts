import { fakePhone } from "./sensitive-fixtures.js";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { setAll, setComposer, setCompression } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { checkedReplacement, guardedCompose } from "../compress/guarded.js";
import { maskProtected } from "../compress/protected.js";
import { pass } from "../compress/composer.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "composer-guard-")));
  await setAll(root, true);
  await setCompression(root, true);
  await setComposer(root, true);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const question = "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?";
const short = "그럼 아까 말한 두 방법 중 뭐가 나을까?";
const code = "\x60".repeat(3);
const log = [code + "logs", ...Array(6).fill("ERROR Failed to read configuration from src/settings.ts"), code].join("\r\n");
const preview = (text: string) => guardedCompose(root, "", text, true);

describe("Composer private pipe", () => {
  it.each([
    "[참고](https://example.org/a_(b)?x=1) ![image](file:///tmp/id.png) <git+ssh://host/path>",
    "@한국어 @src/도구.ts @folder/ owner/repo#42 #123 JIRA-456 87bcdee [1] [^각주] §2.1",
    "localhost:3000 127.0.0.1:8080 www.example.org api.example.com/v1 ~/project-a/a.json ~/x.ts:2:1",
    "./src/foo.ts ../src/a.ts C:\\Dev\\tmp\\readme.md src/file.ts:42 *.png *.log",
    "[ref]: https://example.org/문서",
    "\x60" + question + "\x60 " + JSON.stringify({ msg: question }),
    [code + "ts", "const e = '" + question + "';  ", code].join("\r\n"),
    log, "pnpm test --some-arg '" + question + "'", "git checkout -b main",
    "--dry-run -rf NIX_IR_HOME $HOME $" + "{API_URL}",
    '54,794 USD v2.2.0 2026-12-22 12:00:01 "' + question + '"',
    "key: |\r\n  " + question, "<source>" + question + "</source>",
    "SELECT '" + question + "' FROM messages;", "/foo\\s+bar/giu",
    'pnpm test --title="first\n' + question + '\nnode inside"',
    '#!/bin/sh\nfind . -name "' + question + '"', "find . -name " + question,
    'name: "first\n' + question + '\nkey: last"',
    "NIXPROT0_0__ [span_1](start_span)[span_1](end_span) #1 #1 #2",
  ])("preserves every byte on a real smaller result (%#)", async frozen => {
    const before = question + "\r\n" + frozen;
    const after = short + "\r\n" + frozen;
    const result = await preview(before);
    expect(result).toEqual({
      kind: "inline", text: after, before: countTokens(before), after: countTokens(after),
      verified: createHash("sha256").update(before + "\0" + after).digest("hex"),
    });
    expect(await readdir(root)).toEqual([".bindings"]);
  });

  it("rewrites on both sides of opaque tokens, including adjacent Korean text", async () => {
    const refs = "src/main.ts:42 @파일명 [이 링크](https://example.com) #123";
    const result = await preview("혹시 가능하다면 " + refs + " 확인해 주시기 바랍니다.");
    expect(result).toMatchObject({ kind: "inline", text: "가능하면 " + refs + " 확인해줘." });
    expect(await preview("Could you please update " + refs + " according to the changes we discussed earlier?"))
      .toMatchObject({ kind: "inline", text: "Could you update " + refs + " per our previously discussed changes?" });
  });

  it("rejects missing, reordered, repeated, normalized and newly introduced tokens before writing", async () => {
    const refs = ["@e\u0301", "#42", "policy.json", "#42"];
    const input = question + " " + refs.join(" ");
    const valid = short + " " + refs.join(" ");
    expect(checkedReplacement(input, valid).kind).toBe("inline");
    for (const bad of [valid.normalize(), valid.slice(0, -4), valid.replace("#42", "#43"),
      valid.replace("#42 policy.json", "policy.json #42"), valid + " #42", valid + " @x"]) {
      expect(checkedReplacement(input, bad)).toEqual(pass);
    }
    const lock = maskProtected(input)!;
    expect(checkedReplacement(input, lock.masked)).toEqual(pass);
  });

  it.each(["\x60unclosed", "hello@example.org", "password=dummy", "\ufffc", "\u200b",
    fakePhone, "원문을 그대로 보여줘.", "이 문장을 번역해줘.", "~~~ts\nunclosed"])(
    "passes through ineligible or ambiguous drafts (%#)", async value => {
      expect(await preview(question + "\n" + value)).toEqual(pass);
    });

  it("keeps all log lines, ignores reserved tasks and respects opt-outs", async () => {
    expect(await preview("Please analyze the following logs.\r\n" + log)).toEqual(pass);
    expect(await preview("NIX-IR " + question)).toEqual(pass);
    await setComposer(root, false);
    expect(await preview(question + "\n@src/file.ts")).toEqual(pass);
  });
});
