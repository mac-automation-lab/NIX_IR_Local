// Two Git fixes plus optional standalone fixtures. Run the regression
// suites before benchmarks. Only --live opens authenticated Codex threads.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cacheDir, codexHome, desktopCLI } from "./installed-hooks.mjs";
import { countTokens } from "../dist/benchmark/tokens.js";

const model = "gpt-6.3-astra", effort = "medium";
const published = [
  {
    before: "4c30362938ff439d2f887e776a9cf7fcc6f467d9",
    target: "bbdf991fa67fcce1559feb6d506c3f7ad5a6f4c9",
    file: "src/optimize/project.ts", test: "src/tests/projectStats.test.ts", tests: 6,
    prompt: "src/optimize/project.ts의 evidence 메서드에서 거부 사유가 표시되지 않는 문제를 고쳐 줘. " +
      "거부된 기록에 사유가 있는 경우에만 denialReason을 반환하도록 automaticFolds 다음에 조건부 스프레드를 추가해 줘.",
    order: ["off","on"],
  },
  {
    before: "2919feffe6ee3ff1da8b2b6a4ee64ef6c0f8a123",
    target: "0dabdb4a4dab1c67bf18a48c01717c363434d0bf",
    file: "src/optimize/hooks.ts", test: "src/tests/nonGitReads.test.ts", tests: 8,
    prompt: "src/optimize/hooks.ts의 sameProject 함수에서 Git 밖의 하위 폴더를 다른 프로젝트로 판정하는 문제를 고쳐 줘. " +
      "active 호출에 현재 바인딩의 디렉터리를 읽기 범위로 넘겨 줘.",
    order: ["on","off"],
  },
];
const command = task => "pnpm exec vitest run " + task.test;
const request = task => task.prompt + " 해당 함수만 apply_patch로 수정하고 " + command(task) + " 실행 후 결과를 간단히 알려 줘.";
const source = fileURLToPath(new URL("../", import.meta.url));
const built = join(source, "dist/plugins/nix-ir-local");
const inputs = ["src","package.json","tsconfig.json","pnpm-lock.yaml"];

export async function runDevelopment(version, aggregate, extra = []) {
  const live = process.argv[2] === "--live";
  assert.equal(process.argv.length, live ? 3 : 2, "Pass only --live or no arguments");
  try {
    await run(version,aggregate,[...published,...extra],live);
  } catch (error) {
    if (!live) throw error;
    // Raw CLI errors can include paths, account details or tool results.
    console.error("Live development benchmark incomplete. Check preflight, build, login and hook review.");
    process.exitCode=1;
  }
}

async function run(version, aggregate, tasks, live) {
  if (live) assert.notEqual(process.env.NIX_IR_LOCAL_ONLY, "1");
  const host = live && execFileSync(desktopCLI, ["--version"], {encoding:"utf8",stdio:"pipe"}).trim();
  if (live) assert.ok(/^codex-cli \d+\.\d+\.\d+(?:-alpha[.\d]+)?$/u.test(host));

  // The non-Git tests need a temp directory without an enclosing repository.
  // Reuse exactly the same paths in all arms, with fresh settings each time.
  const root = await realpath(await mkdtemp(join(tmpdir(), "nix-dev-")));
  const cwd = join(root,"project"), home = join(root,"codex"), scratch = join(root,"tmp");
  const plugin = join(home,"plugins/cache/personal/nix-ir-local",version);
  const hookPath = join(plugin,"hooks/hooks.json");
  const env = {
    PATH: process.env.PATH, HOME: root, CODEX_HOME: home, TMPDIR: scratch, CI: "1", NO_COLOR: "1",
    NIX_IR_HOME: join(root,"settings"), NIX_IR_LOCAL_ONLY: "1", COREPACK_ENABLE_NETWORK: "0",
    COREPACK_HOME: process.env.COREPACK_HOME || join(homedir(),".cache/node/corepack"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
  };
  const options = {cwd,env,stdio:"pipe",timeout:30000,maxBuffer:32*1024*1024};
  const git = (dir,...args) => execFileSync("git",["-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",...args],
    {...options,cwd:dir});
  const original = (tree,file) => git(source,"show",tree+":"+file);
  const auto = (...args) => JSON.parse(execFileSync(process.execPath,[join(plugin,"auto.cjs"),...args],options));
  async function prepare(task) {
    for (const dir of [cwd,home,scratch,env.NIX_IR_HOME]) {
      await rm(dir,{recursive:true,force:true});
      await mkdir(dir,{mode:0o700});
    }
    let paths;
    if (task.prepare) paths = await task.prepare(cwd);
    else {
      const archive = git(source,"archive","--format=tar",task.target,...inputs);
      execFileSync("tar",["-xf","-"],{...options,input:archive});
      assert.ok((await readFile(join(cwd,"pnpm-lock.yaml"))).equals(await readFile(join(source,"pnpm-lock.yaml"))));
      paths = git(source,"ls-tree","-rz","--name-only",task.target,...inputs).toString().split("\0").filter(Boolean);
    }
    const reference = new Map();
    for (const name of paths) {
      const file = join(cwd,name);
      reference.set(name,{bytes:await readFile(file),mode:(await lstat(file)).mode});
    }
    if (!task.prepare) await writeFile(join(cwd,task.file),original(task.before,task.file));
    git(cwd,"init","-q","--template=");
    git(cwd,"add","--all");
    await cp(join(source,"node_modules"),join(cwd,"node_modules"),{recursive:true,verbatimSymlinks:true});
    return reference;
  }
  async function preflight(task) {
    const reference = await prepare(task);
    const test = () => {
      const result = spawnSync("pnpm",command(task).split(" ").slice(1),options);
      if (result.error) throw result.error;
      const output = result.stdout.toString() + result.stderr.toString();
      return {status:result.status,output};
    };
    const before = test();
    if (task.expectedFailures) assert.ok(new RegExp("Tests\\s+"+task.expectedFailures+" failed").test(before.output));
    assert.ok(before.status===1 && /Tests\s+\d+ failed/u.test(before.output),"Regression did not fail before the fix");
    await writeFile(join(cwd,task.file), task.fixed ?? original(task.target,task.file));
    const fixed = test();
    assert.ok(fixed.status===0 && new RegExp("Tests\\s+"+task.tests+" passed").test(fixed.output),"Regression suite failed on reference code");
    await verifyFiles(reference,task);
  }

  // Check the complete source snapshot against Git without invoking any changed
  // tests, model-created scripts, or Git configuration after the model runs.
  async function verifyFiles(reference,task) {
    const paths = [...reference.keys()];
    const actual = [];
    async function walk(sub) {
      for (const d of await readdir(join(cwd,sub),{withFileTypes:true})) {
        if (!sub && [".git","node_modules"].includes(d.name)) { assert.ok(d.isDirectory()); continue; }
        const name = join(sub,d.name);
        if (d.isDirectory()) await walk(name);
        else { assert.ok(d.isFile()); actual.push(name); }
      }
    }
    await walk("");
    assert.deepEqual(actual.sort(),paths.sort());
    let patch;
    for (const file of paths) {
      const path = join(cwd,file), info = await lstat(path);
      assert.ok(info.isFile() && info.nlink===1 && await realpath(path)===path && info.size<2**20);
      assert.equal(info.mode,reference.get(file).mode);
      const bytes = await readFile(path);
      if (file===task.file) patch=bytes;
      if (file===task.file && task.verifyPatch) task.verifyPatch(bytes);
      else assert.ok(bytes.equals(reference.get(file).bytes),"Unexpected file contents");
    }
    return patch;
  }

  // Share only CLI authentication. ON loads the complete reviewed plugin, so
  // any skill or tool overhead contributes to its measured input as well.
  async function profile(enabled,probe) {
    if (!probe) await symlink(join(codexHome,"auth.json"),join(home,"auth.json"));
    if (!enabled) return;
    const manifest = JSON.parse(await readFile(join(built,"plugin.json"),"utf8"));
    assert.equal(manifest.version,version);
    assert.equal(manifest.name,"nix-ir-local");
    const sections = (await readFile(join(codexHome,"config.toml"),"utf8")).split(/(?=^\[)/m).filter(s =>
      s.startsWith('[plugins."nix-ir-local@personal"]') ||
      s.startsWith('[hooks.state."nix-ir-local@personal:hooks/hooks.json:'));
    assert.equal(sections.length,4,"Review all three NIX-IR hooks first.");
    await writeFile(join(home,"config.toml"),sections.join("\n"),{mode:0o600,flag:"wx"});
    await cp(cacheDir,plugin,{recursive:true,filter:async path=>{
      const info=await lstat(path);
      assert.ok(info.isFile() || info.isDirectory(),"Invalid plugin entry");
      return true;
    }});
    for (const name of ["auto.cjs","server.cjs"]) {
      assert.ok((await readFile(join(plugin,name))).equals(await readFile(join(built,name))),
        "Installed plugin differs from the benchmark build");
    }
  }

  async function trial(task,enabled,probe=false) {
    const reference = probe ? undefined : await prepare(task);
    await profile(enabled,probe);
    const child = spawn(desktopCLI,["app-server","--disable","apps","--disable","memories","--disable","remote_plugin",
      "--disable","multi_agent","--disable","multi_agent_v2","-c",'web_search="disabled"',
      "-c",'model_reasoning_effort="'+effort+'"',"-c","sandbox_workspace_write.network_access=false",
      "-c","sandbox_workspace_write.exclude_tmpdir_env_var=false","-c","sandbox_workspace_write.exclude_slash_tmp=true"],
      {cwd,env,stdio:["pipe","pipe","ignore"]});
    child.on("error",()=>child.stdout.destroy());
    child.stdin.on("error",()=>child.stdout.destroy());
    const timer = setTimeout(()=>child.kill("SIGKILL"),240000);
    const send = (method,params,id) => child.stdin.write(JSON.stringify({method,params,id})+"\n");
    let threadId,turnId,answered=false,submissions=0,commands=0,edits=0,sourceTokens=0,failures=0,checked=false,patched=false;
    let stage="initialize",testedPatch;
    const snapshots=[];
    try {
      send("initialize",{clientInfo:{name:"nix_ir_dev",version},capabilities:{experimentalApi:true}},1);
      for await (const line of createInterface({input:child.stdout})) {
        const {method,params,result,id,error}=JSON.parse(line);
        if (error || (method==="error" && !params.willRetry)) throw Error("Codex RPC failure");
        assert.ok(!method || id==null,"External approval request");
        if (id===1) {
          assert.equal(result.codexHome,home);
          send("initialized",{});
          send("hooks/list",{cwds:[cwd]},2);
        } else if (id===2) {
          stage="hooks";
          const row=result.data[0];
          assert.ok(!row.errors.length);
          assert.deepEqual(row.hooks.map(h=>h.eventName).sort(),enabled?["postToolUse","sessionStart","userPromptSubmit"]:[]);
          assert.ok(row.hooks.every(h=>h.enabled && h.sourcePath===hookPath && h.pluginId==="nix-ir-local@personal" &&
            h.trustStatus==="trusted"),"Unreviewed hooks");
          if (probe) return;
          if (enabled) {
            for (const key of ["all","compression","optimize","v3"]) assert.equal(auto(key,"on")[key],true);
            assert.equal(auto("stats").commands,0);
          }
          send("thread/start",{cwd,model,ephemeral:true,sandbox:"workspace-write",approvalPolicy:"never"},3);
        } else if (id===3) {
          stage="sandbox";
          const p=result.sandbox;
          assert.ok(result.cwd===cwd && result.model===model && result.thread.ephemeral && result.modelProvider==="openai");
          assert.equal(result.reasoningEffort,effort);
          assert.ok(p.type==="workspaceWrite" && !p.networkAccess && p.excludeSlashTmp &&
            !p.excludeTmpdirEnvVar && p.writableRoots.every(path=>path===cwd || path===scratch),"Unexpected sandbox policy");
          threadId=result.thread.id;
          stage="turn";
          send("turn/start",{threadId,input:[{type:"text",text:request(task),text_elements:[]}]},4);
        } else if (id===4) turnId=result.turn.id;
        else if (!threadId || params?.threadId!==threadId) continue;
        else if (method==="thread/tokenUsage/updated" && params.turnId===turnId) {
          const {inputTokens:input,cachedInputTokens:cached,outputTokens:output,totalTokens:total}=params.tokenUsage.total;
          if (!total || total===snapshots.at(-1)?.total) continue;
          assert.ok([input,cached,output,total].every(Number.isSafeInteger));
          snapshots.push({input,cached,uncached:input-cached,output,total});
        } else if (method==="hook/completed") {
          const h=params.run;
          assert.ok(enabled && h.sourcePath===hookPath && h.status!=="failed");
          if (h.eventName==="userPromptSubmit") {
            submissions++;
            assert.ok(!snapshots.length && h.status==="completed");
            const text=h.entries.filter(e=>e.kind==="context").map(e=>e.text).join("\n");
            sourceTokens=countTokens(text);
            if (sourceTokens) assert.ok(text.includes(task.file),"Hook excerpt lacks the requested source path");
            else console.error("No source supplied for ON arm",tasks.indexOf(task)+1);
          }
        } else if (method==="item/completed") {
          const item=params.item;
          if (item.type==="agentMessage") answered=Boolean(item.text.trim());
          else if (item.type==="fileChange") {
            if (item.status==="completed") {
              assert.ok(item.changes.length && item.changes.every(c=>resolve(cwd,c.path)===join(cwd,task.file)));
              checked=false;
              patched=true;
            } else failures++;
            edits++;
          } else if (item.type==="commandExecution") {
            commands++;
            const ok=item.status==="completed" && item.exitCode===0;
            if (!ok) failures++;
            if (ok && patched && item.cwd===cwd && String(item.command).includes(command(task)) &&
                new RegExp("Tests\\s+"+task.tests+" passed").test(item.aggregatedOutput)) {
              checked=true;
              if (task.verifyPatch) testedPatch=await verifyFiles(reference,task);
            }
          } else assert.ok(["userMessage","reasoning","hookPrompt","functionCallOutput"].includes(item.type),"Unexpected tool "+item.type);
        } else if (method==="turn/completed") {
          stage="tests";
          assert.ok(params.turn.status==="completed" && params.turn.id===turnId && snapshots.length && answered);
          assert.ok(submissions===Number(enabled) && checked && edits && commands,"Unverified edits, checks or hook");
          stage="stats";
          const stats=enabled?auto("stats"):undefined;
          assert.equal(stats?.assistance?.addedTokens??0,sourceTokens);
          // Counts from the isolated plugin, not the model tool stream. Files
          // are distinct supplied paths. readAgain counts turns with at least
          // one recognized, verified read of any of those paths (at most one).
          const context=version==="3.12.0" ? {} : {
            sourceFiles:stats?.assistance?.files??0, readAgain:stats?.assistance?.readAgain??0,
          };
          assert.ok(Object.values(context).every(Number.isSafeInteger));
          const folds=stats?.auto.folds??0;
          assert.ok(Number.isSafeInteger(folds));
          stage="patch";
          const patch=await verifyFiles(reference,task);
          if (task.verifyPatch) assert.ok(patch.equals(testedPatch));
          if (version==="3.13.0") context.referenceExact=patch.equals(task.fixed??reference.get(task.file).bytes);
          return {patch,arm:{usage:snapshots.at(-1),snapshots,responses:snapshots.length,tools:commands+edits,commands,edits,failures,
            tests:task.tests,sourceTokens,folds,...context,verified:true}};
        }
      }
      throw Error("Codex closed before turn completion");
    } catch {
      // Even if verification aborts, retain all observed usage on stderr. Never
      // emit the raw response, source, commands, test output or RPC diagnostics.
      console.error(JSON.stringify({verified:false,task:tasks.indexOf(task)+1,enabled,probe,stage,
        snapshots,commands,edits,failures,sourceTokens,checked,patched}));
      throw Object.assign(Error("Development benchmark verification failed"),{stage});
    } finally {clearTimeout(timer);child.kill();}
  }

  try {
    for (const task of tasks) await preflight(task);
    if (!live) console.log(JSON.stringify({verified:true,regressions:tasks.length,tests:tasks.map(t=>t.tests)}));
    else {
      // Fail before spending model tokens if the installed worker is unreviewed.
      await trial(undefined,true,true);
      const pairs=[];
      for (const task of tasks) {
        const pair={order:task.order};
        const patches=[];
        for (const key of task.order) {
          // Stop before charging another arm if validation fails.
          const {patch,arm}=await trial(task,key==="on");
          patches.push(patch);
          pair[key]=arm;
          console.error("Verified",pairs.length+1,key,JSON.stringify(pair[key]));
        }
        pairs.push({...pair,samePatch:patches[0].equals(patches[1])});
      }
      console.log(JSON.stringify({version,scenario:"development",mode:"live",model,effort,host,estimatedOnly:true,
        weightsPerMillion:{uncached:200,cached:10,output:1000},pairs,aggregate:aggregate(pairs)},null,2));
    }
  } finally {await rm(root,{recursive:true,force:true});}
}
