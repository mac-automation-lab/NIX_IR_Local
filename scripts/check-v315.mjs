import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { checkReport, metadata as prior } from "./check-v314.mjs";

export const metadata = { ...prior, versions: {base: "3.14.0", candidate: "3.15.0"} };

export function verify(data) {
  return checkReport(data, metadata);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv.length <= 3);
  const path = process.argv[2] ?? new URL("../benchmarks/v3.15-live.json", import.meta.url);
  const data = JSON.parse(await readFile(path, "utf8"));
  console.log(JSON.stringify({verified: true, ...verify(data)}));
}
