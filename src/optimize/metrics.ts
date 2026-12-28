import { z } from "zod";

// Keep only counters. Reason labels are a closed set, never a message from a
// parser, a command or an exception. Store one outcome per command or pipe.
export const skipReason = z.enum([
  "short_log", "no_exact_repeat", "below_threshold", "non_zero_exit", "raw_requested",
  "sensitive_detected", "truncated", "conflicting_output_fields", "roundtrip_mismatch",
  "parse_error", "command_input_mismatch", "unsupported_compound", "unsupported_command", "oversized", "unsafe_output", "missing_permit",
  "read_unverified", "read_baseline", "read_reset",
]);
export type SkipReason = z.infer<typeof skipReason>;
const days = 31;
const count = z.number().int().nonnegative();
const totals = z.object({ folds: count, before: count, after: count, repeats: count }).strict();
const channel = totals.extend({
  commands: count, reasons: z.partialRecord(skipReason, count),
}).refine(c => c.after <= c.before &&
  c.commands === c.folds + Object.values(c.reasons).reduce((a, n) => a + n, 0));
const readCount = z.object({ folds: count, before: count, after: count }).strict()
  .refine(v => v.before >= v.after && (v.folds ? v.before > v.after : v.before === 0));
export type ReadKind = "duplicate" | "changed";
const channels = z.object({
  auto: channel, manual: channel, duplicate: readCount.optional(), changed: readCount.optional(),
}).strict();
type Channels = z.infer<typeof channels>;
function validParts({ auto, duplicate: a, changed: b }: Channels) {
  const left = (k: keyof z.infer<typeof readCount>) => auto[k] - (a?.[k] ?? 0) - (b?.[k] ?? 0);
  return left("folds") >= 0 && left("before") >= left("after") && left("after") >= 0;
}
const meta = { queries: count, last: count };
const counters = channels.extend({
  ...meta, legacy: totals.optional(),
  daily: z.record(z.iso.date(), channels.refine(validParts)).refine(d => Object.keys(d).length <= days),
}).refine(validParts);
type Counters = z.infer<typeof counters>;
type Channel = z.infer<typeof channel>;
type Outcome = (Omit<z.infer<typeof totals>, "folds"> & { kind?: ReadKind }) | SkipReason;

function emptyChannel(): Channel {
  return { commands: 0, folds: 0, before: 0, after: 0, repeats: 0, reasons: {} };
}
export function emptyCounters(): Counters {
  return { auto: emptyChannel(), manual: emptyChannel(), daily: {}, queries: 0, last: 0 };
}

// V2.0 stored only combined fold totals. Their origin and dates cannot be
// inferred. Preserve the values once without attributing them to either mode.
export const statsSchema = z.union([counters, totals.extend(meta).transform(({ queries, last, ...old }) => ({
  ...emptyCounters(), queries, last, ...(Object.values(old).some(Boolean) ? { legacy: old } : {}),
}))]);

function add(c: Channel, result: Outcome) {
  c.commands++;
  if (typeof result === "string") {
    c.reasons[result] = (c.reasons[result] ?? 0) + 1;
  } else {
    c.folds++;
    c.before += result.before;
    c.after += result.after;
    c.repeats += result.repeats;
  }
}

export function tally(stats: Counters, mode: "auto" | "manual", result: Outcome, now: number) {
  const date = new Date(now);
  const key = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
  const day = stats.daily[key] ??= { auto: emptyChannel(), manual: emptyChannel() };
  add(stats[mode], result);
  add(day[mode], result);
  if (typeof result !== "string" && result.kind) {
    for (const row of [stats, day]) {
      const part = row[result.kind] ??= { folds: 0, before: 0, after: 0 };
      part.folds++;
      part.before += result.before;
      part.after += result.after;
    }
  }
  if (typeof result !== "string") stats.last = now;
  // Keep the latest active local dates, independent of gaps or clock changes.
  const keys = Object.keys(stats.daily);
  if (keys.length > days) delete stats.daily[keys.sort()[0]];
}

function savings<T extends { before: number; after: number }>(c: T) {
  return { ...c, saved: c.before - c.after };
}
function summary({ auto, manual, legacy, duplicate, changed }: Channels & { legacy?: z.infer<typeof totals> }) {
  const empty = { before: 0, after: 0, folds: 0 };
  const logs = (k: keyof typeof empty) => auto[k] + manual[k] + (legacy?.[k] ?? 0)
    - (duplicate?.[k] ?? 0) - (changed?.[k] ?? 0);
  return savings({
    auto: savings(auto), manual: savings(manual),
    duplicate: savings(duplicate ?? empty), changed: savings(changed ?? empty),
    logs: savings({ folds: logs("folds"), before: logs("before"), after: logs("after") }),
    commands: auto.commands + manual.commands,
    folds: auto.folds + manual.folds + (legacy?.folds ?? 0),
    before: auto.before + manual.before + (legacy?.before ?? 0),
    after: auto.after + manual.after + (legacy?.after ?? 0),
    repeats: auto.repeats + manual.repeats + (legacy?.repeats ?? 0),
  });
}
export function report(stats: Counters) {
  return {
    ...summary(stats), queries: stats.queries, last: stats.last,
    ...(stats.legacy ? { legacy: savings(stats.legacy) } : {}),
    daily: Object.fromEntries(Object.keys(stats.daily).sort().map(d => [d, summary(stats.daily[d])])),
  };
}

// Eligible outputs include a safe first read and a valid but uneconomical
// result. Do not count protected, incomplete or unverified output as a target.
export function coverage({ commands, folds, reasons }: Pick<Channel, "commands" | "folds" | "reasons">) {
  const targeted = folds + (reasons.short_log ?? 0) + (reasons.no_exact_repeat ?? 0) +
    (reasons.below_threshold ?? 0) + (reasons.read_baseline ?? 0) + (reasons.roundtrip_mismatch ?? 0);
  return { targeted, observed: commands, folded: folds };
}
