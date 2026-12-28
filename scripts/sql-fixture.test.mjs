import assert from "node:assert/strict";
import { test } from "node:test";
import { getEncoding } from "js-tiktoken";
import { grade, prompt, source } from "./sql-fixture.mjs";

const edited = source.replace(/,\n    items JSONB[^\n]*\n    discounts JSONB[^\n]*/u, `
);

CREATE TABLE "lines" (
    line_id BIGSERIAL PRIMARY KEY,
    purchase BIGINT NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    product_sku TEXT NOT NULL,
    qty INTEGER NOT NULL CHECK (qty > 0)
);

CREATE TABLE IF NOT EXISTS rebates (
    purchase BIGINT NOT NULL,
    coupon_code VARCHAR(32) NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    CONSTRAINT rebate_key PRIMARY KEY (purchase, coupon_code),
    CONSTRAINT parent FOREIGN KEY (purchase) REFERENCES "orders" (id)`);

test("the comparison uses the original request and one compact DDL block", () => {
  assert.equal(prompt, "그럼 JSON 제거하고 테이블 3개 구성으로 update.sql 수정해줘 DB 적용은 내가할게");
  const encoding = getEncoding("o200k_base");
  const block = source.slice(source.indexOf("-- One row"), source.indexOf("\n);") + 3);
  assert.ok(encoding.encode(block).length <= 145);
  assert.ok(encoding.encode(source).length >= 250 && encoding.encode(source).length <= 500);
  assert.equal(grade(source).ok, false);
});

test("alternative table and column names, composite, inline and later keys", () => {
  assert.ok(grade(edited).ok);
  const later = edited.replace(",\n    CONSTRAINT parent FOREIGN KEY", "\n);\nALTER TABLE rebates ADD FOREIGN KEY")
    .replace('REFERENCES "orders" (id)\n);', 'REFERENCES "orders";');
  assert.ok(grade(later).ok);
  assert.ok(grade(edited.replace("BEGIN;", "begin; -- JSONB\n/* JSON, (); */")
    .replace("COMMIT;", "COMMENT ON TABLE rebates IS 'It''s not JSON; (*)';\ncommit;")).ok);
});

test("the grader rejects broken or incomplete edits without trusting SQL in comments or literals", () => {
  for (const [check, from, to] of [
    ["balanced", "DECIMAL(12,2)", "DECIMAL(12,2"],
    ["threeTables", "rebates (", "lines ("],
    ["threeTables", "qty > 0)", "qty > 0),"],
    ["parentFields", "customer_id BIGINT", "customer_id TEXT"],
    ["parentFields", "DEFAULT now()", "DEFAULT now(), items text"],
    ["noJson", "product_sku TEXT", "product_sku JSONB"],
    ["primaryKeys", "BIGSERIAL PRIMARY KEY,\n    purchase", "BIGSERIAL /* PRIMARY KEY */,\n    purchase"],
    ["primaryKeys", "PRIMARY KEY (purchase, coupon_code)", "PRIMARY KEY (purchase, missing)"],
    ["foreignKeys", "REFERENCES public.orders(id) ON DELETE CASCADE", "/* REFERENCES orders(id) */"],
    ["foreignKeys", "FOREIGN KEY (purchase)", "FOREIGN KEY (missing)"],
    ["foreignKeys", 'REFERENCES "orders" (id)', "REFERENCES orders(customer_id)"],
    ["separateCollections", "qty INTEGER", "qty TEXT"],
    ["separateCollections", "amount DECIMAL(12,2)", "amount INTEGER"],
    ["preserved", "WHERE archived_at IS NULL", ""],
    ["scoped", "COMMIT;", "DROP TABLE customers;\nCOMMIT;"],
  ]) {
    const result = grade(edited.replace(from, to));
    assert.equal(result.checks[check], false, check + " / " + from);
    assert.equal(result.ok, false);
  }
  assert.equal(grade("").ok, false);
  assert.equal(grade("CREATE TABLE orders ();").ok, false);
});
