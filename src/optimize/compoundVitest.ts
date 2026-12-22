// Vitest interleaves per-file results with slow-case descriptions. Factor
// out the file template once and adjacent suite names locally. Preserve the
// order, individual timings, complete failed rows and all footer counts.
const file = /^ ✓ ((?:[\p{L}\p{M}\p{N}_.@-]+\/)*)([\p{L}\p{M}\p{N}_.@-]+)(\.(?:test|spec)\.[cm]?[jt]sx?) \((\d+) (tests?)\) (\d+)ms(\r?\n)$/u;
const slow = /^   ✓ ([^"\r\n]{1,256}?) > (.+  \d+ms\r?\n)$/u;
const files = /^\[NIX-IR Vitest ✓ ((?:[\p{L}\p{M}\p{N}_.@-]+\/)*)\*(\.(?:test|spec)\.[cm]?[jt]sx?) x([1-9]\d{0,3}) file tests ms\]\n$/u;
const suite = /^\[NIX-IR ✓ "([^"\r\n]{1,256})" x([1-9]\d{0,3})\]\n$/u;
const compact = /^✓([\p{L}\p{M}\p{N}_.@-]+) (\d+) (\d+)(\r?\n)$/u;

export function packVitest(text: string) {
  const lines = text.split(/(?<=\n)/u);
  const formats = new Map<string, number>();
  for (const row of lines) {
    const m = file.exec(row);
    if (m && m[5] === (m[4] === "1" ? "test" : "tests")) {
      const format = m[1] + "*" + m[3];
      formats.set(format, (formats.get(format) ?? 0) + 1);
    }
  }
  const [format, count] = [...formats].sort((a, b) => b[1] - a[1])[0] ?? [];
  let repeats = 0, header = false;
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = file.exec(lines[i]);
    if (m && count >= 4 && count <= 9999 && format === m[1] + "*" + m[3] && m[5] === (m[4] === "1" ? "test" : "tests")) {
      if (!header) {
        result.push("[NIX-IR Vitest ✓ " + format + " x" + count + " file tests ms]\n");
        repeats += count - 1;
        header = true;
      }
      result.push("✓" + m[2] + " " + m[4] + " " + m[6] + m[7]);
      continue;
    }
    const first = slow.exec(lines[i]);
    if (first) {
      let end = i + 1;
      while (end < lines.length && slow.exec(lines[end])?.[1] === first[1]) end++;
      const marker = '[NIX-IR ✓ "' + first[1] + '" x' + (end - i) + ']\n';
      const prefix = "   ✓ " + first[1] + " > ";
      if (end - i > 1 && marker.length < prefix.length * (end - i)) {
        repeats += end - i - 1;
        result.push(marker);
        for (; i < end; i++) result.push(lines[i].slice(prefix.length));
        i--;
        continue;
      }
    }
    result.push(lines[i]);
  }
  if (repeats) return { body: result.join(""), repeats };
}

export function expandVitest(body: string, limit: number) {
  if (!body.includes("[NIX-IR Vitest ") && !body.includes("[NIX-IR ✓ ")) return body;
  let remaining = 0, cases = 0, directory = "", suffix = "", prefix = "", seen = false;
  let text = "";
  for (const row of body.split(/(?<=\n)/u)) {
    const template = files.exec(row), label = suite.exec(row), item = compact.exec(row);
    if (cases) {
      if (!/^.+  \d+ms\r?\n$/u.test(row) || row.includes("[NIX-IR ")) throw Error("Invalid Vitest case");
      text += prefix + row;
      cases--;
    } else if (template) {
      if (seen || +template[3] < 4) throw Error("Invalid Vitest template");
      seen = true;
      directory = template[1];
      suffix = template[2];
      remaining = +template[3];
    } else if (item && remaining) {
      text += " ✓ " + directory + item[1] + suffix + " (" + item[2] + (item[2] === "1" ? " test) " : " tests) ") + item[3] + "ms" + item[4];
      remaining--;
    } else if (label) {
      prefix = "   ✓ " + label[1] + " > ";
      cases = +label[2];
    } else text += row;
    if (text.length > limit) throw Error("Vitest result too large");
  }
  if (remaining || cases) throw Error("Incomplete Vitest result");
  return text;
}
