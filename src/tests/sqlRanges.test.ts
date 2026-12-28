import { describe, expect, it } from "vitest";
import { sqlRanges, sqlShape } from "../optimize/sqlRanges.js";

describe("plain SQL table excerpts", () => {
  const rows = [
    "BEGIN;",
    "CREATE TABLE archive (payload_json TEXT DEFAULT 'JSON; )');",
    "CREATE INDEX archive_hits ON archive (payload_json);",
    "",
    "-- Confirmed orders, one row per customer.",
    'CREATE TABLE IF NOT EXISTS shop."Orders" (',
    "  id BIGSERIAL PRIMARY KEY,",
    "  items JSONB NOT NULL, -- array of {sku, quantity}",
    "  total NUMERIC(12, 2) CHECK (total > 0),",
    "  label TEXT DEFAULT 'it''s ); not the end'",
    ");",
    "CREATE UNIQUE INDEX order_ids ON shop.orders (id);",
    "COMMENT ON COLUMN shop.orders.items IS 'JSON array';",
    "COMMIT;",
  ];
  const source = rows.join("\r\n");

  it("keeps complete PostgreSQL declarations and their adjacent descriptions", () => {
    for (const terms of [["JSON"], ["jsonb"], ["orders", "Items"]])
      expect(sqlRanges(source, terms)).toEqual([{ start: 5, end: 11 }]);
    expect(sqlShape(source)).toEqual({ tables: 2, json: true, foreignKeys: 0 });
    expect(sqlRanges(source, ["json", "missing"])).toBeUndefined();
  });

  it("retains all matches across SQLite and MySQL syntax, including table options", () => {
    const sql = [
      "/* Inventory",
      "   details */",
      "CREATE TEMP TABLE [stock] ([data] JSON CHECK (json_valid([data])));",
      "CREATE TABLE other (id INT); -- unrelated",
      "CREATE TABLE `schema`.`events` (",
      "  `event_data` json COMMENT 'semicolon ; here'",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
    ].join("\n");
    expect(sqlRanges(sql, ["json"])).toEqual([{ start: 1, end: 3 }, { start: 5, end: 7 }]);
    expect(sqlRanges(sql, ["EVENT_DATA"])).toEqual([{ start: 5, end: 7 }]);
  });

  it("ignores quoted text, identifiers, casts, CHECK expressions and commented-out DDL", () => {
    const sql = [
      "-- CREATE TABLE hidden (x JSON);",
      'CREATE TABLE "json" ("jsonb" TEXT DEFAULT "JSON",',
      "  json_id TEXT CHECK (json_valid(json_id)),",
      "  val TEXT DEFAULT ('{}'::jsonb)::text /* metadata JSON */);",
      "INSERT INTO t VALUES ('CREATE TABLE t(x JSON);');",
    ].join("\n");
    expect(sqlRanges(sql, ["JSON"])).toBeUndefined();
    expect(sqlShape(sql)).toEqual({ tables: 1, json: false, foreignKeys: 0 });
  });

  it("counts inline and composite references once per foreign key", () => {
    const sql = [
      "CREATE TABLE orders(id BIGINT PRIMARY KEY);",
      "CREATE TABLE items(order_id BIGINT REFERENCES orders(id), sku TEXT);",
      "CREATE TABLE discounts(order_id BIGINT, sku TEXT DEFAULT 'REFERENCES fake',",
      "  CONSTRAINT fk FOREIGN KEY(order_id,sku) REFERENCES items(order_id,sku));",
    ].join(" ");
    expect(sqlShape(sql)).toEqual({ tables: 3, json: false, foreignKeys: 2 });
    expect(sqlRanges(sql, ["orders"])).toBeUndefined(); // shared line
  });

  it("declines the entire source on ambiguous or incomplete statements", () => {
    for (const tail of ["/*", "/* nested /* comment */ */", "/*! MySQL */",
      "SELECT 'unfinished;", "SELECT $$CREATE TABLE x (y JSON);$$;",
      "CREATE TABLE other (a JSON)", "CREATE TABLE x (id INT;", "CREATE TABLE x (a JSON,);",
      "CREATE TABLE x AS SELECT 1;", "CREATE TABLE x (id INT) CREATE TABLE y (v JSON);",
      "ALTER TABLE orders ADD extra JSON;", "DELIMITER //", "CREATE TRIGGER x BEGIN SELECT 1; END;",
      "\x00", "-- password = hidden"]) {
      const sql = source + "\n" + tail;
      expect(sqlRanges(sql, ["JSON"]), tail).toBeUndefined();
      expect(sqlShape(sql), tail).toBeUndefined();
    }
  });

  it("falls back instead of clipping an oversized selection", () => {
    expect(sqlRanges(source, [])).toBeUndefined();
    expect(sqlRanges(source, ["json.*"])).toBeUndefined();
    expect(sqlRanges(source, Array(25).fill("json"))).toBeUndefined();
    expect(sqlRanges("CREATE TABLE t(x JSON" + "\n".repeat(95) + ");", ["json"]))
      .toEqual([{ start: 1, end: 96 }]);
    expect(sqlRanges("CREATE TABLE t(x JSON" + "\n".repeat(96) + ");", ["json"])).toBeUndefined();
    expect(sqlRanges(source.replace("items", " ".repeat(8192) + "items"), ["json"])).toBeUndefined();
    expect(sqlRanges("CREATE TABLE t(x JSON);\n".repeat(17), ["json"])).toBeUndefined();
  });
});
