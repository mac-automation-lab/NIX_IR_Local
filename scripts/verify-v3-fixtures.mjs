import assert from "node:assert/strict";
import { randomInt } from "node:crypto";

// All tasks are synthetic. A pair reuses one fixture and identical prompts.
// The model decides whether to inspect local files and how to batch reads.
const method = "Use apply_patch for changes. Use the available context and any read-only local inspection you need. No other files or external tools.";

function single() {
  const old = randomInt(1500, 3900), next = randomInt(4500, 7200);
  const module = `export type Attempt = { status: number; retries: number; elapsedMs: number };

export function transientFailure(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

export function retryAllowed(a: Attempt): boolean {
  if (a.elapsedMs >= 60_000 || a.retries >= 6) return false;
  return transientFailure(a.status);
}

export function retryDelayMs(retries: number): number {
  const backoff = 250 * 2 ** Math.max(0, retries);
  return Math.min(${old}, backoff);
}

export function retryAt(a: Attempt, now: number): number | null {
  if (!retryAllowed(a)) return null;
  return now + retryDelayMs(a.retries);
}

export function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (!value?.trim()) return;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const when = Date.parse(value);
  if (Number.isFinite(when)) return Math.max(0, when - now);
}
`;
  return {
    before: { "limits.ts": module },
    after: { "limits.ts": module.replace(`Math.min(${old},`, `Math.min(${next},`) },
    value: next, hidden: [old],
    task: [
      `In limits.ts update retryDelayMs so its maximum delay is ${next} ms. Change only the cap literal in that function.`,
      method,
      "Reply only with the old and new caps, in that order, separated by a space.",
    ].join("\n"),
  };
}

function multi() {
  const a = randomInt(21, 39), b = randomInt(81, 99), next = randomInt(51, 79);
  const listing = `export type Sort = "created" | "title" | "updated";
export type ListOptions = { sort?: Sort; page?: number; limit?: number };

export function listPageSize(value?: number): number {
  if (value === undefined) return ${a};
  return Math.max(1, Math.min(100, Math.floor(value)));
}

export function pageOffset(options: ListOptions): number {
  const page = Math.max(1, options.page ?? 1);
  return (page - 1) * listPageSize(options.limit);
}

export function listQuery(options: ListOptions): URLSearchParams {
  const query = new URLSearchParams();
  query.set("sort", options.sort ?? "created");
  query.set("limit", String(listPageSize(options.limit)));
  query.set("offset", String(pageOffset(options)));
  return query;
}
`;
  const exports = `export type Format = "csv" | "json";
export type ExportOptions = { format: Format; pageSize?: number; cursor?: string };

export function exportPageSize(value?: number): number {
  if (value === undefined) return ${b};
  return Math.max(1, Math.min(500, Math.floor(value)));
}

export function exportQuery(options: ExportOptions): URLSearchParams {
  const query = new URLSearchParams();
  query.set("format", options.format);
  query.set("limit", String(exportPageSize(options.pageSize)));
  if (options.cursor) query.set("cursor", options.cursor);
  return query;
}

export function mediaType(format: Format): string {
  return format === "csv" ? "text/csv" : "application/json";
}
`;
  return {
    before: { "listing.ts": listing, "exports.ts": exports },
    after: {
      "listing.ts": listing.replace(`return ${a};`, `return ${next};`),
      "exports.ts": exports.replace(`return ${b};`, `return ${next};`),
    },
    value: next, hidden: [a, b],
    setup: `Remember that the next edit must set both default page sizes to ${next}. No tools or edits yet. Reply READY.`,
    task: [
      "Update the default page sizes in listPageSize in listing.ts and exportPageSize in exports.ts to the value from my previous message. Change only the two default literals.",
      method,
      "Reply only with the old listing default, old export default and new shared default, in that order, separated by spaces.",
    ].join("\n"),
  };
}

function control() {
  const next = randomInt(2, 10);
  const line = "export const revision = 1;";
  return {
    before: { "revision.ts": line + "\n" },
    after: { "revision.ts": line.replace("1", String(next)) + "\n" },
    value: next, hidden: [],
    task: [
      `Update revision.ts by changing the number in its only line from 1 to ${next}. That line is: ${line}`,
      method,
      "Reply only with the new number.",
    ].join("\n"),
  };
}

export function fixture(scenario) {
  const sample = { single, multi, control }[scenario]();
  const { setup, task, hidden, value } = sample;
  const prompts = setup ? [setup, task] : [task];
  if (setup) assert.ok(!task.includes(String(value)), "The shared value must come from the prior turn.");
  for (const n of hidden) assert.ok(!prompts.join("").includes(String(n)), "Old values must come from the workspace.");
  return { ...sample, prompts, wanted: [...hidden, value].join(" ") };
}
