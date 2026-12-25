import { describe, expect, it, vi } from "vitest";
import { reduceRead, restoreRead } from "../optimize/fileReads.js";
import { observeInspection, parseReadOnly } from "../optimize/readOnlyOutput.js";

describe("read-only command recognition", () => {
  it.each([
    ["ls -la", ["."]],
    ["git diff --check && git diff --stat && git status --short", ["."]],
    ["pwd && git -C app status --short --branch && ls -la ./app/", [".", "app"]],
    ["git status --short && git -C src ls-files", [".", "src"]],
    ["git status -sb;rg -n 'route|handler' src\nls -la docs", [".", "src", "docs"]],
    ["grep -rn marker ./src/; ls -1 'app files'", ["src", "app files"]],
    ["rg -n 'route|handler' ./src/ | head -n 40", ["src"]],
    ['grep -rnE "한글|two words" src README.md | tail -30', ["src", "README.md"]],
    ["rg --files src | tail -n 20", ["src"]],
    ["ls -1 'app files' | head", ["app files"]],
  ] as const)("checks each operand of %s", (command, paths) => {
    expect(parseReadOnly(command)).toEqual({ kind: "inspection", paths });
  });

  it("delegates ordered literal cat sequences to file verification only", async () => {
    const command = "cat ./a.txt && cat 'file b.md' a.txt";
    expect(parseReadOnly(command)).toEqual({ kind: "files", paths: ["a.txt", "file b.md", "a.txt"] });
    const accept = vi.fn(async () => true);
    expect(await observeInspection(event(command), accept)).toBeUndefined();
    expect(accept).not.toHaveBeenCalled();
  });

  it("refuses writes, expansions, alternate inputs, private paths, raw modes and ambiguous commands", () => {
    for (const cmd of [
      "cp a b", "sips a.png --out b.png", "ls && rm a", "ls | sh", "ls | tail -n 2 file",
      "ls | head -n 2 && git status", "ls > x", "ls < x", "ls ; pwd", "ls || pwd", "ls\npwd",
      "ls $(pwd)", "ls $HOME", "ls `pwd`", "ls ~/src", "ls *", "ls a\\ b", "ls 'ab'cd",
      "ls /", "ls .//", "ls ../src", "ls 'app/../tmp'", "ls .ssh", "ls app/.env", "ls app/key.pem",
      "git diff --no-index", "git diff --output=out", "git -C /tmp status", "git status --raw", "git -c x=y status", "git -C app add .",
      "rg --pre tool foo", "rg --files --hidden", "rg -n 'foo|bar' --raw", "rg -n 'foo|bar",
      "grep -f pattern src", "grep -n foo --exclude=bar", "grep -n foo credentials.txt",
      "cat a.txt && cat -- b.txt", "cat a.txt /tmp/b.txt", "cat a.txt && ls", "cat a.txt | tail",
      "cat a.txt", "cat a.txt tokens.json", "ls &&", "ls && && ls", "ls |", "ls | tail -n 0",
      "ls && ".repeat(9) + "ls", "ls " + "a".repeat(1100),
    ]) expect(parseReadOnly(cmd), cmd).toBeUndefined();
  });
});

function event(command: string) {
  return { cwd: "/project", tool_name: "Bash", tool_input: { command },
    tool_response: { stdout: Array.from({ length: 40 }, (_, i) => `src/view/widget-${i}.ts\n`).join(""), exit_code: 0 } };
}

async function read(input: Record<string, unknown>) {
  const result = await observeInspection(input, async () => true);
  if (!result || "reason" in result || !result.inspection) throw Error("inspection not observed");
  return result;
}

describe("exact inspection output", () => {
  it("fails closed if any target is excluded or cannot be checked", async () => {
    const input = event("ls ./src/ && git -C app status --short");
    const accepted = vi.fn(async (path: string) => path !== "app");
    expect(await observeInspection(input, accepted)).toEqual({ reason: "read_unverified" });
    expect(accepted.mock.calls).toEqual([["src"], ["app"]]);
    expect(await observeInspection(input, async () => { throw Error(); })).toEqual({ reason: "read_unverified" });
  });

  it("keys already returned output by command and cwd, with no filesystem lookup", async () => {
    const input = event("ls -1 src");
    const { key } = await read(input);
    expect((await read(input)).key).toBe(key);
    expect((await read({ ...input, cwd: "/other" })).key).not.toBe(key);
    expect((await read(event("rg --files src"))).key).not.toBe(key);
  });

  it("restores identical bytes only and requests a fresh baseline on any change", async () => {
    const input = event("rg --files src | head -n 40");
    const base = await read(input);
    const copy = await read({ ...input, tool_response: base.text });
    const reduction = await reduceRead(copy, base.snapshot);
    if ("reason" in reduction) throw Error(reduction.reason);
    expect(reduction.kind).toBe("duplicate");
    expect(reduction.after).toBeLessThan(reduction.before);
    expect(restoreRead(base.text, reduction.feedback)).toBe(copy.text);
    expect(reduction.feedback).not.toContain("widget");
    expect(JSON.stringify(base.snapshot)).not.toContain("widget");
    const changed = await read({ ...input, tool_response: base.text.slice(0, -1) });
    expect(await reduceRead(changed, base.snapshot)).toEqual({ reason: "read_reset" });
    expect(() => restoreRead(changed.text, reduction.feedback)).toThrow();
    expect(await reduceRead({ ...copy, text: changed.text }, base.snapshot)).toEqual({ reason: "roundtrip_mismatch" });
  });

  it("never seeds a match with partial, ambiguous or sensitive output", async () => {
    const input = event("ls -la");
    const { stdout } = input.tool_response;
    const accepted = async () => true;
    for (const [tool_response, reason] of [
      [{ stdout, output: "other", exit_code: 0 }, "conflicting_output_fields"],
      [{ stdout, exit_code: 1 }, "non_zero_exit"],
      [{ stdout, stderr: "warning", exit_code: 0 }, "unsafe_output"],
      [{ stdout, truncated: true, exit_code: 0 }, "truncated"],
      [{ stdout }, "parse_error"],
      ["Output truncated\n" + stdout, "truncated"],
      ["Exit code: 1\n" + stdout, "unsafe_output"],
      ["NIX-IR identical output " + stdout, "unsafe_output"],
      ["password=secret\n" + stdout, "sensitive_detected"],
      [stdout.repeat(26), "oversized"],
      ["short", "below_threshold"],
    ] as const) expect(await observeInspection({ ...input, tool_response }, accepted)).toEqual({ reason });
    const tool_input = { ...input.tool_input, max_output_tokens: 128 };
    expect(await observeInspection({ ...input, tool_input }, accepted)).toEqual({ reason: "truncated" });
    expect(await observeInspection({ ...input, tool_input: { ...tool_input, workdir: "/other" } }, accepted))
      .toEqual({ reason: "read_unverified" });
  });
});
