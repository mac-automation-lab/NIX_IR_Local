// Recreate exactly one committed tree. Never copy the source .git, check out
// a different branch, add a remote, or make any changes to the source index.
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const env = {
  PATH: "/usr/bin:/bin", TZ: "UTC", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "4",
  GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false",
  GIT_CONFIG_KEY_2: "core.logAllRefUpdates", GIT_CONFIG_VALUE_2: "false",
  GIT_CONFIG_KEY_3: "commit.gpgSign", GIT_CONFIG_VALUE_3: "false",
};
const identity = "NIX-IR contributors";
const email = "contributors@example.org";
let stage = "arguments";
function check(condition) { if (!condition) throw Error(); }
function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd, env, stdio: "pipe", maxBuffer: 128 * 1024 * 1024, timeout: 60000,
  });
}
const line = (cwd, ...args) => git(cwd, ...args).toString("utf8").trimEnd();
function clean(cwd) {
  check(!git(cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none").length);
}
async function absent(path) {
  try { await lstat(path); return false; }
  catch (e) { if (e.code === "ENOENT") return true; throw e; }
}

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { "patterns-file": { type: "string" } },
  });
  check(positionals.length === 1 && isAbsolute(positionals[0]));
  const patterns = values["patterns-file"];
  const auditArgs = patterns === undefined ? [] : ["--patterns-file", resolve(patterns)];
  const source = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  const target = resolve(positionals[0]);
  const out = join(await realpath(dirname(target)), basename(target));
  stage = "new directory outside source";
  for (const path of [target, out]) {
    const rel = relative(source, path);
    check(rel === ".." || rel.startsWith(".." + sep));
  }
  check(await absent(out));
  stage = "clean source HEAD";
  check(await realpath(line(source, "rev-parse", "--show-toplevel")) === source);
  clean(source);
  const head = line(source, "rev-parse", "--verify", "HEAD");
  const tree = line(source, "rev-parse", head + "^{tree}");
  const format = line(source, "rev-parse", "--show-object-format");
  check(["sha1", "sha256"].includes(format));
  stage = "regular tracked files";
  const listing = new TextDecoder("utf-8", { fatal: true }).decode(git(source, "ls-tree", "-rz", head));
  const files = listing.split("\0").filter(Boolean).map(record => {
    const [, mode, hash, path] = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/u.exec(record) ?? [];
    check(path && !/[\x00-\x1f\x7f\\]/u.test(path) &&
      path.split("/").every(part => part && !/^(?:\.{1,2}|\.git)$/iu.test(part)));
    return { mode, hash, path };
  });
  check(files.some(file => file.path === "scripts/public-audit.mjs"));
  // mkdir without recursive prevents replacing a preexisting path, including
  // a dangling symlink. Remove only our own incomplete private destination.
  await mkdir(out, { mode: 0o700 });
  const created = await lstat(out);
  try {
    stage = "copy HEAD blobs";
    for (const { mode, hash, path } of files) {
      const original = join(source, path), dest = join(out, path);
      const bytes = git(source, "cat-file", "blob", hash);
      check((await lstat(original)).isFile() && await realpath(original) === original &&
        bytes.equals(await readFile(original)));
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, bytes, { flag: "wx", mode: 0o600 });
      if (mode === "100755") await chmod(dest, 0o700);
    }
    stage = "initialize independent repository";
    git(out, "init", "--quiet", "--template=", "--initial-branch=main", "--object-format=" + format);
    git(out, "add", "--force", "--all");
    check(line(out, "write-tree") === tree);
    const audit = args => execFileSync(process.execPath, ["scripts/public-audit.mjs", ...args, ...auditArgs],
      { cwd: out, env, stdio: "inherit", timeout: 180000 });
    stage = "staged public audit";
    audit([]);
    stage = "neutral initial commit";
    const date = Math.floor(Date.now() / 1000) + " +0000";
    for (const role of ["AUTHOR", "COMMITTER"]) {
      env["GIT_" + role + "_NAME"] = identity;
      env["GIT_" + role + "_EMAIL"] = email;
      env["GIT_" + role + "_DATE"] = date;
    }
    git(out, "commit", "--quiet", "--no-gpg-sign", "--no-verify", "-m", "Initial public release");
    stage = "public history audit";
    audit(["--history"]);
    stage = "verify standalone main";
    const who = identity + " <" + email + "> " + date;
    check(line(out, "cat-file", "commit", "HEAD") ===
      ["tree " + tree, "author " + who, "committer " + who, "", "Initial public release"].join("\n"));
    check(line(out, "rev-list", "--all", "--count") === "1");
    check(line(out, "symbolic-ref", "HEAD") === "refs/heads/main" && !line(out, "remote"));
    check(await absent(join(out, ".git/logs")) && await absent(join(out, ".git/objects/info/alternates")));
    clean(out);
    stage = "source changed during export";
    clean(source);
    check(line(source, "rev-parse", "HEAD") === head);
    console.log(JSON.stringify({ branch: "main", commits: 1, files: files.length,
      head: line(out, "rev-parse", "HEAD"), remotes: 0, published: false }));
  } catch (error) {
    const current = await lstat(out);
    if (current.isDirectory() && current.dev === created.dev && current.ino === created.ino) {
      await rm(out, { recursive: true, force: true });
    }
    throw error;
  }
}

run().catch(() => {
  console.error("Public export failed (" + stage + ").");
  process.exitCode = 1;
});
