import { describe, expect, it, vi } from "vitest";
import { countTokens } from "../benchmark/tokens.js";
import { reduceRead, restoreRead } from "../optimize/fileReads.js";
import { expandListing } from "../optimize/listing.js";
import { expandLog } from "../optimize/logCodec.js";
import { commandCategory, eligibleCommand, evaluateTool } from "../optimize/logs.js";
import { coverage, emptyCounters, tally } from "../optimize/metrics.js";
import { inspectionMode, observeInspection, parseReadOnly } from "../optimize/readOnlyOutput.js";

const list = "rg --files -g '*.ts' src | sort | head -n 60";
const find = "find . -maxdepth 8 -type f -name '*.ts' -print";
const search = "rg -n -S -g '*.ts' 'orderDetail|subtotal' src | sort -u | head -n60";
const diff = "git -C app diff --cached -- src/x.ts";
const listing = Array.from({ length: 60 }, (_, i) =>
  "src/shared/features/inventory/order/detail/widgets/card-" + (100 + i) + ".ts").join("\r\n");
const matches = Array.from({ length: 60 }, (_, i) =>
  "src/cart.ts:" + (100 + i) + ":const orderDetail = new PurchaseListBuilder().buildFromBucket(rows);\n").join("");
const event = (command: string, stdout: string, input = {}) => ({
  tool_name: "Bash", cwd: "/workspace", tool_input: { command, ...input }, tool_response: { exit_code: 0, stdout },
});

describe("scoped inspection pipelines", () => {
  it.each([
    [list, "listing", ["src"]],
    [find, "listing", ["."]],
    ["/usr/bin/find '자료 폴더' -mindepth 1 -iname '*.md' | sort -r", "listing", ["자료 폴더"]],
    ["/opt/homebrew/bin/rg --files --glob '*.tsx' app/src docs|sort|uniq|tail -n20", "listing", ["app/src", "docs"]],
    [search, "search", ["src"]],
    ["rg -n -A 2 -B3 -m10 'render(Component|View)' src docs | sed -n '11,60p'", "search", ["src", "docs"]],
    ["/usr/bin/grep --line-number --fixed-strings -- '주문 수' ./app/a.ts | uniq -c", "search", ["app/a.ts"]],
    [diff, undefined, ["app", "app/src/x.ts"]],
    ["git --no-pager -C app diff --no-color -U4 HEAD -- ./src/x.ts docs/", undefined, ["app", "app/src/x.ts", "app/docs"]],
  ] as const)("extracts all operands independently of patterns and filters in %s", (command, mode, paths) => {
    expect(parseReadOnly(command)).toEqual({ kind: "inspection", paths });
    expect(inspectionMode(command)).toBe(mode);
    expect(commandCategory(command)).toBe("search");
  });

  it("restores the bytes in returned order after a profitable listing or numbered search", async () => {
    for (const [command, text, restore] of [
      [list, listing, expandListing], [find, listing.replaceAll("src/", "./src/"), expandListing],
      [search, matches.replace(":136:", ":136:subtotal 변경 "), expandLog],
    ] as const) {
      const result = await evaluateTool(event(command, text), async () => true);
      if ("reason" in result) throw Error(command + " was skipped for " + result.reason);
      expect(Buffer.from(restore(result.body))).toEqual(Buffer.from(text));
      expect(result.before).toBe(countTokens(text));
      expect(result.after).toBe(countTokens(result.feedback));
      expect(result.before - result.after).toBeGreaterThanOrEqual(128);
      expect(result.feedback).toContain(command === search ? "subtotal 변경" : "[NIX-IR path prefix ");
    }
  });

  it("keeps search flags and filters from bypassing file or shell restrictions", () => {
    for (const command of [
      "rg --files --glob '*.ts' ../src | sort", "rg --files -g *.ts src", "rg --files -g 'src/*.ts' src",
      "rg --files --glob '*.pem' src", "rg --files src/private", "rg -n -g '*.kdbx' value src",
      "rg -n -g '*.ts' --pre helper foo src", "rg -n --hidden foo src | head -n 10",
      "rg -n -g '*.ts' foo src | sort -o result.txt", "rg --files src | sort /tmp/list",
      "rg --files src | uniq input.txt", "rg -n marker src | sed -n '1,20w out'",
      "rg -n marker src | sed -n '20,10p'", "rg --files src | sort | uniq | uniq | head -12",
      "rg --files src | sort | tee output", "rg --files src | sort && rm file",
      "find . -maxdepth 2 -type f -delete", "find . -name '*.pem'", "find . -type f -exec cat {}",
      "find -L . -type f", "find . -name '*.ts' -fprint out", "find . -maxdepth 2 | xargs cat",
      "git -C ../app diff --cached -- src/x.ts", "git -C app diff --cached -- ../other.ts",
      "git -C app diff --cached -- src/credentials.ts", "git -C app diff --output=copy -- src/x.ts",
    ]) {
      expect(parseReadOnly(command), command).toBeUndefined();
      expect(eligibleCommand(command), command).toBe(false);
    }
  });

  it("checks a pipeline's working directory, scopes and output cap before replacing a first result", async () => {
    for (const [command, text, path] of [[list, listing, "src"], [find, listing, "."], [search, matches, "src"]]) {
      const accepts = vi.fn(async (operand: string) => operand !== path);
      expect(await evaluateTool(event(command, text), accepts), command).toEqual({ reason: "read_unverified" });
      expect(accepts).toHaveBeenCalledWith(path);
      expect(await evaluateTool(event(command, text, { workdir: "/other" }))).toEqual({ reason: "read_unverified" });
      expect(await evaluateTool(event(command, text, { max_output_tokens: 10 }))).toEqual({ reason: "truncated" });
    }
  });

  it("requires matching Git diff arguments, output and nested scope to reference an earlier result", async () => {
    const body = "diff --git a/src/x.ts b/src/x.ts\n@@ -1,1 +1,30 @@\n" +
      Array.from({ length: 30 }, (_, n) => "+export const total" + n + " = " + n + ";\n").join("");
    const denied = vi.fn(async (path: string) => path !== "app/src/x.ts");
    expect(await observeInspection(event(diff, body), denied)).toEqual({ reason: "read_unverified" });
    expect(denied.mock.calls.flat()).toEqual(["app", "app/src/x.ts"]);
    const inspect = async (command: string, text: string) => {
      const read = await observeInspection(event(command, text), async () => true);
      if (!read || "reason" in read) throw Error("Missing inspection");
      return read;
    };
    const first = await inspect(diff, body);
    expect((await inspect(diff.replace("--cached ", ""), body)).key).not.toBe(first.key);
    const copy = await reduceRead(await inspect(diff, body), first.snapshot);
    if ("reason" in copy) throw Error(copy.reason);
    expect(copy.feedback).toContain("NIX-IR identical output");
    expect(restoreRead(body, copy.feedback)).toBe(body);
    expect(await reduceRead(await inspect(diff, body.replace("total3", "updated")), first.snapshot))
      .toEqual({ reason: "read_reset" });
  });
});

it("separates observed, eligible and folded automatic requests without counting manual savings", () => {
  const stats = emptyCounters();
  expect(coverage(stats.auto)).toEqual({ observed: 0, targeted: 0, folded: 0 });
  for (const reason of ["read_baseline", "short_log", "below_threshold", "no_exact_repeat", "roundtrip_mismatch",
    "unsupported_command", "unsupported_compound", "command_input_mismatch", "read_unverified", "truncated",
    "non_zero_exit", "sensitive_detected", "raw_requested", "read_reset", "parse_error"] as const)
    tally(stats, "auto", reason, 0);
  const reduction = { before: 600, after: 150, repeats: 17 };
  tally(stats, "auto", reduction, 0);
  tally(stats, "auto", { ...reduction, kind: "duplicate" }, 0);
  tally(stats, "manual", reduction, 0);
  expect(coverage(stats.auto)).toEqual({ observed: 17, targeted: 7, folded: 2 });
});
