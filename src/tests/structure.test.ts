import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { structure } from "../optimize/structure.js";

let root: string;
const project = "a".repeat(64);
const file = "src/billing.ts";
const rows = [
  'import { taxRate as rate } from "./rates";',
  'import { unused } from "./noise";',
  "const markup = 2;",
  "const other = 500;",
  "export function subtotal(cost: number) {",
  "  return cost * rate + markup;",
  "}",
  ...Array.from({ length: 480 }, (_, i) => "export const ignored" + i + " = true;"),
  "export const orderTotal = subtotal(99);",
];
const source = rows.join("\n");
const read = (input = source, symbols = ["subtotal"], path = file) => structure(root, project, path, input, symbols);
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "nix-ast-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("project symbol structure", () => {
  it("extracts the declaration, local dependencies, aliased import and a use site with original line numbers", async () => {
    const result = await read();
    expect(result).toMatchObject({ hits: ["subtotal"], imports: ["./rates"], partial: true, cached: false });
    expect(result.text).toContain("1:" + rows[0]);
    expect(result.text).toContain("3:const markup = 2;");
    expect(result.text).toContain("5:" + rows[4] + "\n6:" + rows[5] + "\n7:}");
    expect(result.text).toContain("488:export const orderTotal = subtotal(99);");
    expect(result.text).toContain("… omitted");
    expect(result.text).not.toMatch(/noise|other|ignored200/u);
    expect(await read()).toEqual({ ...result, cached: true });
    expect((await read(source, ["other"]))).toMatchObject({ hits: ["other"], cached: true });
    expect((await read(source, ["missing"]))).toMatchObject({ hits: [], text: "", partial: true });
  });

  it("handles methods, CRLF, TSX, Unicode identifiers and literal fallback without running code", async () => {
    const text = [
      "class Model {",
      "  합계() {",
      "    return this.count * 5;",
      "  }",
      "  count = 9;",
      "  malicious() { throw Error('must not run'); }",
      "}",
      "export const View = () => <span>Hello</span>;",
    ].join("\r\n");
    const method = await read(text, ["합계"], "ui.tsx");
    expect(method.text).toContain("2:  합계() {\n3:    return this.count * 5;\n4:  }");
    expect(method.text).toContain("5:  count = 9;");
    expect(method.text).not.toContain("malicious");
    expect((await read(text, ["View"], "ui.tsx")).text).toContain("8:export const View");
    expect((await read("def x():\r\n    return 5\r\n", ["x"], "s.py"))).toMatchObject({
      hits: ["x"], text: "1:def x():\n2:    return 5", partial: false,
    });
    expect((await read("const x = ", ["x"])).text).toBe("1:const x = ");
    expect((await read("def longer():", ["long", ".*"], "file.py")).text).toBe("");
    expect((await read("const other = 'subtotal'; // subtotal()")).text).toBe("");
    expect((await read("export const subtotal = () => 4;", ["subtotal"], "prices.mjs")).hits).toEqual(["subtotal"]);
  });

  it("caps bytes and lines, never truncating the middle of a source line", async () => {
    const out = await read("function subtotal() {\n" + "  const i = 1;\n".repeat(600) + "}");
    expect(out.partial).toBe(true);
    expect(out.text).toContain("1:function subtotal()");
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(6144);
    expect(out.text.split("\n").length).toBeLessThan(100);
    expect((await read("const subtotal = '" + "가".repeat(4000) + "';")).text).toBe("");
    expect((await read("const subtotal = " + " ".repeat(193 * 1024))).text).toBe("");
    expect((await read("export const subtotal = 1;\nconst password = 'test';")).text).toBe("");
    expect((await read(source, ["subtotal"], "../src/billing.ts")).text).toBe("");
    expect((await read(source, ["subtotal"], "private/billing.ts")).text).toBe("");
  });

  it("keeps only private digests and positions, invalidates changes and recovers from corrupt cache", async () => {
    const initial = await read();
    const dir = join(root, ".v3", project);
    const [name] = await readdir(dir);
    const path = join(dir, name);
    const json = await readFile(path, "utf8");
    expect(json).not.toMatch(/subtotal|billing|\.ts|markup|rates|amount|ignored/u);
    expect((await lstat(dir)).mode & 0o077).toBe(0);
    expect((await lstat(path)).mode & 0o077).toBe(0);
    const fresh = source.replace("return cost", "return 2 * cost");
    expect(await read(fresh)).toMatchObject({ cached: false, text: expect.stringContaining("return 2 * cost") });
    expect(await read(fresh)).toMatchObject({ cached: true });
    expect((await structure(root, "b".repeat(64), file, source, ["subtotal"])).cached).toBe(false);
    await writeFile(path, JSON.stringify({ ...JSON.parse(json), entries: [] }));
    expect(await read()).toEqual(initial);
    await writeFile(path, "broken");
    expect(await read()).toEqual(initial);
    await chmod(path, 0o644);
    expect(await read()).toEqual(initial);
    expect((await lstat(path)).mode & 0o777).toBe(0o644);
    await rm(path);
    const target = join(root, "other");
    await writeFile(target, "untouched", { mode: 0o600 });
    await symlink(target, path);
    expect(await read()).toEqual(initial);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe("untouched");
  });

  it("returns only current bytes under concurrent modifications and limits the per-project slot count", async () => {
    const snapshots = Array.from({ length: 8 }, (_, i) => "export const subtotal = " + i + ";");
    const results = await Promise.all(snapshots.map(input => read(input)));
    expect(results.map(r => r.text)).toEqual(snapshots.map(input => "1:" + input));
    for (let i = 0; i < 65; i++) await read(snapshots[0], ["subtotal"], "lib" + i + ".ts");
    expect((await readdir(join(root, ".v3", project))).length).toBeLessThanOrEqual(64);
  });

  it("does not traverse linked or public directories or use a path as a project key", async () => {
    const elsewhere = join(root, "other");
    await mkdir(elsewhere, { mode: 0o700 });
    await symlink(elsewhere, join(root, ".v3"));
    expect((await read()).cached).toBe(false);
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(join(root, ".v3"));
    await structure(root, "../other", file, source, ["subtotal"]);
    expect(await readdir(root)).toEqual(["other"]);
    await chmod(root, 0o755);
    await read();
    expect(await readdir(root)).toEqual(["other"]);
  });
});
