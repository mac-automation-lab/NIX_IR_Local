import { describe, expect, it } from "vitest";
import { contracts, exportedContracts } from "../optimize/contracts.js";

const local = (source: string, symbols: string[] = []) =>
  contracts("src/cart.ts", source, "total", ["total", ...symbols]);

describe("focused type and signature context", () => {
  it("selects only the used or requested fields and direct calls, without comments, defaults or bodies", async () => {
    const source = [
      "interface Cart { cents:number; code?:string; unused:string }",
      "type Money = number | bigint;",
      "const unrelated = () => throwIfExecuted();",
      "function convert(n: number, /* ignore */ unit: string = lookup()): Money { return unrelated(); }",
      "const total = (cart: Cart): Money => convert(cart.cents);",
    ].join("\n");
    expect(await local(source, ["currencyCode", "unrelated"])).toEqual([
      "Cart{code?:string,cents:number,…}", "Money=number | bigint", "convert(n:number,unit?:string):Money",
    ]);
  });

  it("recognizes an array validator by collection name and an accessed result field", async () => {
    const schema = [
      "const cart = z.object({",
      " lines: z.array(z.object({",
      "   hidden: z.string(), cancelled: z.literal(true).optional(),",
      "   note: memo.optional(), cost: z.number().int(), extra: z.string(),",
      " }).strict().refine(row => dangerous(row))).max(7)",
      "});",
    ].join("\n");
    const edit = [
      "class Model { total() {",
      "  const line = this.load().lines.find(x => !!x.hidden);",
      "  return { invoiceTotal: line?.cost, ok: !line?.cancelled };",
      "} }",
    ].join("\n");
    const terms = ["invoiceTotal", "cancellationNote"];
    expect(await local(schema + edit, terms)).toEqual(["lines[]{note?:memo,cost:number,cancelled?:true,…}"]);
    expect(await local(schema + edit.replace("lines", "items"), terms)).toEqual([]);
    expect(await local(schema + schema.replace("cart", "other") + edit, terms)).toEqual([]);
    expect(await local(schema + edit.replaceAll("line?.", "other?."), terms)).toEqual([]);
  });

  it("keeps accesses tied to the annotated receiver and same-class methods", async () => {
    const source = [
      "type Cart = { readonly amount:number; rate:number };",
      "interface Market { amount:string; rate:number }",
      "class Model {",
      "  compute(n:number, rate:number) { return n * rate; }",
      "  total(c:Cart, m:Market) { return this.compute(c.amount, m.rate); }",
      "}",
    ].join("\n");
    expect(await local(source)).toEqual([
      "Cart{readonly amount:number,…}", "Market{rate:number,…}", "compute(n:number,rate:number)",
    ]);
    expect(await local(source.replace("this.compute", "another.compute"))).toHaveLength(2);
  });

  it("handles a nested edit in JavaScript and keeps imports opaque", async () => {
    const source = [
      'import { fetchPrice } from "./net.js";',
      "function checkout() {",
      "  const charge = (price, tax = external()) => request(price, tax);",
      "  const total = () => charge(fetchPrice());",
      "}",
    ].join("\n");
    expect(await contracts("cart.mjs", source, "total", ["fetchPrice"])).toEqual(["charge(price,tax?)"]);
  });

  it("collects direct unaliased relative imports with requested names first", async () => {
    const refs = new Map<string,string[]>();
    const source = [
      'import { type Price, tax, fetchPrice, unused, promo as discount } from "./rates.js";',
      'import { format } from "./format";',
      'import { other } from "third-party";',
      "function total(p: Price) { return format(tax(fetchPrice(p)) + discount() + other() + tax(p)); }",
    ].join("\n");
    expect(await contracts("cart.ts", source, "total", ["fetchPrice","unused"], refs)).toEqual([]);
    expect([...refs]).toEqual([["./rates.js", ["fetchPrice","Price","tax"]], ["./format", ["format"]]]);
  });

  it("never recommends imports shadowed by a parameter or a local binding", async () => {
    const head = 'import { tax } from "./rates.js";';
    for (const body of [
      "function total(tax:any){return tax()}",
      "function total(){const tax=()=>0; return tax()}",
      "function total({tax}:any){return tax()}",
      "function outer(tax:any){const total=()=>tax()}",
      "function total(){return [1].map(tax=>tax())}",
    ]) {
      const refs = new Map<string,string[]>();
      await contracts("cart.ts", head + body, "total", ["tax"], refs);
      expect(refs.size).toBe(0);
    }
  });

  it("declines overloads, duplicate edit targets, shadowed callees and unrelated declarations", async () => {
    expect(await local("function step(a:number):number; function step(a:number){return a} function total(){return step(1)}")).toEqual([]);
    expect(await local("function step(){} class A {total(){step()}} class B {total(){step()}}")).toEqual([]);
    expect(await local("function step(){} function total(step:any){step()}")).toEqual([]);
    expect(await local("function other(){function step(){}} function total(){step()}")).toEqual([]);
    expect(await local("function step(){} function total(){obj.step()}")).toEqual([]);
  });

  it("returns only named, direct exports from the supplied snapshot", async () => {
    const source = [
      "export async function fetchPrice(path: string, scope?: string): Promise<number> { return run(path); }",
      "export type Details = { amount:number; tag?:string };",
      "export const join = (a: string, b: string = make()) => a+b;",
      "export default function main(){}",
      "function run(){}",
      'export { elsewhere } from "./another";',
      "export const config = { data: 'plaintext' };",
    ].join("\n");
    const names = ["fetchPrice","Details","join","main","run","elsewhere","config"];
    expect(await exportedContracts("rates.ts", source, names)).toEqual([
      "fetchPrice(path:string,scope?:string):Promise<number>", "Details{amount:number,tag?:string}", "join(a:string,b?:string)",
    ]);
    expect(await exportedContracts("rates.ts", source.replace("scope?", "region?"), ["fetchPrice"]))
      .toEqual(["fetchPrice(path:string,region?:string):Promise<number>"]);
  });

  it("omits secrets, literals, unsafe paths, malformed or oversized sources", async () => {
    const source = "export function fetchPrice(n:number){return 5} function total(){return fetchPrice(1)}";
    for (const path of ["../code.ts", "private/code.ts", "code.rs"])
      expect(await exportedContracts(path, source, ["fetchPrice"])).toEqual([]);
    for (const tail of [" const password='example';", " const bad = ", " ".repeat(192*1024)]) {
      expect(await local(source + tail)).toEqual([]);
      expect(await exportedContracts("cart.ts", source + tail, ["fetchPrice"])).toEqual([]);
    }
    expect(await local(source.replace("n:number", "n:'literal'"))).toEqual([]);
  });
});

it("prioritizes fields used by a direct caller and skips misleading default positions", async () => {
  const fields = new Set<string>();
  await contracts("src/a.ts", 'import {Line} from "./b"; function total(row:Line){return row.amount;}', "total", ["total"], new Map(), fields);
  const summary = await exportedContracts("src/b.ts",
    "export interface Line{a:number;b:number;c:number;d:number;e:number;f:number;amount:number}", ["Line"], fields);
  expect(summary[0]).toMatch(/^Line\{amount:number,/);
  expect(await local("function charge(scale=1, amount:number){} function total(){charge(1,2);}")).toEqual([]);
});
