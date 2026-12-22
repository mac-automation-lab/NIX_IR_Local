import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disable, setAll, setComposer, setCompression } from "../auto/bindings.js";
import { isPrimarySubmission, recordSubmission } from "../compress/receipt.js";

const prompt = " 이전 코드 수정해줘.\r\n  동작 유지 🔍 ";

describe("composer submission receipts", () => {
  let root: string, dir: string, ticket: string, id: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "nix-ir-receipt-")));
    dir = join(root, ".composer");
    ticket = join(dir, "ticket.json");
    id = randomUUID().toUpperCase();
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function issue(issued = Date.now()) {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await writeFile(ticket, JSON.stringify({ id, issued }), { mode: 0o600 });
  }

  function ack(text: string) {
    return id + "." + createHash("sha256").update(id).update("\n").update(text).digest("hex") + ".ack";
  }

  it("keeps independent, private receipts for byte-exact submissions without storing text", async () => {
    const issued = Date.now();
    await issue(issued);
    const prompts = [prompt, prompt.trim(), prompt.replace("\r\n", "\n")];
    await Promise.all(prompts.map(text => recordSubmission(root, text)));
    expect((await readdir(dir)).sort()).toEqual(["ticket.json", ...prompts.map(ack)].sort());
    const path = join(dir, ack(prompt));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const body = JSON.parse(await readFile(path, "utf8"));
    expect(body).toEqual({ id, at: expect.any(Number) });
    expect(body.at).toBeGreaterThanOrEqual(issued);
    expect(body.at).toBeLessThanOrEqual(Date.now());
  });

  it("creates no state without a private, fresh ticket or for sensitive inputs", async () => {
    await recordSubmission(root, prompt);
    expect(await readdir(root)).toEqual([]);
    for (const issued of [Date.now() - 15_001, Date.now() + 60_000]) {
      await issue(issued);
      await recordSubmission(root, prompt);
    }
    await issue();
    await recordSubmission(root, "비밀번호 알려줘");
    await chmod(dir, 0o755);
    await recordSubmission(root, prompt);
    await chmod(dir, 0o700);
    await chmod(ticket, 0o644);
    await recordSubmission(root, prompt);
    await chmod(ticket, 0o600);
    await writeFile(ticket, "{");
    await recordSubmission(root, prompt);
    id = "../outside";
    await issue();
    await recordSubmission(root, prompt);
    expect(await readdir(dir)).toEqual(["ticket.json"]);
    expect(await readdir(root)).toEqual([".composer"]);
  });

  it("rejects linked files and directories", async () => {
    await issue();
    const target = join(root, "target");
    await rename(ticket, target);
    await symlink(target, ticket);
    await recordSubmission(root, prompt);
    await rm(ticket);
    await link(target, ticket);
    await recordSubmission(root, prompt);
    await rm(target);
    await rename(dir, target);
    await symlink(target, dir);
    await recordSubmission(root, prompt);
    expect(await readdir(target)).toEqual(["ticket.json"]);
  });

  it("distinguishes host labels from subagents", () => {
    for (const agent_type of [undefined, "default", "codex"]) {
      expect(isPrimarySubmission({ agent_type })).toBe(true);
      expect(isPrimarySubmission({ agent_type, agent_id: "other", session_id: "main" })).toBe(false);
    }
    expect(isPrimarySubmission({ agent_type: "worker" })).toBe(false);
  });

  it("confirms only eligible hook events without output or plan-mode label writes", async () => {
    const cwd = join(root, "repo");
    await mkdir(join(cwd, ".git"), { recursive: true });
    await setAll(root, true);
    await setCompression(root, true);
    await setComposer(root, true);
    await issue();
    const registry = join(root, ".bindings");
    const before = await readdir(registry);
    function submit(event = {}, child = "") {
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/auto/cli.ts", "hook"], {
        env: { ...process.env, NIX_IR_HOME: root, NIX_IR_LOCAL_ONLY: "1", NIX_IR_CHILD: child },
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd, prompt, ...event }),
        encoding: "utf8", timeout: 5000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("");
    }
    submit({ permission_mode: "plan", agent_type: "codex" });
    expect(await readdir(registry)).toEqual(before);
    await rm(join(dir, ack(prompt)));
    submit({}, "1");
    submit({ agent_type: "worker" });
    await setComposer(root, false);
    submit();
    await setComposer(root, true);
    await setCompression(root, false);
    submit();
    await setCompression(root, true);
    await disable(root, cwd);
    submit();
    expect(await readdir(dir)).toEqual(["ticket.json"]);
  }, 20_000);
});
