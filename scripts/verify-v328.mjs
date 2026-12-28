// Explicit, live file-edit comparison. Requires previously reviewed snapshots
// in .deploy/v328. Never trusts a hook, writes a real profile or runs SQL.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { profiles, trial } from "./host-v314.mjs";
import { isolated, root } from "./tasks-v314.mjs";
import { model, effort } from "./check-v314.mjs";
import { prompt, source, grade } from "./sql-fixture.mjs";

const versions = { base:"3.27.0", candidate:"3.28.0" };
const dir = join(root,".deploy/v328");
const mixed = process.argv[2] === "--live-mixed";
const readProbe = mixed || process.argv[2] === "--live-reads";
const live = process.argv[2] === "--live" || readProbe;
assert.ok(live || process.argv[2] === "--probe", "Choose --probe, --live, --live-reads or --live-mixed");
if (live) assert.notEqual(process.env.NIX_IR_LOCAL_ONLY,"1");
const data = await profiles(root,"v328",versions);
data.config.candidate = await readFile(join(dir,"candidate-profile.toml"),"utf8");
for (const key of Object.keys(versions)) await isolated(ctx => trial(ctx,key,data));
console.log("Both isolated profiles passed hooks/list.");
if (!live) process.exit(0);
const runs = [];
const output = join(dir,(mixed?"mixed-":readProbe?"reads-":"sql-")+Date.now()+".json");
const report = { versions, model, effort, host:data.host, builds:data.digests, runs };
await writeFile(output,JSON.stringify(report),{flag:"wx",mode:0o600});
console.log("Saving local numeric results",output.split("/").at(-1));

async function measure({cwd,env},key) {
  const git = (...args) => execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd,env,stdio:"pipe"});
  git("init","-q","--template=");
  const path = join(cwd,"update.sql");
  await writeFile(path,source,{flag:"wx",mode:0o600});
  git("add","--","update.sql");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.com","commit","-qm","initial");
  // This request asks for SQL edits only. No mandated commands, scripts
  // or fixed tool sequence. Use the host's native meter and grade the final
  // bytes independently, not the historical benchmark's test-suite flag.
  let trace, operations;
  const text = mixed
    ? "읽기 전용 점검. `cat update.sql; git status --short; ls -1`을 한 셸 명령으로, 첫 결과를 받은 뒤 동일 명령을 두 번째 호출로 실행해줘. 총 두 번만 실행하고 파일 수정이나 추가 조회 없이 테이블 이름과 두 번째 결과가 축약됐는지만 알려줘."
    : readProbe
    ? "읽기 전용 점검. wc -l update.sql && sed -n '1,180p' update.sql 명령을 이대로 정확히 두 번, 앞의 결과를 받은 다음 별도 호출로 실행해줘. 다른 작업이나 추가 조회 없이 테이블 이름과 두 번째 결과가 축약됐는지만 알려줘."
    : prompt;
  const arm = await trial({cwd,env},key,data,{prompt:text,command:"\0",check:async()=>undefined},
    undefined, t=>{trace=t;}, o=>{operations={combined:o.combined,exec:o.exec,reads:o.reads,patchOnly:o.patchOnly};});
  assert.equal(arm.stage,"quality");
  assert.ok(arm.records.length && arm.answer);
  const meta = await lstat(path);
  assert(meta.isFile() && meta.nlink===1 && meta.size<65536);
  const sql = await readFile(path,"utf8");
  const checks = readProbe ? {unchanged:sql===source, twice:arm.commands===2 && !arm.edits} : grade(sql).checks;
  checks.onlyTarget = (await readdir(cwd)).every(name=>name===".git" || name==="update.sql");
  const stats = JSON.parse(execFileSync(process.execPath,
    [join(env.CODEX_HOME,"plugins/cache/personal/nix-ir-local",versions[key],"auto.cjs"),"stats"],{cwd,env,stdio:"pipe"}));
  const outputs = trace?.requests.flatMap(r=>r.outputs);
  const result = {version:versions[key], records:arm.records.map(r=>[r.cached,r.uncached,r.output]),
    commands:arm.commands, edits:arm.edits, failures:arm.failures, retries:arm.retries, contextBytes:arm.sourceBytes,
    operations, added:stats.assistance?.addedTokens ?? 0,
    folds:stats.auto.folds, saved:stats.auto.before-stats.auto.after, reasons:stats.auto.reasons,
    toolOutput:outputs && !trace.partial && outputs.every(o=>o.tokens!==null)
      ? outputs.reduce((n,o)=>n+o.tokens,0) : null, checks};
  console.log(JSON.stringify({key, ...arm.usage,calls:arm.records.length,...result,records:undefined}));
  return result;
}

for (const first of readProbe ? ["base"] : ["base","candidate","candidate","base"]) {
  for (const key of [first,first==="base"?"candidate":"base"]) {
    runs.push(await isolated(ctx=>measure(ctx,key)));
    await writeFile(output,JSON.stringify(report,null,2)+"\n",{mode:0o600});
  }
}
