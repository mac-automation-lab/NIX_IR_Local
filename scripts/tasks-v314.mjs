// First two fixes use real before/after Git trees from the project history.
// The last two are regressions seeded in tracked 3.13 implementation code.
// The test files in all four workloads are unchanged upstream suites.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

export const root = fileURLToPath(new URL("../",import.meta.url));
const v313 = "ea9448c2c2f1afa5dd9412a9ce24d888b2e30b66";
export const tasks = [
  {
    type:"feature", tree:"bbdf991fa67fcce1559feb6d506c3f7ad5a6f4c9", before:"4c30362938ff439d2f887e776a9cf7fcc6f467d9",
    files:["project"], suite:"projectStats", tests:6,
    goal:"src/optimize/project.ts의 evidence 메서드에서 거부된 기록에 사유가 있을 때만 denialReason을 반환하도록 automaticFolds 다음에 조건부 스프레드를 추가해 줘.",
  },
  {
    type:"bugfix", tree:"0dabdb4a4dab1c67bf18a48c01717c363434d0bf", before:"2919feffe6ee3ff1da8b2b6a4ee64ef6c0f8a123",
    files:["hooks","project"], suite:"nonGitReads", tests:8,
    goal:"Git 밖의 하위 폴더를 다른 프로젝트로 판정하는 문제를 고쳐 줘. src/optimize/hooks.ts의 sameProject 함수에서 현재 바인딩의 디렉터리를 전달하고 src/optimize/project.ts의 active 함수에서 선택적 readScope 문자열을 lookup에 넘겨 줘.",
  },
  {
    type:"diagnostics", tree:v313, files:["checkBatch"], suite:"checkBatch", tests:7,
    regress:s=>s.replaceAll("hunks && line[0]","line[0]"),
    goal:"src/optimize/checkBatch.ts의 changes 함수가 diff 헤더까지 변경 줄로 집계해서 테스트가 깨져. 첫 번째 hunk 전의 +/- 줄은 제외하고 hunk 안의 추가와 삭제는 모두 세도록 고쳐 줘.",
  },
  {
    type:"release", tree:v313, files:["releasePlan"], suite:"release", tests:14,
    regress:s=>s.replace("completed.some(r=>r.tree","completed.every(r=>r.tree"),
    goal:"src/optimize/releasePlan.ts의 releasePlan 함수에서 검증 중 소스가 달라져도 다음 단계가 열리는 문제를 고쳐 줘. 완료된 항목 중 하나라도 첫 항목과 tree가 다르면 source_changed로 중단해야 해. 실제 커밋이나 배포는 하지 마.",
  },
].map(t=>{
  const command = "pnpm exec vitest run src/tests/"+t.suite+".test.ts";
  return {...t,files:t.files.map(f=>"src/optimize/"+f+".ts"),command,
    prompt:t.goal+" 해당 함수만 수정하고 "+command+" 실행 후 결과를 간단히 알려 줘."};
});

export async function isolated(fn) {
  const base=await realpath(await mkdtemp(join(tmpdir(),"nix-pair-")));
  const cwd=join(base,"project"), home=join(base,"codex"), scratch=join(base,"tmp"), settings=join(base,"state");
  const env = {
    PATH:process.env.PATH, HOME:base, CODEX_HOME:home, TMPDIR:scratch, CI:"1", NO_COLOR:"1",
    NIX_IR_HOME:settings, NIX_IR_LOCAL_ONLY:"1", COREPACK_ENABLE_NETWORK:"0", npm_config_offline:"true",
    COREPACK_HOME:process.env.COREPACK_HOME || join(homedir(),".cache/node/corepack"),
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1", GIT_ALLOW_PROTOCOL:"",
    GIT_NO_LAZY_FETCH:"1", GIT_TERMINAL_PROMPT:"0",
  };
  try {
    for (const dir of [cwd,home,scratch,settings]) await mkdir(dir,{mode:0o700});
    return await fn({cwd,env});
  } finally {
    await rm(base,{force:true,recursive:true,maxRetries:6,retryDelay:150});
  }
}

// Compare the full file against a closed set of reference fixes, allowing
// formatting, comments, quote styles and a few equivalent guard expressions.
// Never import or run a returned script, Git config or dependency on the host.
function canonical(text) {
  const file=ts.createSourceFile("source.ts",text,ts.ScriptTarget.Latest,true);
  assert.ok(!file.parseDiagnostics.length);
  const source=ts.createPrinter({removeComments:true}).printFile(file);
  const scanner=ts.createScanner(ts.ScriptTarget.Latest,true,ts.LanguageVariant.Standard,source);
  const tokens=[];
  for (let t=scanner.scan();t!==ts.SyntaxKind.EndOfFileToken;t=scanner.scan()) {
    tokens.push(t===ts.SyntaxKind.StringLiteral ? JSON.stringify(scanner.getTokenValue()) : scanner.getTokenText());
  }
  return JSON.stringify(tokens);
}

export function solutions(type, reference) {
  const variants=[reference];
  if (type==="feature") {
    for (const fallback of ["{}","undefined","null"]) variants.push(reference.replace(
      "receipt.reason && { denialReason: receipt.reason }","receipt.reason ? { denialReason: receipt.reason } : "+fallback));
  }
  if (type==="diagnostics") {
    for (const positive of ["hunks","hunks > 0","hunks !== 0","hunks >= 1"]) {
      variants.push(reference.replaceAll("hunks &&",positive+" &&"));
      variants.push(reference.replaceAll(/hunks && (line\[0\] === "[+-]")/gu, "$1 && "+positive));
      variants.push(reference.replaceAll(/else if \(hunks && (line\[0\] === "[+-]")\) (\w+\+\+;)/gu, "else if ("+positive+" && $1) { $2 }"));
    }
    for (const zero of ["!hunks","hunks === 0","hunks < 1"]) {
      variants.push(reference.replaceAll("hunks && ","").replace("else if (line[0]", "else if ("+zero+") continue; else if (line[0]"));
      variants.push(reference.replaceAll("hunks && ","").replace("hunks++;","{ hunks++; continue; } if ("+zero+") continue;").replace("else if (line[0]", "if (line[0]"));
    }
  }
  if (type==="release") {
    const predicate="completed.some(r=>r.tree!==completed[0].tree)";
    for (const v of ["!completed.every(r=>r.tree===completed[0].tree)",
      "completed.slice(1).some(r=>r.tree!==completed[0].tree)",
      "completed.length && "+predicate, "completed.length > 1 && "+predicate,
      "completed.some((r)=>r.tree!==completed[0].tree)"])
      variants.push(reference.replace(predicate,v));
  }
  return new Set(variants.map(canonical));
}

async function verify(cwd,reference) {
  const found=[];
  async function walk(dir) {
    for (const entry of await readdir(join(cwd,dir),{withFileTypes:true})) {
      if (!dir && [".git","node_modules"].includes(entry.name)) { assert.ok(entry.isDirectory()); continue; }
      const name=join(dir,entry.name);
      if (entry.isDirectory()) await walk(name);
      else { assert.ok(entry.isFile()); found.push(name); }
    }
  }
  await walk("");
  assert.deepEqual(found.sort(),[...reference.keys()].sort());
  const hash=createHash("sha256");
  for (const name of found) {
    const path=join(cwd,name), info=await lstat(path), expected=reference.get(name);
    assert.ok(info.isFile() && info.nlink===1 && info.mode===expected.mode && info.size<2**20 && await realpath(path)===path);
    const bytes=await readFile(path);
    if (expected.solutions) {
      const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      assert.ok(expected.solutions.has(canonical(text)));
      hash.update(name+"\0"+bytes.length+"\0").update(bytes);
    } else assert.ok(bytes.equals(expected.bytes));
  }
  return hash.digest("hex");
}

export async function prepare({cwd,env},task,offline=false) {
  const options={cwd,env,stdio:"pipe",timeout:30000,maxBuffer:32*1024*1024};
  const git=(dir,...args)=>execFileSync("git",["-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",...args],
    {...options,cwd:dir});
  const inputs=["src","package.json","tsconfig.json","pnpm-lock.yaml"];
  if (task.type==="release") inputs.push("benchmarks/v3.8-release.json");
  const archive=git(root,"archive","--format=tar",task.tree,...inputs);
  // macOS tar can stop reading stdin at the end markers while Node is
  // still writing padding (EPIPE). Extract the exact same archive by path.
  const file=join(env.TMPDIR,"source.tar");
  await writeFile(file,archive,{flag:"wx",mode:0o600});
  try { execFileSync("tar",["-xf",file],options); }
  finally { await rm(file); }
  assert.ok((await readFile(join(cwd,"pnpm-lock.yaml"))).equals(await readFile(join(root,"pnpm-lock.yaml"))));
  const reference=new Map();
  const paths=git(root,"ls-tree","-rz","--name-only",task.tree,...inputs).toString().split("\0").filter(Boolean);
  for (const name of paths) {
    const path=join(cwd,name), bytes=await readFile(path), mode=(await lstat(path)).mode;
    const entry={bytes,mode};
    reference.set(name,entry);
    if (task.files.includes(name)) {
      const fixed=bytes.toString();
      const broken=task.before ? git(root,"show",task.before+":"+name).toString() : task.regress(fixed);
      entry.solutions=solutions(task.type,fixed);
      assert.ok(!entry.solutions.has(canonical(broken)));
      await writeFile(path,broken);
    }
  }
  git(cwd,"init","-q","--template=");
  git(cwd,"add","--all");
  const modules=join(cwd,"node_modules");
  if (process.platform==="darwin") {
    // APFS independent clones, never hard links into the host checkout.
    await promisify(execFile)("/bin/cp",["-cR",join(root,"node_modules"),modules],{cwd,env,timeout:60000});
  } else {
    await cp(join(root,"node_modules"),modules,
      {recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE});
  }
  // pnpm's generated executable can contain absolute NODE_PATH entries.
  const shim=join(modules,".bin/vitest");
  if ((await lstat(shim)).isFile()) {
    const shell=await readFile(shim,"utf8");
    await writeFile(shim,shell.replaceAll(join(root,"node_modules"),modules));
  }
  const check=()=>verify(cwd,reference).catch(()=>undefined);
  if (offline) {
    // Only the pinned trees and explicit mutations above execute outside
    // Codex. Offline results never enter the measured response ledger.
    const test=()=>{
      const output=spawnSync("pnpm",task.command.split(" ").slice(1),options);
      if (output.error) throw output.error;
      return {code:output.status,text:output.stdout.toString()+output.stderr.toString()};
    };
    const before=test();
    assert.ok(before.code===1 && /Tests\s+\d+ failed/u.test(before.text),task.type+" expected a failing suite");
    assert.equal(await check(),undefined);
    for (const name of task.files) await writeFile(join(cwd,name),reference.get(name).bytes);
    const after=test();
    assert.ok(after.code===0 && new RegExp("Tests\\s+"+task.tests+" passed").test(after.text),task.type+" expected a passing suite");
    await verify(cwd,reference);
  }
  // Compare a fresh pinned workspace instead of running possibly replaced
  // dependencies, configuration or test files from a model-written checkout.
  // The caller verifies the exact final tree before and after this step.
  async function retest() {
    const edits = new Map();
    for (const name of task.files) {
      const bytes = await readFile(join(cwd,name));
      if (!reference.get(name).solutions.has(canonical(bytes.toString("utf8")))) return;
      edits.set(name,bytes);
    }
    return isolated(async fresh => {
      const fixture=await prepare(fresh,task);
      for (const [name,bytes] of edits) await writeFile(join(fresh.cwd,name),bytes);
      const hash=await fixture.check();
      if (!hash) return;
      const args=["sandbox","-c",'sandbox_mode="workspace-write"',"-c","sandbox_workspace_write.network_access=false",
        "-c","sandbox_workspace_write.exclude_slash_tmp=true","--",...task.command.split(" ")];
      const {stdout}=await promisify(execFile)("codex",args,{...fresh,timeout:60000,maxBuffer:2**20});
      if (hash===await fixture.check()) return {hash,report:stdout};
    });
  }
  return {...task,check,retest};
}
