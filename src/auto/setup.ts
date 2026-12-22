import { parseJson } from "../host/tools.js";
import { irSchema } from "../schema/ir.schema.js";
import { assertSafe, IRFailure, parseSafe } from "../schema/safety.js";

type Setup =
  | { kind: "link"; project: string }
  | { kind: "create"; request: string }
  | { kind: "import"; input: unknown };

function isReference(payload: string): boolean {
  // A quoted label may contain question marks or the word "예시".
  const prose = payload.replace(/"[^"]*"|'[^']*'|“[^“”]*”|‘[^‘’]*’|「[^「」]*」/gu, "\0");
  if (prose === "\0" || /[?？\x60]/u.test(prose) || /^<[^<>]+>$/u.test(prose)) return true;
  if (/(?:예시|예제|사용법|명령어|하는 법|사용 방법|어떻게|무엇|뭐야|무슨 뜻)/u.test(prose)) return true;
  if (/^(?:방법|설명|예를 들어|어디서|언제|왜|가이드|도움말)(?: |$)/u.test(prose)) return true;
  if (/(?:인가요|할까요|되나요|하나요|수 있(?:어|나요|을까)|맞나요|가능해요|(?:알려|설명해) *(?:줘|주세요))[.。]?$/u.test(prose)) return true;
  return /^(?:how|what|why|when|where|can you|could you|example|usage|explain)(?: |:)/iu.test(prose);
}

export function setup(text: string): Setup | undefined {
  if (typeof text !== "string" || /[\r\n\u2028\u2029]/u.test(text)) return;
  const line = text.trim();
  const match = /^NIX-IR +(연결|생성|가져오기)(?= |$)/iu.exec(line);
  if (!match) return;
  const action = match[1];
  const payload = line.slice(match[0].length).trim();
  if (!payload || payload.includes("\0")) throw new IRFailure("INVALID_SETUP", "setup");
  if (payload.length > 262144) throw new IRFailure("INPUT_LIMIT", "setup");
  const objectLiteral = action === "가져오기" && payload.startsWith("{") && payload.endsWith("}");
  if (!objectLiteral && isReference(payload)) return;
  assertSafe(payload);

  if (action === "연결") {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(payload)) throw new IRFailure("INVALID_PROJECT", "setup");
    return { kind: "link", project: payload };
  }
  if (action === "생성") {
    if (payload.length > 8192) throw new IRFailure("INPUT_LIMIT", "setup");
    if (payload.startsWith("{") || payload.startsWith("[") || !/\p{L}/u.test(payload)) {
      throw new IRFailure("INVALID_SETUP", "setup");
    }
    return { kind: "create", request: payload };
  }
  const input = parseJson(payload);
  // Check decoded keys/values before returning the original IR. The project
  // host resolves defaults and applies its own table and action policy.
  parseSafe(irSchema, input, "setup");
  return { kind: "import", input };
}
