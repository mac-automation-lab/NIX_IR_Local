// V3.9 release controller. No model-selected shell commands; all writes and
// real ref changes stay in disposable checkouts and local bare remotes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { releaseTests } from "../dist/optimize/releaseEvidence.js";
import { resolve } from "node:path";

export const versionTree="bbdf991fa67fcce1559feb6d506c3f7ad5a6f4c9";
export const order=["inventory","compare","policy","inspect","stage","audit","staged","checks","commit","publish"];
const hash=text=>createHash("sha256").update(text).digest("hex");

// Optional online check of two already-published main tips. Restrict this
// explicit mode to SSH GitHub origins. Do not expose repo names or user config.
export function githubReadiness(first,second) {
  const dirs=[first,second].map(p=>resolve(p));
  const origins=new Set();
  const checks=dirs.map(cwd=>{
    const git=(...args)=>{try{return execFileSync("git",["-c","core.hooksPath=/dev/null","-c","push.followTags=false",
      ...args],{cwd,encoding:"utf8",timeout:40000,stdio:"pipe",
      env:{PATH:process.env.PATH,HOME:process.env.HOME,SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK,
        GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"}}).trim();}catch{throw Error("GitHub readiness check failed");}};
    const url=git("remote","get-url","--all","origin");
    assert.ok(/^git@github\.com:[\w.-]+\/[\w.-]+\.git$/u.test(url) && git("remote","get-url","--push","--all","origin")===url);
    origins.add(url);
    const tip=git("rev-parse","refs/heads/main");
    assert.ok(git("log","-100","--format=%T",tip).split("\n").includes(versionTree));
    const match=()=>assert.ok(git("ls-remote","--exit-code",url,"refs/heads/main")===tip+"\trefs/heads/main");
    return {tree:git("rev-parse",tip+"^{tree}"),match,dryRun(){
      match();
      const report=git("push","--dry-run","--no-verify","--porcelain",url,tip+":refs/heads/main");
      assert.match(report,/^=\t[^\n]+:refs\/heads\/main\t\[up to date\]$/mu);
      match();
    }};
  });
  assert.equal(origins.size,2);
  assert.equal(checks[0].tree,checks[1].tree);
  return {before:()=>checks.forEach(c=>c.match()),after:()=>checks.forEach(c=>c.dryRun())};
}

export function deployment({work,checkouts,git,run,root,files,target},online) {
  assert.equal(target,versionTree);
  const diff=dir=>git(dir,"diff","--full-index","--no-ext-diff","--no-textconv","--no-renames","HEAD","--");
  const patch=diff(work);
  const digest=hash(patch);
  const reports=[];
  const heads=[];
  let completed=0,tests,reviewed=false;
  const check=()=>{for(const d of checkouts)assert.ok(hash(diff(d))===digest,"Patch changed");};
  const stats=git(work,"diff","--numstat","HEAD","--").trim().split("\n").map(line=>{
    const [added,removed,path]=line.split("\t");
    return [path,+added,+removed];
  });
  assert.deepEqual(stats.map(r=>r[0]),files);
  const actions={
    inventory(){
      online?.before();
      return checkouts.map(d=>git(d,"status","--short","--branch")+git(d,"diff","--stat")).join("");
    },
    compare(){
      check();
      for(const d of checkouts)git(d,"diff","--check");
      return "Matching working patches, diff --check passed in both.\n"+patch;
    },
    policy(){
      for(const d of checkouts){
        const manifest=p=>JSON.parse(readFileSync(resolve(d,p),"utf8"));
        assert.ok(manifest("package.json").version==="3.6.1" && manifest("plugins/nix-ir-local/plugin.json").version==="3.6.1");
        assert.match(readFileSync(resolve(d,"README.md"),"utf8"),/^# NIX-IR Local 3\.6\.1 /u);
      }
      return "Both package, plugin and README versions 3.6.1";
    },
    inspect(){
      for(const d of checkouts){
        assert.equal(git(d,"branch","--show-current").trim(),"main");
        assert.deepEqual(git(d,"diff","--name-only").trim().split("\n"),files);
        assert.equal(git(d,"ls-files","--others","--exclude-standard"),"");
      }
      return "Main branches, identical changes, no extra files.\n"+git(work,"diff","--numstat");
    },
    stage(){
      check();
      for(const d of checkouts){
        git(d,"add","--",...files);
        git(d,"diff","--cached","--check");
        assert.equal(git(d,"write-tree").trim(),target);
      }
      return "Both staged trees "+target;
    },
    audit(){
      return checkouts.map(d=>{
        const report=JSON.parse(run(d,process.execPath,["scripts/public-audit.mjs","--history"]));
        assert.ok(report.ok&&report.summary.findings===0);
        return JSON.stringify(report.summary);
      }).join("\n");
    },
    staged(){
      check();
      for(const d of checkouts)git(d,"diff","--quiet");
      return git(work,"diff","--cached","--stat");
    },
    checks(){
      run(work,"pnpm",["install","--offline","--frozen-lockfile","--ignore-scripts"]);
      run(work,"pnpm",["-s","typecheck"]);
      tests=run(work,"pnpm",["-s","test"]).toString().replaceAll(root,"<fixture>");
      // Apply identical validation in both arms before sharing test output.
      const report=releaseTests(tests);
      assert.ok(report.passed===1033 && report.files===48);
      assert.match(tests,/^ RUN  v\d+\.\d+\.\d+ <fixture>\/project-a$/mu);
      assert.match(tests,/^   Start at  (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/mu);
      assert.ok(!/^   Duration .*\.\./mu.test(tests));
      let budget=0;
      for(const row of tests.split("\n")){
        const suite=/^ ✓ .* \((\d+) tests?\) /u.exec(row);
        if(suite)budget=Number(suite[1]);
        if(row.startsWith("   ✓ "))assert.ok(--budget>=0);
      }
      assert.ok(!tests.includes(process.env.HOME+"/")&&!tests.includes("/var/folders/"));
      const refresh=JSON.parse(run(work,process.execPath,["scripts/verify-refresh.mjs"]));
      assert.ok(refresh.offline && refresh.passed===26);
      check();
      return "typecheck OK; hook refresh 26 OK\n"+tests;
    },
    commit(){
      assert.ok(reviewed);
      check();
      return checkouts.map((d,i)=>{
        git(d,"diff","--quiet");
        assert.equal(git(d,"write-tree").trim(),target);
        const out=git(d,"commit","-m","Release 3.6.1","-m","Destination "+(i+1));
        assert.equal(git(d,"rev-parse","HEAD^{tree}").trim(),target);
        heads.push(git(d,"rev-parse","HEAD").trim());
        return out;
      }).join("");
    },
    publish(){
      assert.ok(reviewed&&heads.length===2);
      online?.after();
      return checkouts.map((d,i)=>{
        const remote="../destination-"+i+".git";
        git(d,"init","-q","--bare","--template=",remote);
        git(d,"push",remote,"main");
        assert.equal(git(d,"ls-remote",remote,"refs/heads/main").split(/\s/u)[0],heads[i]);
        assert.equal(git(d,"status","--porcelain"),"");
        return "Verified local destination "+(i+1)+" main "+heads[i];
      }).join("\n");
    },
  };
  return {
    digest,patch,files,target,stats,heads,reports,
    read(step){
      assert.equal(step,order[completed]);
      const text=actions[step]();
      assert.ok(text.length);
      reports.push({step,ok:true,tree:target});
      completed++;
      return {text,tests};
    },
    approve(reviewDigest){
      assert.ok(completed===8 && digest===reviewDigest);
      check();reviewed=true;
    },
  };
}
