import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./public-audit.mjs", import.meta.url));

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), "nix-audit-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "repo");
  mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "NIX-IR contributors", GIT_AUTHOR_EMAIL: "contributors@example.org",
    GIT_COMMITTER_NAME: "NIX-IR contributors", GIT_COMMITTER_EMAIL: "contributors@example.org",
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = msg => { git("add", "."); git("commit", "-m", msg); };
  const run = (expected, ...args) => {
    const p = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8" });
    assert.equal(p.stderr, "");
    assert.equal(p.status, expected);
    return JSON.parse(p.stdout);
  };
  git("init", "-b", "main");
  write("README.md", "TOKEN SECRET keywords, test@example.org, localhost and 127.0.0.1 are examples");
  commit("initial");
  return { cwd, base, git, write, commit, run, env };
}

test("benign terms, reserved email domains, loopback and ignored untracked data", t => {
  const { write, run } = setup(t);
  write(".gitignore", "*.log\n");
  write("unpublished.log", "ignored");
  const report = run(0, "--history");
  assert.equal(report.observedTerms.SECRET, 1);
  assert.equal(report.observedTerms.TOKEN, 1);
  assert.equal(report.summary.historyCommits, 1);
  assert.equal(report.summary.untrackedFiles, 1);
  assert.equal(report.summary.indexFiles, 1);
});

test("staged-only, dirty and untracked values are detected without exposing paths or values", t => {
  const { write, git, run } = setup(t);
  const risky = "sk" + "-proj-" + "x".repeat(24);
  write("private-name.md", risky);
  git("add", "private-name.md");
  write("private-name.md", "changed");
  write("README.md", ["", "api_key" + '="fixture-test"', ["192", "168", "1", "22"].join(".")].join("\n"));
  write("untracked-name.md", ["/", "Users/", "local-test/", "draft"].join(""));
  write("untracked.png", Buffer.from([0,1,2,3]));
  write(".env.secret", "untracked");
  const report = run(1);
  assert.equal(report.categories.serviceCredential, 1);
  assert.equal(report.categories.assignedSecret, 1);
  assert.equal(report.categories.homePath, 1);
  assert.equal(report.categories.privateFile, 1);
  assert.equal(report.categories.privateAddress, 1);
  assert.equal(report.categories.unreviewedBinary, 1);
  assert.equal(report.findings.find(row => row.category === "assignedSecret").line, 2);
  for (const value of ["private-name", "untracked-name", "local-test", "fixture-test", risky]) {
    assert.ok(!JSON.stringify(report).includes(value));
  }
});

test("all refs, renamed paths, branch-only blobs, annotated tags and committer identity", t => {
  const { env, git, write, commit, run } = setup(t);
  git("checkout", "-b", "review");
  env.GIT_COMMITTER_EMAIL = ["private-name", "mail", "com"].join(".").replace(".", "@");
  git("mv", "README.md", "credentials.json");
  write("diagnostic", "API_KEY" + "=abcdefg1234");
  commit("intermediate");
  git("tag", "-a", "audit", "-m", ["hooks", "slack", "com"].join(".").replace(/^/, "https://") + "/services/example-value");
  git("checkout", "main");
  run(0);
  const report = run(1, "--history");
  assert.equal(report.summary.historyRefs, 3);
  assert.equal(report.summary.historyTags, 1);
  assert.equal(report.summary.historyCommits, 2);
  assert.equal(report.categories.identity, 2);
  assert.equal(report.categories.webhook, 1);
  assert.equal(report.categories.privateFile, 1);
  assert.equal(report.categories.envSecret, 1);
  assert.ok(!JSON.stringify(report).includes("private-name"));
});

test("reject internal or missing patterns and scan external literals in paths, content and refs", t => {
  const { base, cwd, git, write, run } = setup(t);
  const path = join(base, "patterns");
  const term = "client.name+1";
  writeFileSync(path, term);
  git("branch", term);
  write(term + ".txt", "line1\n" + term.toUpperCase());
  const report = run(1, "--history", "--patterns-file", path);
  assert.equal(report.categories.privatePattern, 3);
  assert.ok(!JSON.stringify(report).includes(term));
  for (const bad of [join(cwd, "README.md"), join(base, "absent")]) {
    assert.equal(run(2, "--patterns-file", bad).error, "audit_incomplete");
  }
});

test("reject a symlink without reading its target", t => {
  const { cwd, base, run } = setup(t);
  const path = join(base, "external");
  writeFileSync(path, "API_KEY" + "=sensitive-value");
  symlinkSync(path, join(cwd, "link"));
  const report = run(1);
  assert.equal(report.categories.nonRegularFile, 1);
  assert.equal(report.categories.envSecret, undefined);
});
