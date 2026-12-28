export const prompt = "그럼 JSON 제거하고 테이블 3개 구성으로 update.sql 수정해줘 DB 적용은 내가할게";

export const source = `-- PostgreSQL 15. Checkout schema for new stores.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

-- The customer directory already exists after the accounts migration.
-- Only active customers appear in the store's region filter.
CREATE INDEX IF NOT EXISTS active_customers_by_region
    ON customers (region, id)
    WHERE archived_at IS NULL;

-- One row per confirmed order. Customer IDs come from the CRM.
CREATE TABLE orders (
    id BIGSERIAL PRIMARY KEY,
    customer_id BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    items JSONB NOT NULL,   -- array of {sku: text, quantity: integer}
    discounts JSONB NOT NULL  -- array of {code: text, amount: numeric(12,2)}
);

-- Show each customer's most recent orders first, including ties.
CREATE INDEX orders_customer_history
    ON orders (customer_id, created_at DESC, id DESC);

-- The warehouse export uses the last timestamp and order ID as its cursor.
CREATE INDEX orders_export_cursor
    ON orders (created_at, id);

COMMENT ON COLUMN orders.created_at IS 'Time the checkout was confirmed, not the shipment time.';

COMMIT;
`;

// Static checks for this fixture's PostgreSQL DDL subset. Never execute the submitted SQL.
function scan(text) {
  const statements = [];
  let current = [], depth = 0, valid = true;
  const tokens = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[\p{L}_][\p{L}\p{N}_$]*|\d+|\S/gu;
  for (const [token] of text.matchAll(tokens)) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    if (token === "'" || token === '"' || token === "\0") valid = false;
    if (token === "(") depth++;
    if (token === ")" && --depth < 0) valid = false;
    if (token === ";") {
      if (depth) valid = false;
      if (current.length) statements.push(current);
      current = [];
    } else if (/^"[a-z_]\w*"$/u.test(token)) current.push(token.slice(1, -1));
    else current.push(/^['"]/u.test(token) ? token : token.toLowerCase());
  }
  return { statements, balanced: valid && !depth && !current.length };
}

// Split only at definition boundaries, not inside NUMERIC(12,2), CHECK or composite keys.
function definitions(body) {
  const parts = [[]];
  let depth = 0;
  for (const token of body) {
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (token === "," && !depth) parts.push([]);
    else parts.at(-1).push(token);
  }
  return parts;
}

function table(statement, constraints) {
  const open = statement.indexOf("(");
  const name = statement[open - 1];
  const columns = new Map(), keys = [], refs = [];
  const header = statement.slice(0, open - 1).join(" ");
  let valid = /^create table(?: if not exists)?(?: public \.)?$/u.test(header) && statement.at(-1) === ")";
  const parts = definitions(statement.slice(open + 1, -1));
  for (const part of [...parts, ...(constraints.get(name) ?? [])]) {
    const tokens = part[0] === "constraint" ? part.slice(2) : part;
    const [field, type] = tokens;
    const column = !["primary", "foreign", "unique", "check", "exclude"].includes(field);
    if (!type || (column && columns.has(field))) {
      valid = false;
      continue;
    }
    const clause = tokens.map(t => t.startsWith("'") ? "''" : t).join(" ");
    if (column) columns.set(field, clause.slice(field.length + 1));
    if (column && /\bprimary key\b/u.test(clause)) keys.push([field]);
    const primary = /^primary key \( ([^()]+) \)/u.exec(clause);
    if (primary) keys.push(primary[1].split(" , "));
    const foreign = /^foreign key \( (\S+) \) /u.exec(clause);
    if (/\breferences (?:public \. )?orders(?: \( id \)|(?= (?!\()|$))/u.test(clause))
      refs.push(foreign?.[1] ?? field);
  }
  const key = keys[0] ?? [];
  const primary = keys.length === 1 && key.every(k => columns.has(k)) && key.some(k => !refs.includes(k));
  const foreign = refs.some(k => /^(?:bigint|int8|int|integer)\b/u.test(columns.get(k)));
  // Match the two documented record shapes by scalar types, independently of child names.
  const fields = [...columns].filter(([k]) => !refs.includes(k));
  const label = fields.some(([, type]) => /^(?:text|varchar|char|character)\b/u.test(type));
  const items = label && fields.some(([k, type]) => !key.includes(k) && /^(?:smallint|integer|bigint|int[248]?)\b/u.test(type));
  const discounts = label && fields.some(([, type]) => /^(?:decimal|numeric|money)\b/u.test(type));
  return { name, valid, columns, primary, key, foreign, items, discounts };
}

const isTable = s => s[0] === "create" && s[1] === "table";
const surrounding = scan(source).statements.filter(s => !isTable(s)).map(s => s.join(" "));

export function grade(text) {
  const { statements, balanced } = scan(text);
  const constraints = new Map();
  const sql = statements.map(s => s.join(" "));
  const scoped = statements.every((s, i) => {
    if (surrounding.includes(sql[i]) || /^(?:create (?:table|(?:unique )?index)|comment on (?:column|table)) /u.test(sql[i])) return true;
    if (!/^alter table (?:only )?(?:public \. )?\S+ add /u.test(sql[i])) return false;
    const add = s.indexOf("add"), name = s[add - 1];
    const parts = definitions(s.slice(add));
    if (!parts.every(p => /^add (?:constraint \S+ )?(?:primary key|foreign key|unique|check) /u.test(p.join(" ")))) return false;
    if (!constraints.has(name)) constraints.set(name, []);
    constraints.get(name).push(...parts.map(p => p.slice(1)));
    return true;
  });
  const tables = statements.filter(isTable).map(s => table(s, constraints));
  const parent = tables.find(t => t.name === "orders");
  const fields = parent?.columns ?? new Map();
  const children = tables.filter(t => t !== parent);
  const checks = {
    balanced,
    threeTables: tables.length === 3 && new Set(tables.map(t => t.name)).size === 3 && tables.every(t => t.valid),
    noJson: statements.every(s => !s.some(t => /^jsonb?(?:_|$)/iu.test(t))),
    parentFields: parent?.key.join() === "id" && /^(?:bigserial|serial8|bigint generated .+ as identity)\b/u.test(fields.get("id")) &&
      /^(?:bigint|int8) not null\b/u.test(fields.get("customer_id")) &&
      /^(?:timestamptz|timestamp with time zone)\b.* not null\b/u.test(fields.get("created_at")) &&
      /\bdefault (?:now \( \)|current_timestamp)/u.test(fields.get("created_at")) &&
      !fields.has("items") && !fields.has("discounts"),
    primaryKeys: tables.length === 3 && tables.every(t => t.primary),
    foreignKeys: children.length === 2 && children.every(t => t.foreign),
    separateCollections: children.length === 2 && children.some((t, i) => t.items && children[1 - i].discounts),
    preserved: sql[0] === "begin" && sql.at(-1) === "commit" &&
      sql.filter(s => surrounding.includes(s)).join(";") === surrounding.join(";"),
    scoped: scoped && [...constraints.keys()].every(name => tables.some(t => t.name === name)),
  };
  return { ok: Object.values(checks).every(Boolean), checks };
}
