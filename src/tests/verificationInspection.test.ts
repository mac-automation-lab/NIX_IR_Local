import { describe, expect, it } from "vitest";
import { commandInput } from "../optimize/commandInput.js";
import { commandCategory, eligibleCommand, evaluateTool } from "../optimize/logs.js";
import { expandLog } from "../optimize/logCodec.js";
import { inspectionMode, observeInspection, parseReadOnly } from "../optimize/readOnlyOutput.js";
import { reduceRead, restoreRead } from "../optimize/fileReads.js";

const sql = "git diff --check && grep -inE 'CREATE TABLE|REFERENCES|JSON' update.sql";
const wrap = (command: string, escape = "'\\''") => "/bin/zsh -lc '" + command.replaceAll("'", escape) + "'";
const rows = Array.from({ length: 72 }, (_, i) => (100 + i) + ":  order_id BIGINT NOT NULL REFERENCES purchase_orders(order_id),\r\n").join("") +
  "200:  audit_id INTEGER REFERENCES audit_events(id)";
const event = (cmd: string, stdout = rows, flags = {}, input = {}) => ({
  cwd: "/workspace", tool_name: "Bash", tool_input: { cmd, ...input }, tool_response: { stdout, exit_code: 0, ...flags },
});

describe("literal validation and query plans", () => {
  it("accepts both rendered argv quote styles but never shell interpolation, trailing arguments or conflicting aliases", async () => {
    for (const cmd of [wrap(sql), wrap(sql, "'\"'\"'")]) {
      expect(commandInput({ cmd, command: sql, argv: ["/bin/zsh", "-lc", sql] })).toEqual({ command: sql });
      expect(commandInput({ cmd, command: sql + "x" })).toEqual({ reason: "command_input_mismatch" });
      expect(await evaluateTool(event(cmd, "12:CREATE TABLE orders (\n"))).toEqual({ reason: "short_log" });
      for (const invalid of [cmd + " more", cmd + " && rm x", cmd + " \"$HOME\"", cmd.slice(0,-1),
        cmd.replace(" && ", "'$(pwd)' && "), wrap(cmd)])
        expect(commandInput({ cmd: invalid }), invalid).toHaveProperty("reason");
    }
  });

  it.each([
    "git diff --check -- update.sql &&\n  grep -inE '^CREATE[ ]+TABLE|REFERENCES|JSONB?' update.sql\n",
    "set -eu; git diff --check && grep -inE 'CREATE TABLE|REFERENCES|JSON' update.sql",
    "set -euo pipefail\ngit diff --check\nrg --color=never --no-heading -in -e 'CREATE TABLE' --regexp REFERENCES update.sql",
    "/usr/bin/git diff --check && /usr/bin/grep -in --extended-regexp -e 'CREATE TABLE' -e REFERENCES -- update.sql | head -n 90",
    "git diff --check; rg -in --column 'CREATE TABLE|REFERENCES|JSON' update.sql | sort -u",
  ])("shares scope and lossless row recognition for %s", async command => {
    expect(eligibleCommand(command)).toBe(true);
    expect(commandCategory(command)).toBe("search");
    expect(inspectionMode(command)).toBe("search");
    expect(parseReadOnly(command)).toEqual({ kind: "inspection", paths: [".","update.sql"] });
    expect(await evaluateTool(event(wrap(command)), async p => p !== "update.sql")).toEqual({ reason: "read_unverified" });
    const result = await evaluateTool(event(wrap(command)), async () => true);
    if ("reason" in result) throw Error(result.reason);
    expect(result.body).toContain("audit_events");
    expect(Buffer.from(expandLog(result.body))).toEqual(Buffer.from(rows));
    expect(result.before - result.after).toBeGreaterThanOrEqual(128);
    expect(result.after).toBeLessThanOrEqual(result.before * 0.8);
  });

  it("offers the numbered match codec only to query batches and silent diff checks", () => {
    const query = "rg -n marker migrations";
    expect(inspectionMode(query + " && grep -n marker update.sql")).toBe("search");
    expect(inspectionMode("git -C app diff --check && " + query)).toBe("search");
    for (const other of ["git diff --stat", "git status -sb", "rg --files migrations", "ls -la", "pwd"])
      expect(inspectionMode(other + " && " + query)).toBeUndefined();
  });

  it("leaves errors, scope mismatches, secret data and clipped output intact", async () => {
    const cmd = wrap(sql);
    expect(await evaluateTool(event(cmd, rows, {}, { workdir: "/other" }))).toEqual({ reason: "read_unverified" });
    expect(await evaluateTool(event(cmd, rows, {}, { max_output_tokens: 64 }))).toEqual({ reason: "truncated" });
    expect(await evaluateTool(event(cmd, rows, { output: "other" }))).toEqual({ reason: "conflicting_output_fields" });
    expect(await evaluateTool(event(cmd, rows, { stderr: "warning" }))).toEqual({ reason: "unsafe_output" });
    expect(await evaluateTool(event(cmd, rows, { exit_code: 1 }))).toEqual({ reason: "non_zero_exit" });
    expect(await evaluateTool(event(cmd, rows + "\napi_key=example"))).toEqual({ reason: "sensitive_detected" });
  });

  it("never treats an unverified stage as a validation query", () => {
    for (const suffix of [
      "rg -e marker -e --pre runner update.sql", "rg -e marker --pre script update.sql", "grep -e marker -f patterns update.sql",
      "rg -e marker --hidden update.sql", "grep -inE 'JSON' $FILE", "grep -inE 'JSON' ../update.sql",
      "rg --regexp pattern -- credentials.sql", "grep -e marker update.sql > file", "rg -e marker update.sql && rm file",
      "rg -e marker update.sql | sort -o file", "rg -e marker update.sql || true", "grep -e marker src &&",
    ]) {
      const command = "git diff --check &&\n " + suffix;
      expect(parseReadOnly(command), command).toBeUndefined();
      expect(eligibleCommand(command), command).toBe(false);
    }
  });

  it("retains non-repeated output on the first read and requires identical bytes on subsequent checks", async () => {
    const command = "set -e\ngit diff --check && grep -inE 'CREATE TABLE|REFERENCES|JSON' update.sql";
    const text = Array.from({length: 15}, (_,i) => i + ":CREATE TABLE orders_" + i + " (id int);\n").join("");
    const read = async (body: string) => {
      const result = await observeInspection({ ...event(command, body), tool_input: { command } }, async () => true);
      if (!result || "reason" in result) throw Error("missing inspection");
      return result;
    };
    const first = await read(text);
    const repeated = await reduceRead(await read(text), first.snapshot);
    if ("reason" in repeated) throw Error(repeated.reason);
    expect(restoreRead(text, repeated.feedback)).toBe(text);
    expect(await reduceRead(await read(text + "15:ALTER TABLE orders\n"), first.snapshot)).toEqual({ reason: "read_reset" });
  });
});
