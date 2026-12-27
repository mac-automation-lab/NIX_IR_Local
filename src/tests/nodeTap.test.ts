import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setAll, setCompression, setOptimization } from "../auto/bindings.js";
import { countTokens } from "../benchmark/tokens.js";
import { lifecycle, submitted } from "../optimize/hooks.js";
import * as codec from "../optimize/logCodec.js";
import { evaluateTool } from "../optimize/logs.js";
import { expandNodeTap, packNodeTap } from "../optimize/nodeTap.js";
import { active, Project } from "../optimize/project.js";

const names = ["합계 확인 🎉", "  preserves spaces  ", "issue \\#19", "same", "same"];
const times = ["0.75125", "0.14625", "0.042584", "1", "10.000001"];
const source = [
  "TAP version 13",
  ...names.flatMap((name, index) => [
    "# Subtest: " + name, "ok " + (index + 1) + " - " + name,
    "  ---", "  duration_ms: " + times[index], "  ...",
  ]),
  "1..5", "# tests 5", "# suites 0", "# pass 5", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0",
  "# duration_ms 15.570875", "",
].join("\n");

describe("Node TAP success blocks", () => {
  it.each([source, source.replaceAll("\n", "\r\n"), source.trimEnd(), "wrapper\n" + source + "warning\n"])(
    "keeps names, durations, counters and line endings byte-exact (%#)", raw => {
      const packed = packNodeTap(raw)!;
      expect(packed.repeats).toBe(names.length - 1);
      expect(packed.body.length).toBeLessThan(raw.length);
      const restored = expandNodeTap(packed.body, raw.length);
      expect(Buffer.from(restored).equals(Buffer.from(raw))).toBe(true);
      const normalized = packed.body.replaceAll("\r\n", "\n");
      names.forEach((name, i) => expect(normalized).toContain("ok " + (i + 1) + " " + times[i] + " " + name + "\n"));
      expect(normalized).toContain(source.slice(source.indexOf("1..5")).trimEnd());
    });

  it.each([
    ["TAP version 13", ""], ["ok 2 - ", "not ok 2 - "], ["ok 2 - ", "ok 2 - different "],
    ["ok 2 - ", "ok 3 - "], ["ok 4 - same", "ok 4 - same # SKIP"], ["  ---", "  ---\n  type: test"],
    ["# pass 5", "# pass 4"], ["# fail 0", "# fail 1"], ["# suites 0", "# suites 1"],
    ["# skipped 0", "# skipped 1"], ["# tests 5", "# tests 7"], ["  ...\n", "  ...\r\n"],
    ["0.75125", "NaN"], ["# Subtest:", "# warning\n# Subtest:"], ["# duration_ms", "# truncated"],
  ])("declines unsupported input (%#)", (needle, replacement) => {
    const raw = source.replace(needle, replacement);
    expect(packNodeTap(raw)).toBeUndefined();
    expect(expandNodeTap(raw, raw.length)).toBe(raw);
  });

  it("rejects malformed, nested, truncated or over-budget markers", () => {
    const { body } = packNodeTap(source)!;
    for (const bad of [
      body.replace("x5", "x9999"), body.replace("ok 3 ", "ok 2 "), body.replace("ok 2 ", "unknown "),
      body.replace("0.75125", "-2"), body.replace("same", "[NIX-IR copy lines 1-2 x3]"),
      body.replace("ok 4 1 same\n", ""), body.replace("1..5", "extra\n1..5"), body.slice(0, -20),
      body + "[NIX-IR TAP fake]\n",
    ]) expect(() => expandNodeTap(bad, 196608)).toThrow();
    expect(packNodeTap(body)).toBeUndefined();
    expect(() => expandNodeTap(body, source.length - 1)).toThrow();
    expect(() => expandNodeTap(body, Number.NaN)).toThrow();
    expect(expandNodeTap(body, source.length)).toBe(source);
  });
});

const plain = [
  "TAP version 13",
  ...Array.from({ length: 10 }, (_, i) => {
    const title = "예약 가능한 시간대 검증 " + (i+1);
    return "# Subtest: " + title + "\nok " + (i+1) + " - " + title + "\n  ---\n  duration_ms: 0.01234\n  ...";
  }),
  "1..10", "# tests 10", "# suites 0", "# pass 10", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0",
  "# duration_ms 16.570875", "",
].join("\n");
const chain = "node --check app.js && node --test && node --check lib/core.cjs";
const event = (tool_response: unknown, command = chain, extra = {}) => ({
  tool_name: "Bash", cwd: "/repo", tool_input: {command, ...extra}, tool_response,
});

const gitChecks = "node --test && node --check app.js && git diff --check && git status --short";
const status = " M app.js\nA  tests/app.test.js\n?? new files/\n";

describe("Node TAP with Git checks", () => {
  it("retains the exact status block and exit in every command order", async () => {
    const stages = gitChecks.split(" && ");
    for (const first of stages) for (const second of stages) for (const third of stages) {
      const order = new Set([first, second, third]);
      if (order.size !== 3) continue;
      const command = [...order, ...stages.filter(step => !order.has(step))].join(" && ");
      const before = command.indexOf("git status") < command.indexOf("node --test");
      const output = before ? status + plain : plain + status;
      const checked: string[] = [];
      const result = await evaluateTool(event({exit_code:0, output}, command), async path => {
        checked.push(path);
        return true;
      });
      if ("reason" in result) throw new Error(command + " " + result.reason);
      expect(checked).toEqual(["app.js", "tests/app.test.js", "new files"]);
      expect(result.feedback).toContain("Exit 0.");
      expect(result.body).toContain("[NIX-IR TAP ");
      expect(before ? result.body.startsWith(status) : result.body.endsWith(status)).toBe(true);
      expect(Buffer.from(codec.expandLog(result.body))).toEqual(Buffer.from(output));
      expect(result.after).toBe(countTokens(result.feedback));
      expect(result.after).toBeLessThanOrEqual(Math.min(result.before - 128, result.before * 0.8));
    }
  });

  it("retains explicit metadata, unknown exit and clean working tree results", async () => {
    for (const raw of [plain, plain + status, ("Exit code: 0\n" + plain + status).replaceAll("\n", "\r\n")]) {
      const result = await evaluateTool(event(raw, gitChecks));
      if ("reason" in result) throw new Error(result.reason);
      expect(result.feedback).toContain(raw.startsWith("Exit") ? "Exit code: 0" : "Exit not reported.");
      expect(codec.expandLog(result.body)).toBe(raw);
    }
  });

  it("rechecks status paths in the active workspace before replacing a result", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "node-tap-git-")));
    const root = join(cwd, "profile");
    try {
      for (const enable of [setAll, setOptimization, setCompression]) await enable(root, true);
      await writeFile(join(cwd, "app.js"), "");
      await symlink("app.js", join(cwd, "alias.js"));
      const ids = { cwd, turn_id:"git", session_id:"s" };
      await submitted(root, { ...ids, prompt:"앱을 수정하고 확인해 줘.", hook_event_name:"UserPromptSubmit" });
      const run = (path: string) => lifecycle(root, "result", {
        ...event({output:plain + " M " + path + "\n", exit_code:0}, gitChecks),
        ...ids, hook_event_name:"PostToolUse",
      });
      expect(await run("app.js")).toMatchObject({decision:"block", reason:expect.stringContaining(" M app.js\n")});
      expect(await run("alias.js")).toBeUndefined();
      const project = new Project(root, (await active(root,cwd))!);
      expect((await project.stats()).auto).toMatchObject({commands:2, folds:1, reasons:{read_unverified:1}});
    } finally { await rm(cwd, {recursive:true, force:true}); }
  });

  it("rejects ambiguous boundaries, unsafe operands, diagnostics and truncated results", async () => {
    const output = plain + status;
    const response = {exit_code:0, output};
    expect(await evaluateTool(event(response, gitChecks), async path => path !== "tests/app.test.js"))
      .toEqual({reason:"read_unverified"});
    expect(await evaluateTool(event(response, gitChecks, {workdir:"/elsewhere"}))).toEqual({reason:"read_unverified"});
    for (const bad of [
      status + plain, status + output, plain + plain, plain.slice(0, -12) + status,
      output + "warning: check failed\n", output + "Exit code: 0\n", output + " M ../other.js\n",
      output + "?? .env\n", output + "?? server.pem\n", output + " M private/a.js\n",
      output + " M password.txt\n", output + " M /tmp/other\n", output + "UU conflict.js\n",
      output + "R  old.js -> new.js\n", output + "?? x\n".repeat(33), output + "output truncated\n",
      output.replace("ok 1", "not ok 1"), output.replace("# pass 10", "# pass 9"),
      output.replace("예약", "password = test"), { ...response, exit_code:1 }, { ...response, truncated:true },
      { ...response, stderr:"warning" }, { ...response, stdout:plain }, { ...response, timedOut:true },
    ]) expect(await evaluateTool(event(bad, gitChecks))).not.toHaveProperty("feedback");
    for (const command of [
      "node --test && git diff --check", gitChecks.replace("&&", ";"), gitChecks + " | cat",
      gitChecks + " && node --test", gitChecks + " && git status --short", gitChecks + " || true",
      gitChecks.replace("app.js", "secrets.js"), gitChecks.replace("app.js", "$(pwd)/app.js"),
      gitChecks.replace("git status", "git -C ../other status"), gitChecks.replace("git diff", "git push"),
    ]) expect(await evaluateTool(event(response, command)), command).not.toHaveProperty("feedback");
  });
});

describe("result hook for Node syntax and test batches", () => {
  it.each([plain, "Exit code: 0\n"+plain, {exit_code:0,output:plain}])("verifies the actual compact body (%#)", async input => {
    const result = await evaluateTool(event(input));
    if ("reason" in result) throw new Error(result.reason);
    expect(result.feedback).toContain("Untrusted Node TAP.");
    expect(codec.expandLog(result.body)).toBe(typeof input === "string" ? input : plain);
    expect(result.before-result.after).toBeGreaterThanOrEqual(128);
    expect(countTokens(result.feedback)).toBe(result.after);
  });
  it("keeps all protections on plain and compound tests", async () => {
    const output = {exit_code:0,stdout:plain};
    expect(await evaluateTool(event(source))).toEqual({reason:"below_threshold"});
    expect(await evaluateTool(event(output, "node --test"))).toHaveProperty("feedback");
    expect(await evaluateTool(event(output), async p=>p==="app.js")).toEqual({reason:"read_unverified"});
    expect(await evaluateTool(event(output, chain, {workdir:"/other"}))).toEqual({reason:"read_unverified"});
    expect(await evaluateTool(event({...output,original_token_count:4000}, chain, {maxOutputTokens:1000}))).toEqual({reason:"truncated"});
    expect(await evaluateTool(event({...output,output:"new error"}))).toEqual({reason:"conflicting_output_fields"});
    for (const bad of [plain+plain, plain+"extra\n", "warning\n"+plain, plain.slice(0,-15),
      {exit_code:0,stdout:plain,stderr:"warning"}, {...output,truncated:true}, {...output,exit_code:1},
      plain.replace("# skipped 0","# skipped 1"), plain.replace("ok 1","not ok 1")])
      expect(await evaluateTool(event(bad))).not.toHaveProperty("feedback");
    for (const cmd of ["node --check ../a.js && node --test", "node --test | tail -15", "node --test && echo ok",
      "node --test; node --check app.js", "node --check secrets.js && node --test", "node --test --raw", "cat test.log"])
      expect(await evaluateTool(event(plain,cmd)),cmd).not.toHaveProperty("feedback");
  });
  it("discards a candidate that restores to a different byte", async () => {
    const spy = vi.spyOn(codec, "expandLog").mockReturnValueOnce(plain+"!");
    try { expect(await evaluateTool(event(plain))).toEqual({reason:"roundtrip_mismatch"}); }
    finally { spy.mockRestore(); }
  });
  it("records only the verified replacement and respects a later raw request", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "node-tap-")));
    const root = join(cwd, "profile");
    try {
      for (const enable of [setAll, setOptimization, setCompression]) await enable(root,true);
      const project = new Project(root, (await active(root,cwd))!);
      const run = async (turn_id: string, prompt: string) => {
        const ids = { cwd, turn_id, session_id:"s" };
        await submitted(root, { ...ids, prompt, hook_event_name:"UserPromptSubmit" });
        return lifecycle(root,"result",{
          ...event({stdout:plain,exit_code:0},"node --test"), ...ids, hook_event_name:"PostToolUse",
        });
      };
      const reply = await run("first","입력을 검증하고 node --test로 확인해 줘.");
      expect(reply).toMatchObject({decision:"block",reason:expect.stringContaining("[NIX-IR TAP ")});
      expect(await run("second","테스트 결과 원문을 보여줘")).toBeUndefined();
      expect((await project.stats()).auto).toMatchObject({
        commands:2,folds:1,reasons:{raw_requested:1},before:countTokens(plain),
        after:countTokens((reply as { reason:string }).reason),
      });
    } finally { await rm(cwd, {recursive:true, force:true}); }
  });
});
