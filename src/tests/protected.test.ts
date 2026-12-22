import { fakeApiKey, fakePhone } from "./sensitive-fixtures.js";
import { describe, expect, it } from "vitest";
import { immutableCheck, maskProtected } from "../compress/protected.js";

const prose = "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?";
const short = "그럼 아까 말한 두 방법 중 뭐가 나을까?";
const tick = "\x60";
const fence = tick.repeat(3);
const nfd = "서울".normalize("NFD");

describe("Composer protected text", () => {
  it.each([
    "https://api.example.com/v1?q=a+b&x=%3F#anchor", "http://example.com", "www.example.com/a",
    "vscode://file/tmp/project-a/src/a.ts:22:1", "git+ssh://git@host/repo", "file:///tmp/가%20나",
    "localhost:3000", "127.0.0.1:8080", "api.example.com/v1/users", "<https://example.org/x>",
    "<localhost:8080>", "<example.org/v1>", "mailto:support",
    "[한글 설명](https://host/doc(a(b)) \"제목\")", "![파일 보기](./이미지.png)",
    "[수정할 항목][ref]", "[ref]: https://example.com/path \"title\"",
    "@파일명", "@src/index.ts", "@folder/", "#123", "JIRA-456", "owner/repo#42", "abcdefa", "b".repeat(40),
    "[span_2](start_span)", "[span_2](end_span)", "[1]", "[^footnote]", "§2.1",
    "/tmp/project-a/" + nfd + "/사진.png", "~/프로젝트/main.ts", "./src/main.ts", "../shared/file",
    "C:\\project-a\\logs.ts:42:10", "src/optimize/logs.ts:42:10", "path/to/file.ts:42",
    "policy.json", "logs.ts", "README.md", "*.png", "*.log", "./path\\ with\\ spaces.md",
    "pnpm test", "git checkout -b feature", "--dry-run", "-rf", "NIX_IR_HOME", "$HOME", "${API_URL}",
    "pnpm test \\\r\n--filter api", "cat <<EOF\n" + prose + "\nEOF",
    tick + prose + tick, tick + tick + " foo" + tick + "bar " + tick + tick,
    [fence + "log", ...Array(5).fill("ERROR " + prose + " 💬  "), fence].join("\r\n"),
    [fence + tick + "txt", fence, prose, fence + tick].join("\n"),
    ["~~~ts", "const 설명 = '" + prose + "'", "~~~"].join("\n"),
    '{"data": ["한글", {"x": "a\\\"b", "brace": "}"}]}', '[1, 2, {"text":"설명해 주세요."}]',
    "key: " + prose, "title: |\n  " + prose + "\n  " + prose, "list:\n  - first\n  - second",
    '<설명 id="a>b">' + prose + "</설명>", "<x><x>" + prose + "</x></x>", "<x/>",
    "SELECT title\nFROM items WHERE id = 2;", "update users set name = 'abcd';",
    "/^(one|two)\\s+[a-z/]{2,4}$/giu", "/그러면 아까 이야기했던 두 가지 방법/i",
    "'" + prose + "'", '"first \\"second\\"\n' + prose + '"', "“" + prose + "”",
    "v2.2.0", "2026-12-22", "12:13:14", "54,794", "₩54,794", "-3.14", "ACME_0009",
    "4c74f852-765f-498a-acbf-a6f8f3e23fca",
  ])("locks, restores and checks the complete span (%#)", token => {
    const before = prose + "\r\n" + token;
    const after = short + "\r\n" + token;
    const m = maskProtected(before)!;
    expect(m?.tokens).toEqual([token]);
    expect(m.masked.startsWith(prose + "\r\n")).toBe(true);
    const result = m.restore(m.masked.replace(prose, short))!;
    expect(Buffer.from(result)).toEqual(Buffer.from(after));
    expect(immutableCheck(before, result)).toBe(true);
    expect(immutableCheck(before, short + "\r\n" + token.slice(1))).toBe(false);
  });

  it("preserves adjacent tokens, particles, whitespace, exact spelling, and duplicate occurrences", () => {
    const refs = "[span_2](start_span)[span_2](end_span) @문서의 ./프로젝트/이름.ts를 @문서의";
    const m = maskProtected(refs + "\t" + prose)!;
    expect(m.tokens).toEqual(["[span_2](start_span)", "[span_2](end_span)", "@문서의", "./프로젝트/이름.ts를", "@문서의"]);
    const candidate = m.split(m.masked).map((s, i) => i % 2 ? s : s.replace(prose, short)).join("");
    expect(m.restore(candidate)).toBe(refs + "\t" + short);
  });

  it("does not interpret literal marker-looking input or replacement metacharacters", () => {
    const input = "NIXPROT0_0__ NIXPROT1_1__ __PROT_2__ $& $$ " + prose;
    const m = maskProtected(input)!;
    expect(m.masked).not.toContain("NIXPROT0_0__");
    expect(m.masked).not.toContain("NIXPROT1_1__");
    expect(m.restore(m.masked.replace(prose, short))).toBe(input.replace(prose, short));
  });

  it("refuses missing, reordered, mutated or additional placeholders before restoration", () => {
    const m = maskProtected("@one @two")!;
    const [, a, , b] = m.split(m.masked);
    for (const changed of [a, b + " " + a, a + " " + a, b, a + " " + b + a, a + " " + b.slice(1), ""]) {
      expect(m.restore(changed)).toBeUndefined();
    }
  });

  it("rejects count, order, normalization and byte changes even after a successful restoration", () => {
    const token = "[서울](https://example.org/서울)";
    const before = "@파일 #123 @파일 " + token;
    for (const changed of [
      before.replace("@파일 ", ""), before + " #123", before.replace("@파일 #123", "#123 @파일"),
      before.normalize("NFD"), before.replace("#123", "#124"), before.replace("서울", "부산"),
      before.replace("https", "http"), before.replace("example.org", "example.com"),
    ]) expect(immutableCheck(before, changed)).toBe(false);
    expect(immutableCheck(prose, short + " #123")).toBe(false);
    expect(immutableCheck(prose, short + " \ud800")).toBe(false);
  });

  it.each([
    "mailto:help@example.org", "한글@example.org", "api_key=abc", "access_key=abc", fakeApiKey, "token=abc",
    "Bearer abc.def", "password: abc", fakePhone, "인증키: test", "\ufffc", "\ud800", "\u202e",
    fence + "ts\nmissing", "~~~\nmissing", tick + "missing", '"missing', "[missing](url", '<xml attr="v">',
    "{\"a\":[1}", "a".repeat(32769), "[1] ".repeat(513),
  ])("declines ambiguous, malformed, oversize or sensitive input (%#)", text => {
    expect(maskProtected(prose + "\n" + text)).toBeUndefined();
    expect(immutableCheck(prose + "\n" + text, short + "\n" + text)).toBe(false);
  });

  it("bounds large, adversarial inputs without recursive parsing", () => {
    for (const s of ["[".repeat(16000) + "]".repeat(16000), "a".repeat(32768), tick.repeat(32768)]) {
      const m = maskProtected(s);
      if (m) expect(m.restore(m.masked)).toBe(s);
    }
  });
});
