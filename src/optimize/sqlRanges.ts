import { isSensitive } from "../compress/rules.js";

type Range = { start: number; end: number };
type Definition = { names: string[]; foreignKeys: number };
type Table = Definition & Range;
const identifier = /^[\p{L}_][\p{L}\p{M}\p{N}_$]*$/u;

function name(token: string) {
  if (!token) return;
  if (identifier.test(token)) return token;
  if (/^["`\[]/u.test(token)) return token.slice(1, -1);
}

// Inspect only declarations. In particular, a JSON search requires a column
// type, not an identifier, a cast in a default, or a function in a CHECK.
function declarations(tokens: string[]): Definition | null | undefined {
  if (tokens.includes("create", 1)) return;
  if (tokens[0] !== "create") {
    if (/^(?:begin|commit|rollback|start|set|use|pragma|drop|comment|insert|update|delete|select)$/u.test(tokens[0]))
      return null;
    return;
  }
  let i = 1;
  if (/^(?:temp|temporary|unlogged)$/u.test(tokens[i])) i++;
  if (tokens[i] !== "table") {
    if (/^(?:index|view|schema|sequence|database|extension|type)$/u.test(tokens[i]) ||
        tokens[i] === "unique" && tokens[i + 1] === "index") return null;
    return;
  }
  i++;
  if (tokens[i] === "if" && tokens[i + 1] === "not" && tokens[i + 2] === "exists") i += 3;
  if (name(tokens[i]) && tokens[i + 1] === ".") i += 2;
  const table = name(tokens[i++]);
  if (!table || tokens[i++] !== "(") return;
  const found: string[] = [];
  if (!/^jsonb?$/u.test(table)) found.push(table);
  let first = i, depth = 1, foreignKeys = 0;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth === 1 && token === "references") {
      if (i === first || !name(tokens[i + 1])) return;
      foreignKeys++;
    }
    if (depth && !(depth === 1 && token === ",")) continue;
    const column = name(tokens[first]);
    if (!column || first === i) return;
    if (!/^(?:constraint|primary|foreign|unique|check|key|index|exclude|fulltext|spatial)$/u.test(tokens[first])) {
      if (!/^jsonb?$/u.test(column)) found.push(column);
      const type = tokens[first + (tokens[first + 2] === "." ? 3 : 1)];
      if (!type || first + 1 >= i) return;
      if (identifier.test(type)) found.push(type);
      if (type === "jsonb") found.push("json");
    }
    if (!depth) {
      // Permit ordinary table options, but not CREATE TABLE AS SELECT
      // or a second statement without a separating semicolon.
      if (i + 1 < tokens.length && !/^(?:without|strict|engine|default|charset|collate|comment|auto_increment|with|tablespace)$/u.test(tokens[i + 1])) return;
      if (tokens.slice(i + 1).some(t => /^(?:as|select|insert|update|delete|alter|drop)$/u.test(t))) return;
      return { names: found, foreignKeys };
    }
    first = i + 1;
  }
}

function scan(source: string, isolate: boolean): Table[] | undefined {
  if (!source || Buffer.byteLength(source) > 192 * 1024 || isSensitive(source) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]|\r(?!\n)/u.test(source)) return;
  const tables: Table[] = [];
  // Sticky matching prevents skipping unsupported quoting, client directives
  // and malformed tokens. Backslash escaping depends on the SQL dialect.
  const lexer = /\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'\\])*'|"(?:""|[^"\\\n])*"|`(?:``|[^`\\\n])*`|\[[^\]\n]*\]|[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_$]*|[(),;.+\-=*<>:%&|!?^~]|\/(?!\*)/uy;
  let tokens: string[] = [];
  let line = 1, start = 0, lastEnd = 0, commentStart = 0, commentEnd = 0;
  let depth = 0;
  while (lexer.lastIndex < source.length) {
    const token = lexer.exec(source)?.[0];
    if (!token) return;
    const at = line;
    line += token.match(/\n/gu)?.length ?? 0;
    if (/^\s/u.test(token)) continue;
    if (/^(?:--|#|\/\*)/u.test(token)) {
      if (/^\/\*(?:!|M!)/iu.test(token) || token.startsWith("/*") && token.includes("/*", 2)) return;
      if (isolate && at === tables.at(-1)?.end && at !== line) return;
      if (!tokens.length && at > lastEnd) {
        if (!commentStart || at > commentEnd + 1) commentStart = at;
        commentEnd = line;
      }
      continue;
    }
    if (!tokens.length) {
      if (isolate && at === tables.at(-1)?.end) return;
      start = commentStart && at <= commentEnd + 1 && at - commentStart <= 4 ? commentStart : at;
      commentStart = 0;
    }
    if (token === "(" && ++depth > 32 || token === ")" && --depth < 0) return;
    if (token !== ";") {
      tokens.push(token.toLowerCase());
      continue;
    }
    if (depth || !tokens.length) return;
    const table = declarations(tokens);
    if (table === undefined) return;
    if (table) {
      if (isolate && start <= lastEnd) return;
      tables.push({ ...table, start, end: line });
    }
    tokens = [];
    lastEnd = line;
  }
  if (!tokens.length && tables.length) return tables;
}

/** Static declaration counts only. No database access or SQL execution. */
export function sqlShape(source: string) {
  const tables = scan(source, false);
  if (!tables) return;
  return {
    tables: tables.length,
    json: tables.some(t => t.names.includes("json")),
    foreignKeys: tables.reduce((count, t) => count + t.foreignKeys, 0),
  };
}

/** One-based, inclusive lines from an already authorized plain SQL source.
 * Decline the entire excerpt if statement boundaries or coverage are unclear. */
export function sqlRanges(source: string, terms: string[]): Range[] | undefined {
  if (!terms.length || terms.length > 24 || terms.some(t => t.length > 128 || !identifier.test(t))) return;
  const tables = scan(source, true);
  if (!tables) return;
  const wanted = new Set(terms.map(t => t.toLowerCase())), hits = new Set<string>();
  const rows = source.split(/(?<=\n)/u), ranges: Range[] = [];
  let bytes = 0, lines = 0;
  for (const { names, start, end } of tables) {
    const matched = names.filter(n => wanted.has(n));
    if (!matched.length) continue;
    lines += end - start + 1;
    bytes += Buffer.byteLength(rows.slice(start - 1, end).join(""));
    if (lines > 96 || bytes > 8192 || ranges.length >= 16) return;
    ranges.push({ start, end });
    for (const term of matched) hits.add(term);
  }
  if (hits.size === wanted.size) return ranges;
}
