// Offline replay. Supply UTF-8 JSON [{text, eligible?}, ...] via --stdin.
// Only numeric results go to stdout. Keep prompts out of args and files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Synthetic examples include short, conditional, quoted, and attached turns.
const samples = [
  { text: "혹시 가능하시다면 가을에 피는 꽃 세 가지를 설명해 주세요." },
  { text: "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?" },
  { text: "이거 휴대폰에서도 똑같이 사용할 수 있는 거야?" },
  { text: "내일 비가 오면 야외 일정은 빼고 실내에서 할 수 있는 것만 추천해 줘." },
  { text: "지난번에 알려준 요리에서 우유 대신 뭘 넣으면 되는지 알려줄 수 있어?" },
  { text: "운동을 처음 시작하는 사람도 이해할 수 있도록 쉽게 설명해 주세요." },
  { text: "근데 일요일에는 문 안 여는 거 아니야?" },
  { text: "그럼 두 번째로 추천해 준 책에 대해서 좀 더 자세하게 설명해 줄래?" },
  { text: "오늘은 어때?" },
  { text: "‘다음 주에 다시 알려주세요’를 그대로 출력해 줘." },
  { text: "이 사진에 나오는 장소가 어디인지 알려줄 수 있을까?", eligible: false },
];

// Match the relevant Swift text gate. Set eligible=false for attachments, selections
// and other UI-only conditions that cannot be inferred from the text.
function eligible({ text, eligible }, composer) {
  return eligible !== false && text.length >= 10 && text.length <= 32768 &&
    !text.startsWith("/") && (composer || !text.includes("@")) && !/[\ufffc\u200b\u3131-\u318e]/u.test(text);
}

async function measure(worker, rows, countTokens, composer) {
  const cwd = await mkdtemp(join(tmpdir(), "nix-ir-ko-"));
  try {
    const home = join(cwd, "settings");
    await mkdir(home, { mode: 0o700 });
    const env = { HOME: cwd, NIX_IR_HOME: home, NIX_IR_LOCAL_ONLY: "1" };
    const run = (args, input = "", path = worker) => execFileSync(process.execPath, [resolve(path), ...args], {
      cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
      timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    });
    for (const mode of ["all", "compression", "composer"]) {
      if (JSON.parse(run([mode, "on"]))[mode] !== true) throw Error();
    }
    const requests = rows.filter(row => eligible(row, composer)).map(({ text }) => JSON.stringify({ text, label: "", preview: true }));
    const lines = run(composer ? [] : ["composer-worker"], requests.join("\n"), composer || worker).trimEnd().split("\n");
    if (lines.length !== requests.length + 1 || JSON.parse(lines[0]).ready !== true) throw Error();
    let cursor = 1;
    return rows.map(row => {
      if (!eligible(row, composer)) return row.before;
      const result = JSON.parse(lines[cursor++]);
      if (result.kind === "pass" && result.forwarded === false) return row.before;
      if (result.kind !== "inline" || !result.text?.trim()) throw Error();
      const after = countTokens(result.text);
      if (result.before !== row.before || result.after !== after || after >= row.before) throw Error();
      return after;
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    stdin: { type: "boolean" }, baseline: { type: "string" }, worker: { type: "string" }, composer: { type: "boolean" },
  } });
  const data = values.stdin ? JSON.parse(readFileSync(0, "utf8")) : samples;
  if (!Array.isArray(data) || !data.length || data.some(row => typeof row?.text !== "string" ||
      (row.eligible !== undefined && typeof row.eligible !== "boolean"))) throw Error();
  const { countTokens } = await import("../dist/benchmark/tokens.js");
  const rows = data.map(({ text, eligible }) => ({ text, eligible, before: countTokens(text) }));
  if (values.composer && (values.worker || values.baseline)) throw Error();
  const app = fileURLToPath(new URL("../dist/NIX-IR Composer.app/Contents/Resources/", import.meta.url));
  const composer = values.composer && join(app, "composer.cjs");
  const worker = values.composer ? join(app, "auto.cjs") :
    values.worker ?? fileURLToPath(new URL("../dist/plugins/nix-ir-local/auto.cjs", import.meta.url));
  const baseline = values.baseline === undefined ? undefined : await measure(values.baseline, rows, countTokens);
  const current = await measure(worker, rows, countTokens, composer);
  const count = rows.length;
  const included = rows.filter(row => eligible(row, composer)).length;
  const before = rows.reduce((total, row) => total + row.before, 0);
  function summary(counts) {
    const after = counts.reduce((sum, value) => sum + value, 0);
    const saved = before - after;
    const changed = counts.filter((value, i) => value < rows[i].before).length;
    return { after, saved, pct: before ? Number((saved * 100 / before).toFixed(2)) : 0,
      changed, passed: included - changed };
  }
  return {
    count, eligible: included, excluded: count - included, before,
    baseline: baseline && summary(baseline), current: summary(current),
    rows: rows.map((row, i) => ({ index: i + 1, eligible: Number(eligible(row, composer)), before: row.before,
      baseline: baseline?.[i], after: current[i], saved: row.before - current[i] })),
  };
}

try {
  console.log(JSON.stringify(await main()));
} catch {
  // JSON parser errors and child process errors may contain private text.
  console.error("Offline replay failed. Check the input array, build and worker arguments.");
  process.exitCode = 1;
}
