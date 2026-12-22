import { randomUUID } from "node:crypto";
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionSnapshot, usage } from "../optimize/usage.js";

const stamp = "2026-02-28T22:03:47.000Z";
const hex = Date.parse(stamp).toString(16).padStart(12, "0");
const id = hex.slice(0, 8) + "-" + hex.slice(8) + "-7000-9000-111111111111";
const event = (type: string, data: Record<string, unknown> = {}) =>
  JSON.stringify({ timestamp: stamp, ordinal: 123, type: "event_msg", payload: { type, ...data } }) + "\n";
const tokens = (input: number, cached: number, output: number, extra: object = {}) =>
  event("token_count", { info: {
    total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, ...extra },
    last_token_usage: { input_tokens: 900, output_tokens: 222 },
  } });
const start = (key: string) => event("task_started", { turn_attribution: { turn_id: key }, turn_id: key });
const end = (key: string) =>
  event("task_complete", { root_turn_id: key, turn_id: key, last_agent_message: "private answer" });
const base = tokens(100, 60, 10, { reasoning_output_tokens: 8, total_tokens: 110 });
const first = { input: 100, cached: 60, output: 10, uncached: 40, total: 110 };
const next = tokens(145, 100, 15);
const second = { input: 145, cached: 100, output: 15, uncached: 45, total: 160 };
const diff = { input: 45, cached: 40, output: 5, uncached: 5, total: 50 };
const completed = base + start("one") + next + end("one");
const raw = (u: typeof first) => ({
  input_tokens: u.input, cached_input_tokens: u.cached, output_tokens: u.output,
  reasoning_output_tokens: 1, total_tokens: u.total,
});
const record = (response: string, turn: string, thread: typeof first, current: typeof first,
                extra: Record<string, unknown> = {}) => JSON.stringify({
  timestamp: stamp, ordinal: 123, type: "token_usage_record",
  payload: { thread_id: id, session_id: id, response_id: response, turn_id: turn, root_turn_id: turn,
    model: "synthetic", thread_token_usage: raw(thread), turn_token_usage: raw(current), usage: raw(current), ...extra },
}) + "\n";
const initial = record("a", "one", first, first);
const following = record("b", "two", second, diff);
const source = "thread_token_usage";

describe("snapshot of a local Codex rollout", () => {
  let home: string, dir: string, file: string;
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "local-usage-")));
    dir = join(home, "sessions", "2026", "02", "28");
    await mkdir(dir, { recursive: true });
    file = join(dir, "rollout-2026-02-28T22-03-47-" + id + ".jsonl");
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  const read = async (data: string) => {
    await writeFile(file, data);
    return usage(id, home);
  };

  it("reports only fully covered native response counts, deduplicated and completed", async () => {
    const last = record("b", "one", second, second, { usage: raw(diff) });
    await read(start("one") + initial + last + last + end("one") + start("two"));
    expect((await sessionSnapshot(id, home))?.completed).toEqual({ id:"one", at:Date.parse(stamp), responses:2 });
    await read(start("one") + last + end("one"));
    expect((await sessionSnapshot(id, home))?.completed).toEqual({ id:"one", at:Date.parse(stamp) });
    await read(start("one") + initial);
    expect((await sessionSnapshot(id, home))?.completed).toBeUndefined();
  });

  it("prefers native thread totals over stale or incompatible legacy notifications in either order", async () => {
    const expected = { ...second, source };
    expect(await read(base + following + base)).toEqual(expected);
    expect(await read(event("token_count", { info: {} }) + following + tokens(999, 0, 2))).toEqual(expected);
    expect(await read(following.replace('"ordinal":123,', "") + event("token_count", { info: null }))).toEqual(expected);
  });

  it("uses native turn totals for a first turn, repeated responses, compaction and a running task", async () => {
    const firstDone = start("one") + initial + base + end("one");
    expect(await read(firstDone)).toEqual({ ...first, source, lastCompleted: first });
    const running = firstDone + start("two") + following + initial + following + next;
    const current = { ...second, source, lastCompleted: first };
    expect(await read(running)).toEqual(current);
    expect(await read(running + event("turn_aborted"))).toEqual(current);
    expect(await read(running + end("two"))).toEqual({ ...second, source, lastCompleted: diff });
    const last = record("b", "one", second, second, { usage: raw(diff) });
    const whole = start("one") + initial + '{"type":"compacted","payload":{}}\n' + last + last + end("one");
    expect(await read(whole)).toEqual({ ...second, source, lastCompleted: second });
  });

  it("does not report an unpaired or different task as completed", async () => {
    const expected = { ...second, source };
    expect(await read(following + end("two"))).toEqual(expected);
    expect(await read(start("one") + following + end("one"))).toEqual(expected);
    expect(await read(start("two") + following + end("one"))).toEqual(expected);
  });

  it("ignores records from other sessions and lookalikes in other envelopes", async () => {
    const quoted = event("user_message", { message: following }) +
      event("token_usage_record", JSON.parse(following).payload) +
      following.replace('"type":"token_usage_record"', '"type":"response_item"');
    expect(await read(base + quoted)).toEqual(first);
    for (const key of ["thread_id", "session_id"]) {
      const foreign = record("b", "two", second, diff, { [key]: randomUUID() });
      expect(await read(foreign + base)).toBeUndefined();
      expect(await read(initial + foreign)).toEqual({ ...first, source });
      expect(await read(foreign + following)).toEqual({ ...second, source });
    }
  });

  it("uses only flushed native records across block boundaries and oversized unrelated data", async () => {
    const long = event("user_message", { message: "a".repeat(256 * 1024 - 350) });
    expect(await read(long + initial + following.slice(0, -1))).toEqual({ ...first, source });
    await appendFile(file, "\n");
    expect(await usage(id, home)).toEqual({ ...second, source });
    expect(await read(initial + following.slice(0, 180))).toEqual({ ...first, source });
  });

  it("reports cumulative native totals when earlier responses fall outside the scan window", async () => {
    await writeFile(file, initial);
    await truncate(file, 33 * 1024 * 1024);
    await appendFile(file, "\n" + start("two") + following + end("two"));
    expect(await usage(id, home)).toEqual({ ...second, source, lastCompleted: diff });
  });

  it.each([
    { thread_token_usage: { ...raw(second), total_tokens: 99 } },
    { thread_token_usage: { ...raw(second), cached_input_tokens: 900 } },
    { thread_token_usage: { ...raw(second), output_tokens: -1 } },
    { thread_token_usage: null }, { usage: raw(second) }, { turn_token_usage: null },
    { turn_token_usage: { ...raw(second), cached_input_tokens: 10 } },
    { response_id: null }, { turn_id: "" }, { model: "x".repeat(70_000) },
  ])("rejects invalid native counters or envelopes instead of showing stale fallback (%#)", async extra => {
    expect(await read(base + record("a", "one", second, diff, extra))).toBeUndefined();
  });

  it("rejects contradictory native totals or broken complete metadata lines", async () => {
    expect(await read(following + initial)).toBeUndefined();
    expect(await read(start("one") + initial + record("b", "one", second, diff))).toBeUndefined();
    expect(await read(base + '{"type":"token_usage_record","payload":null}\n')).toBeUndefined();
    expect(await read(initial + following.slice(0, 160) + "\n")).toBeUndefined();
  });

  it("uses cumulative counters once, including cache hits and reasoning exactly once", async () => {
    const log = base + base + start("x") + tokens(140, 99, 12) + next + next + end("x");
    expect(await read(log)).toEqual({ ...second, lastCompleted: diff });
    expect(await readFile(file, "utf8")).toBe(log);
  });

  it("handles older envelopes, late notifications and partially flushed JSONL", async () => {
    const lines = completed.replaceAll('"ordinal":123,', "") + event("token_count", { info: null });
    expect(await read(lines + '{"type":"event_msg","payload":{"type":"token_count",')).toEqual({
      ...second, lastCompleted: diff,
    });
    expect(await read(base + next.slice(0, -1))).toEqual(first);
    await appendFile(file, "\n");
    expect(await usage(id, home)).toEqual(second);
  });

  it("keeps the previous completed task separate from an in-flight or aborted task", async () => {
    const log = completed + start("two") + tokens(155, 100, 17);
    const expected = { input: 155, cached: 100, output: 17, uncached: 55, total: 172, lastCompleted: diff };
    expect(await read(log)).toEqual(expected);
    expect(await read(log + event("turn_aborted"))).toEqual(expected);
    expect(await read(log + end("two"))).toEqual({
      ...expected, lastCompleted: { input: 10, cached: 0, output: 2, uncached: 10, total: 12 },
    });
  });

  it.each([
    start("one") + next + end("one"),
    base + start("one") + next + end("other"),
    base + start("one") + event("context_compacted") + next + end("one"),
    base + start("one") + '{"type":"compacted","payload":{"message":"skip"}}\n' + next + end("one"),
    base + start("one") + tokens(10, 0, 1) + next + end("one"),
    completed + start("two") + end("two"),
  ])("omits ambiguous or unobserved task deltas (%#)", async data => {
    expect(await read(data)).toEqual(second);
  });

  it("ignores user and tool data, including quoted envelopes and lines crossing read blocks", async () => {
    const pretend = tokens(999, 888, 777);
    const large = "가".repeat(180_000);
    const log = base + event("user_message", { message: pretend }) +
      JSON.stringify({ type: "response_item", payload: JSON.parse(pretend), content: large }) + "\n" +
      start("one") + next + event("task_complete", { turn_id: "one", last_agent_message: large });
    expect(await read(log)).toEqual({ ...second, lastCompleted: diff });
  });

  it.each([
    "", event("task_complete"), event("token_count", { info: {} }),
    event("token_count", { info: { total_token_usage: { input_tokens: 5, output_tokens: 2 } } }),
    tokens(-1, 0, 0), tokens(3, 4, 1), tokens(10, 1, 1.5),
    tokens(20, 1, 1, { total_tokens: 99 }), tokens(Number.MAX_SAFE_INTEGER, 0, 10),
    base + tokens(1, 2, 3), base + event("token_count", { info: "x".repeat(70_000) }),
    base + '{"type":"event_msg","payload":{"type":"token_count",\n',
  ])("reports unsupported metadata as unavailable (%#)", async data => {
    expect(await read(data)).toBeUndefined();
  });

  it("allows date boundaries without reading a different session or guessing among duplicates", async () => {
    await writeFile(join(dir, "rollout-2026-02-28T23-13-55-" + randomUUID() + ".jsonl"), next);
    const alt = join(home, "sessions", "2026", "03", "01");
    await mkdir(alt, { recursive: true });
    await writeFile(join(alt, "rollout-2026-03-01T07-03-47-" + id + ".jsonl"), base);
    expect(await usage(id, home)).toEqual(first);
    expect(await read(next)).toBeUndefined();
  });

  it("rejects session path injection, writable metadata, hardlinks, and symlinks", async () => {
    await writeFile(file, base);
    for (const invalid of ["", "../" + id, id + "/../x", id + ".jsonl", ".*"]) {
      expect(await usage(invalid, home)).toBeUndefined();
    }
    expect(await usage(id, ".")).toBeUndefined();
    await chmod(file, 0o666);
    expect(await usage(id, home)).toBeUndefined();
    await chmod(file, 0o600);
    const other = join(home, "outside");
    await rename(file, other);
    await link(other, file);
    expect(await usage(id, home)).toBeUndefined();
    await rm(file);
    await symlink(other, file);
    expect(await usage(id, home)).toBeUndefined();
    await rm(file);
    await rename(other, file);
    await rename(dir, other);
    await symlink(other, dir);
    expect(await usage(id, home)).toBeUndefined();
  });
});
