// A short status followed by a matching, unscaled diffstat often lists
// every path twice. Store each path with its exact graph. Its length gives
// the number of changes. Both padding widths are carried in the marker.
const status = /^([ MADRCUT?!]{2} )([\w./-]+)(\r?\n)$/u;
const stat = /^ ([\w./-]+)( +)\|( +)(\d+) ([+-]+)(\r?\n)$/u;
const marker = /^\[NIX-IR status "([ MADRCUT?!]{2} )" \+ stat (\d{1,4}),(\d{1,2}) x([1-9]\d{0,3})\]\n$/u;
const item = /^([\w./-]+) ([+-]+)(\r?\n)$/u;

export function packStatusStat(text: string) {
  const lines = text.split(/(?<=\n)/u);
  const start = lines.findIndex(line => status.test(line));
  if (start < 0) return;
  const prefix = lines[start].slice(0, 3);
  let count = 0;
  while (lines[start + count]?.startsWith(prefix) && status.test(lines[start + count])) count++;
  if (count < 4 || count > 4096 || start + 2 * count > lines.length) return;
  const rows: string[] = [];
  let widths = "";
  for (let i = 0; i < count; i++) {
    const m = stat.exec(lines[start + count + i]);
    if (!m || prefix + m[1] + m[6] !== lines[start + i] || String(m[5].length) !== m[4]) return;
    const padding = (m[1].length + m[2].length) + "," + (m[3].length + m[4].length);
    if (widths && widths !== padding) return;
    widths = padding;
    rows.push(m[1] + " " + m[5] + m[6]);
  }
  const title = '[NIX-IR status "' + prefix + '" + stat ' + widths + " x" + count + "]\n";
  return { body: lines.slice(0, start).join("") + title + rows.join("") + lines.slice(start + 2 * count).join(""), repeats: count };
}

export function expandStatusStat(body: string, limit: number) {
  if (!body.includes("[NIX-IR status ")) return body;
  const lines = body.split(/(?<=\n)/u);
  const start = lines.findIndex(line => marker.test(line));
  const m = marker.exec(lines[start]);
  if (!m || +m[4] < 4 || +m[4] > 4096) throw Error("Invalid Git marker");
  let names = "", stats = "";
  for (let i = 1; i <= +m[4]; i++) {
    const match = item.exec(lines[start + i]);
    if (!match || match[1].length >= +m[2] || String(match[2].length).length >= +m[3]) throw Error("Invalid Git row");
    const [, path, graph, eol] = match;
    names += m[1] + path + eol;
    stats += " " + path.padEnd(+m[2]) + "|" + String(graph.length).padStart(+m[3]) + " " + graph + eol;
    if (names.length + stats.length > limit) throw Error("Oversized Git result");
  }
  const text = lines.slice(0, start).join("") + names + stats + lines.slice(start + 1 + +m[4]).join("");
  if (text.length > limit) throw Error("Oversized Git result");
  return text;
}
