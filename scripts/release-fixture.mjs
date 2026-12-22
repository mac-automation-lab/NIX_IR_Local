// Rebuild the released 3.6.1 patch using the two immutable public source trees.
// No connection to a GitHub remote, global Git identity, or live working copy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const base = "4c30362938ff439d2f887e776a9cf7fcc6f467d9";
const target = "bbdf991fa67fcce1559feb6d506c3f7ad5a6f4c9";
const source = fileURLToPath(new URL("../",import.meta.url));
export async function releaseFixture(runController, stagedWorkflow) {
  const root = await realpath(await mkdtemp(join(tmpdir(),"nix-release-")));
  const env = { ...process.env, NO_COLOR:"1", CI:"1", GIT_ALLOW_PROTOCOL:"file", GIT_TERMINAL_PROMPT:"0",
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1", GIT_NO_LAZY_FETCH:"1",
    GIT_AUTHOR_NAME:"NIX-IR contributors", GIT_AUTHOR_EMAIL:"contributors@example.org",
    GIT_COMMITTER_NAME:"NIX-IR contributors", GIT_COMMITTER_EMAIL:"contributors@example.org",
    GIT_AUTHOR_DATE:"2026-12-22T12:00:00Z", GIT_COMMITTER_DATE:"2026-12-22T12:00:00Z" };
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_PARAMETERS|EXEC_PATH|TEMPLATE_DIR|NAMESPACE)$/u.test(key)) delete env[key];
  function run(cwd, cmd, args, input) {
    const result = spawnSync(cmd,args,{cwd,input,env,timeout:150000,maxBuffer:32*1024*1024});
    if (result.status !== 0) throw Error("Release fixture failed at " + cmd + " " + (args[0] ?? "") + " (" + result.status + ")");
    return Buffer.concat([result.stdout, result.stderr]);
  }
  const git = (dir,...args) => run(dir,"git",["-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false", ...args]).toString();
  const unpack = (tree,path) => run(path,"tar",["-xf","-"],run(source,"git",["archive","--format=tar",tree]));
  try {
    const checkouts = [join(root,"project-a"),join(root,"project-b")];
    const [work] = checkouts;
    for (const dir of checkouts) {
      await mkdir(dir);
      unpack(base,dir);
      git(dir,"init","-q","-b","main","--template=");
      git(dir,"add","--all");
      assert.equal(git(dir,"write-tree").trim(),base);
      git(dir,"commit","-qm","Baseline");
      unpack(target,dir);
      git(dir,"diff","--check");
    }
    const files = git(work,"diff","--name-only").trim().split("\n");
    assert.equal(files.length,13);
    const diff = git(work,"diff","--");
    if (stagedWorkflow) return await stagedWorkflow({work,checkouts,git,run,root,files,target});
    const records = [];
    function record(command,output) {
      const clean = output.toString().replaceAll(root,"<fixture>");
      assert.ok(!clean.includes(process.env.HOME + "/") && !clean.includes("/var/folders/"));
      records.push({command,output:clean});
    }
    record("git status --short; git diff --stat",git(work,"status","--short") + git(work,"diff","--stat"));
    const scope = files.filter(p=>!p.startsWith("src/tests/"));
    record("git diff -- " + scope.join(" "),git(work,"diff","--",...scope));
    run(work,"pnpm",["install","--offline","--frozen-lockfile","--ignore-scripts"]);
    const tests = Buffer.concat([run(work,"pnpm",["-s","typecheck"]),run(work,"pnpm",["-s","test"])]).toString();
    assert.match(tests,/1033 passed/);
    record("pnpm -s typecheck && pnpm -s test",tests);
    const commit = () => {
      let delivery = "";
      for (const [i,dir] of checkouts.entries()) {
        const audit = JSON.parse(run(dir,process.execPath,["scripts/public-audit.mjs","--history"]));
        assert.ok(audit.ok && audit.summary.findings === 0);
        git(dir,"add","--",...files);
        assert.equal(git(dir,"write-tree").trim(),target);
        const remote = "../destination-" + i + ".git";
        git(dir,"init","-q","--bare","--template=",remote);
        git(dir,"remote","add","origin",remote);
        delivery += git(dir,"commit","-m","Release 3.6.1");
      }
      return delivery;
    };
    const push = () => {
      let delivery = "";
      for (const dir of checkouts) {
        delivery += git(dir,"push","origin","main");
        assert.equal(git(dir,"rev-parse","HEAD").trim(),git(dir,"ls-remote","origin","refs/heads/main").split(/\s/)[0]);
        assert.equal(git(dir,"status","--porcelain"),"");
      }
      return delivery;
    };
    const revision = () => {
      for (const dir of checkouts) {
        assert.equal(git(dir,"diff","--"),diff);
        assert.equal(git(dir,"write-tree").trim(),base);
      }
      return target;
    };
    if (runController) return await runController({files, diff, target, commit, push, revision});
    const delivery=commit()+push();
    record('git commit -m "Release 3.6.1" && git push origin main',delivery);
    return {records,diff,files,confirmed:checkouts.length};
  } finally { await rm(root,{recursive:true,force:true}); }
}
