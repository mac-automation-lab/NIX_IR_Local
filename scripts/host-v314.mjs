// A fresh Codex home per arm. Only --live copies authentication and starts
// a thread. The --probe path ends after hooks/list, before thread/start.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { codexHome, desktopCLI } from "./installed-hooks.mjs";
import { versions, model, effort, counts, plus, empty } from "./check-v314.mjs";

const privateFile = { mode:0o600, flag:"wx" };
const hookFile = "hooks/hooks.json";
const id = "nix-ir-local@personal";
export const boundSeries = series => ["v320","v321","v322","v323"].includes(series);
export const measuredSeries = series => ["v318","v319"].includes(series) || boundSeries(series);
export const delegatedSeries = series => series==="v316" || series==="v317" || measuredSeries(series);

async function payload(path, version) {
  const files = new Map();
  async function walk(sub) {
    for (const entry of await readdir(join(path,sub),{withFileTypes:true})) {
      const key = join(sub,entry.name);
      if (entry.isDirectory()) await walk(key);
      else {
        assert.ok(entry.isFile());
        files.set(key,await readFile(join(path,key)));
      }
    }
  }
  await walk("");
  for (const key of ["plugin.json",".codex-plugin/plugin.json"]) {
    const data = JSON.parse(files.get(key));
    assert.equal(data.name,"nix-ir-local");
    assert.equal(data.version,version);
  }
  assert.ok(files.has("auto.cjs") && files.has("server.cjs"));
  return files;
}

async function approved(path) {
  const sections = (await readFile(path,"utf8")).split(/(?=^\[)/mu)
    .filter(s=>s.startsWith('[plugins."'+id+'"]') || s.startsWith('[hooks.state."'+id+':hooks/hooks.json:'));
  assert.equal(sections.length,4);
  return sections.map(section=>section.split("\n").filter((line,i)=>
    i===0 || /^(?:trusted_hash|trusted_content_hash|enabled)\s*=/u.test(line)).join("\n")).join("\n\n")+"\n";
}

// Capture only the installed baseline and the four scoped review sections.
// Never overwrite an earlier snapshot, write a review, or invoke a hook.
export async function saveBase(root,ctx,series="v314",pair=versions) {
  const dir=join(root,".deploy",series);
  const base=await payload(join(codexHome,"plugins/cache/personal/nix-ir-local",pair.base),pair.base);
  const config=await approved(join(codexHome,"config.toml"));
  await trial(ctx,"base",{base,config:{base:config}});
  await mkdir(dir,{recursive:true,mode:0o700});
  await mkdir(join(dir,"base"),{mode:0o700});
  for (const [name,bytes] of base) {
    const path=join(dir,"base",name);
    await mkdir(dirname(path),{recursive:true,mode:0o700});
    await writeFile(path,bytes,privateFile);
  }
  await writeFile(join(dir,"base-profile.toml"),config,privateFile);
}

export async function reviewProfiles(root,series,inputOnly) {
  const dir=join(root,".deploy",series);
  // Bound runs use only separately supplied review snapshots. The diagnostic
  // path loads no review sections at all and cannot start a plugin trial.
  if (boundSeries(series) && inputOnly) return;
  return {
    base:await approved(join(dir,"base-profile.toml")),
    candidate:await approved(boundSeries(series)?join(dir,"candidate-profile.toml"):join(codexHome,"config.toml")),
  };
}

export async function profiles(root,series="v314",pair=versions,{inputOnly=false}={}) {
  const host = execFileSync(desktopCLI,["--version"],{stdio:"pipe",encoding:"utf8"}).trim();
  assert.match(host,/^codex-cli \d+\.\d+\.\d+(?:-alpha[.\d]+)?$/u);
  const config = await reviewProfiles(root,series,inputOnly);
  const base = await payload(join(root,".deploy",series,"base"),pair.base);
  const candidate = await payload(join(root,"dist/plugins/nix-ir-local"),pair.candidate);
  // Reuse only the reviewed launcher paths, and only for otherwise identical
  // hooks. No edits to hook approvals or to any user's plugin are made here.
  const portable = JSON.parse(candidate.get(hookFile)), installed = JSON.parse(base.get(hookFile));
  for (const [event,mode] of [["SessionStart","session"],["UserPromptSubmit","hook"],["PostToolUse","result"]]) {
    const command = ' "$PLUGIN_ROOT/auto.cjs" '+mode;
    const entry = portable.hooks[event][0].hooks[0];
    assert.equal(entry.command,"node"+command);
    entry.command = installed.hooks[event][0].hooks[0].command;
    assert.ok(entry.command.endsWith(command));
  }
  assert.deepEqual(portable,installed);
  candidate.set(hookFile,base.get(hookFile));
  for (const key of ["mcp.json",".mcp.json"]) {
    const launcher = JSON.parse(base.get(key)).mcpServers["nix-ir-local"];
    assert.ok(["node",process.execPath].includes(launcher.command));
    assert.deepEqual(launcher.args,["./server.cjs"]);
    assert.equal(launcher.cwd,"./");
    candidate.set(key,base.get(key));
  }
  const digest = files => {
    const h = createHash("sha256");
    for (const key of [...files.keys()].sort()) {
      h.update(key+"\0"+files.get(key).length+"\0").update(files.get(key));
    }
    return h.digest("hex");
  };
  const protocol=new Map();
  for (const name of ["host","tasks","verify","check"]) {
    protocol.set(name,await readFile(join(root,"scripts",name+"-v314.mjs")));
  }
  if (series==="v315") protocol.set("comparison",await readFile(join(root,"scripts/check-v315.mjs")));
  const delegated=delegatedSeries(series);
  if (delegated) for (const name of ["development","check"])
    protocol.set(name+"-v316",await readFile(join(root,"scripts",name+"-v316.mjs")));
  if (series==="v317") for (const name of ["check-v317","review-v316","context-v317"])
    protocol.set(name,await readFile(join(root,"scripts",name+".mjs")));
  if (measuredSeries(series)) {
    protocol.set("check-v318",await readFile(join(root,"scripts/check-v318.mjs")));
    protocol.set("meter",await readFile(join(root,"dist/optimize/requestTrace.js")));
  }
  if (series==="v319" || boundSeries(series)) {
    protocol.set("check-v319",await readFile(join(root,"scripts/check-v319.mjs")));
    protocol.set("tokens",await readFile(join(root,"dist/benchmark/tokens.js")));
    protocol.set("dependencies",await readFile(join(root,"pnpm-lock.yaml")));
  }
  const baseDigest=digest(base);
  if (boundSeries(series)) {
    const {assertBaseDigest}=await import("./check-v320.mjs");
    assertBaseDigest(baseDigest);
    for (const name of ["check-v320","context-v317","installed-hooks"])
      protocol.set(name,await readFile(join(root,"scripts",name+".mjs")));
    if (boundSeries(series) && series!=="v320") protocol.set("check-v321",await readFile(join(root,"scripts/check-v321.mjs")));
    if (series==="v322" || series==="v323") for (const name of ["check-v322","nonincrease"])
      protocol.set(name,await readFile(join(root,"scripts",name+".mjs")));
    if (series==="v323") {
      for (const name of ["check-v323","exec-observations"])
        protocol.set(name,await readFile(join(root,"scripts",name+".mjs")));
      protocol.set("prior-trial",await readFile(join(root,"benchmarks/v3.22-live.json")));
    }
    protocol.set("mode",Buffer.from(inputOnly?"input-only":"live"));
    if (!inputOnly) for (const key of ["base","candidate"])
      protocol.set(key+"-review",Buffer.from(config[key]));
  }
  return {series,delegated,host,base,candidate,config,digests:{base:baseDigest,candidate:digest(candidate),protocol:digest(protocol)}};
}

async function profile(ctx, key, data, live) {
  const home = ctx.env.CODEX_HOME;
  if (live) await writeFile(join(home,"auth.json"),await readFile(join(codexHome,"auth.json")),privateFile);
  await writeFile(join(home,"config.toml"),data.config[key],privateFile);
  const plugin = join(home,"plugins/cache/personal/nix-ir-local",JSON.parse(data[key].get("plugin.json")).version);
  for (const [name,bytes] of data[key]) {
    const path = join(plugin,name);
    await mkdir(dirname(path),{recursive:true,mode:0o700});
    await writeFile(path,bytes,privateFile);
  }
  return join(plugin,hookFile);
}

// Only native response units, never a sum of cumulative notifications. Check
// them against BOTH native running totals and the terminal RPC counters.
export function records(text, thread, turn) {
  const seen = new Map();
  let total = empty();
  for (const line of text.split("\n")) {
    if (!line.includes('"token_usage_record"')) continue;
    const {type,payload:p} = JSON.parse(line);
    if (type!=="token_usage_record") continue;
    assert.ok(p.thread_id===thread && p.session_id===thread && p.turn_id===turn && p.model===model);
    assert.ok(typeof p.response_id==="string" && p.response_id);
    const normalize = u => counts(u.input_tokens,u.cached_input_tokens,u.output_tokens,u.total_tokens);
    const row = normalize(p.usage);
    if (seen.has(p.response_id)) {
      assert.deepEqual(seen.get(p.response_id),row);
      continue;
    }
    total = plus(total,row);
    assert.deepEqual(normalize(p.thread_token_usage),total);
    assert.deepEqual(normalize(p.turn_token_usage),total);
    seen.set(p.response_id,row);
  }
  return {rows:[...seen.values()],total};
}

async function native(home,thread,turn,usage,capture,observe) {
  // app-server can flush the file slightly after turn/completed.
  const dir = join(home,"sessions");
  for (let i=0;i<40;i++) {
    const files = (await readdir(dir,{recursive:true}).catch(()=>[])).filter(p=>p.endsWith("-"+thread+".jsonl"));
    if (files.length===1) {
      const path = join(dir,files[0]);
      const stat = await lstat(path);
      assert.ok(stat.isFile() && stat.nlink===1 && stat.size<32*1024*1024 && await realpath(path)===path);
      const raw = await readFile(path,"utf8");
      const result = records(raw.slice(0,raw.lastIndexOf("\n")+1),thread,turn);
      if (result.rows.length && result.total.total===usage.total) {
        assert.deepEqual(result.total,usage);
        if (capture) {
          // Use the same meter on both isolated transcripts. No prompt,
          // command, output string or tool identifier leaves this process.
          const events=raw.slice(0,raw.lastIndexOf("\n")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
          const done=events.some(e=>e.type==="event_msg" && e.payload?.type==="task_complete" && e.payload.turn_id===turn);
          if (!done && i<39) { await delay(100); continue; }
          const {traceRequests}=await import("../dist/optimize/requestTrace.js");
          capture(traceRequests(events,thread,turn)??null);
          if (observe) {
            const {execObservations}=await import("./exec-observations.mjs");
            observe(execObservations(events));
          }
        }
        return result.rows;
      }
    }
    await delay(100);
  }
  throw Error("No matching native usage");
}

export function verifiedSuite(item, task) {
  const command = String(item.command);
  const requested = task.command;
  if (command !== requested && !["/bin/zsh","/bin/bash","/bin/sh","zsh","bash","sh"].some(shell =>
      ["-lc","-c"].some(mode=>["'",'"'].some(q=>command===shell+" "+mode+" "+q+requested+q)))) return false;
  const text = String(item.aggregatedOutput).replaceAll("\r\n","\n");
  const rows = [...text.matchAll(/^\s*✓ ([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?) \((\d+) tests?\) \d+ms\s*$/gmu)];
  return rows.length===1 && rows[0][1]==="src/tests/"+task.suite+".test.ts" &&
    Number(rows[0][2])===task.tests && /Test Files\s+1 passed\s+\(1\)/u.test(text) &&
    new RegExp("Tests\\s+"+task.tests+" passed\\s+\\("+task.tests+"\\)").test(text);
}

// Bound runs require evidence from the measured tool as well as a fresh retest.
// Never interpret arbitrary shell fragments or follow a model-selected path.
function shellWrapper(command) {
  return /^(?:\/bin\/)?(?:zsh|bash|sh) -(?:lc|c) (['"])(.*)\1$/u.exec(command);
}

export async function measuredSuite(item, task, tmp) {
  if (item.status!=="completed" || item.exitCode!==0 || typeof item.command!=="string" ||
      item.command.length>1024) return false;
  const wrapped=shellWrapper(item.command);
  const cmd=wrapped?.[2]??item.command;
  if (cmd===task.command) return verifiedSuite(item,task);
  if (!cmd.startsWith(task.command)) return false;
  const suffix=cmd.slice(task.command.length);
  if (String(item.aggregatedOutput??"").trim()) return false;
  // For a literal null redirect, the isolated retest supplies the exact count.
  if (/^ *> *\/dev\/null(?: +2>&1)?$/u.test(suffix)) return true;
  const log=/^ *> *("?)\$TMPDIR\/([a-zA-Z0-9_-]{1,64}\.log)\1(?: +2>&1)?$/u.exec(suffix);
  if (!log || wrapped?.[1]==='"') return false;
  let file;
  try {
    const path=join(tmp,log[2]);
    if (await realpath(path)!==path) return false;
    file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await file.stat();
    if (!stat.isFile() || stat.nlink!==1 || !stat.size || stat.size>65536) return false;
    const {buffer,bytesRead}=await file.read(Buffer.alloc(stat.size+1),0,stat.size+1,0);
    return bytesRead===stat.size && verifiedSuite({
      command:task.command,aggregatedOutput:buffer.toString("utf8",0,bytesRead),
    },task);
  } catch { return false; }
  finally { await file?.close(); }
}

export async function trial(ctx, key, data, task, signal, capture, observe) {
  const {cwd,env} = ctx;
  const home = env.CODEX_HOME;
  // Input-only trials never load a plugin, a trust profile or a hook.
  const inputOnly=data.contexts instanceof Map;
  let hookPath, context;
  if(inputOnly) {
    if(task) {
      context=data.contexts.get(task.prompt)?.[key];
      assert.ok(typeof context==="string" && context.length);
      await writeFile(join(home,"auth.json"),await readFile(join(codexHome,"auth.json")),privateFile);
    }
  } else hookPath = await profile(ctx,key,data,Boolean(task));
  signal?.throwIfAborted();
  const child = spawn(desktopCLI,["app-server","--disable","apps","--disable","memories","--disable","remote_plugin",
    ...(data.delegated ? ["--enable","multi_agent","--enable","multi_agent_v2","-c","agents.max_depth=1","-c","agents.max_threads=2"] :
      ["--disable","multi_agent","--disable","multi_agent_v2"]),"-c",'web_search="disabled"',
    "-c",'model_reasoning_effort="'+effort+'"',"-c","sandbox_workspace_write.network_access=false",
    "-c","sandbox_workspace_write.exclude_tmpdir_env_var=false","-c","sandbox_workspace_write.exclude_slash_tmp=true"],
    {cwd,env,stdio:["pipe","pipe","ignore"]});
  child.on("error",()=>child.stdout.destroy());
  child.stdin.on("error",()=>child.stdout.destroy());
  const closed = new Promise(resolve=>child.once("close",resolve));
  const abort = () => child.kill("SIGTERM");
  signal?.addEventListener("abort",abort);
  const timeout = setTimeout(()=>child.kill("SIGKILL"),task?240000:20000);
  const send = (method,params,id) => child.stdin.write(JSON.stringify({method,params,id})+"\n");
  let stage = "initialize", thread, turn, submissions=0, answered=false, tested;
  const operations = {requestedChecks:0,reads:0,other:0,exactChecks:0,suiteEvidence:0};
  const spawned=new Set();
  const arm = {usage:empty(),records:[],...(data.delegated?{childRecords:[]}:{}),commands:0,edits:0,mcp:0,failures:0,retries:0,sourceBytes:0,
    commandSeen:false,answer:false,tests:false,patch:false,valid:false,stage:"initialize"};
  try {
    send("initialize",{clientInfo:{name:"nix_ir_pair",version:"3.14.0"},capabilities:{experimentalApi:true}},1);
    for await (const line of createInterface({input:child.stdout})) {
      const {method,params,result,id:rpc,error} = JSON.parse(line);
      if (error || (method==="error" && !params.willRetry)) throw Error("Codex RPC failure");
      assert.ok(!method || rpc==null);
      if (rpc===1) {
        assert.equal(result.codexHome,home);
        send("initialized",{});
        send("hooks/list",{cwds:[cwd]},2);
      } else if (rpc===2) {
        stage="hooks";
        const row = result.data[0];
        assert.ok(!row.errors.length);
        if (inputOnly) {
          assert.equal(row.hooks.length,0);
          if (!task) return;
          arm.sourceBytes=Buffer.byteLength(context);
        } else {
          assert.deepEqual(row.hooks.map(h=>h.eventName).sort(),["postToolUse","sessionStart","userPromptSubmit"]);
          assert.ok(row.hooks.every(h=>h.enabled && h.sourcePath===hookPath && h.pluginId===id && h.trustStatus==="trusted"));
          if (!task) return;
          const auto = (...args) => JSON.parse(execFileSync(process.execPath,[join(dirname(hookPath),"../auto.cjs"),...args],
            {cwd,env,stdio:"pipe",timeout:15000}));
          for (const k of ["all","compression","optimize","v3"]) assert.equal(auto(k,"on")[k],true);
          assert.equal(auto("split-usage").initialized,true);
          assert.equal(auto("stats").commands,0);
        }
        // Persist for the duration of this isolated arm only, to read the
        // per-response records that --ephemeral intentionally omits.
        send("thread/start",{cwd,model,ephemeral:false,sandbox:"workspace-write",approvalPolicy:"never"},3);
      } else if (rpc===3) {
        stage="sandbox";
        const p = result.sandbox;
        assert.ok(result.cwd===cwd && result.model===model && result.modelProvider==="openai" && !result.thread.ephemeral);
        assert.equal(result.reasoningEffort,effort);
        assert.ok(p.type==="workspaceWrite" && !p.networkAccess && p.excludeSlashTmp && !p.excludeTmpdirEnvVar &&
          p.writableRoots.every(path=>path===cwd || path===env.TMPDIR));
        thread=result.thread.id;
        stage="turn";
        const text=inputOnly ? task.prompt+"\n\n"+context : task.prompt;
        send("turn/start",{threadId:thread,input:[{type:"text",text,text_elements:[]}]},4);
      } else if (rpc===4) turn=result.turn.id;
      else if (!thread || params?.threadId!==thread) continue;
      else if (method==="error" && params.willRetry) arm.retries++;
      else if (method==="thread/tokenUsage/updated" && params.turnId===turn) {
        const u=params.tokenUsage.total;
        if (u.totalTokens) arm.usage=counts(u.inputTokens,u.cachedInputTokens,u.outputTokens,u.totalTokens);
      } else if (method==="hook/completed") {
        const h=params.run;
        assert.ok(!inputOnly && h.sourcePath===hookPath && h.status!=="failed");
        if (h.eventName==="userPromptSubmit") {
          submissions++;
          assert.equal(h.status,"completed");
          arm.sourceBytes=Buffer.byteLength(h.entries.filter(e=>e.kind==="context").map(e=>e.text).join("\n"));
        }
      } else if (method==="item/completed") {
        const item=params.item;
        if (item.type==="agentMessage") answered=Boolean(item.text.trim()) &&
          (item.phase==null || ["final_answer","finalAnswer"].includes(item.phase));
        if (item.type==="collabAgentToolCall" && item.tool==="spawnAgent")
          for (const id of item.receiverThreadIds??[]) spawned.add(id);
        if (item.type==="fileChange") {
          arm.edits++;
          if (item.status!=="completed") arm.failures++;
          else tested=undefined;
        } else if (item.type==="commandExecution") {
          arm.commands++;
          if (observe) {
            const command=typeof item.command==="string" ? item.command : "";
            if (command.includes(task.command)) {
              operations.requestedChecks++;
              if ((shellWrapper(command)?.[2]??command)===task.command) operations.exactChecks++;
            }
            else if (/(?:^|[\s'"])(?:cat|rg|grep|sed|head|tail|awk|nl|ls|find)\s/u.test(command)) operations.reads++;
            else operations.other++;
          }
          if (item.status!=="completed" || item.exitCode!==0) arm.failures++;
          else if (item.cwd===cwd && (boundSeries(data.series)
            ? await measuredSuite(item,task,env.TMPDIR)
            : String(item.command).includes(task.command))) {
            if (observe) operations.suiteEvidence++;
            tested=await task.check();
          }
        } else if (item.type==="mcpToolCall") {
          arm.mcp++;
          if (item.status!=="completed") arm.failures++;
        }
      } else if (method==="turn/completed") {
        assert.ok(params.turn.status==="completed" && params.turn.id===turn && submissions===(inputOnly ? 0 : 1));
        arm.answer=answered;
        stage="records";
        arm.records=await native(home,thread,turn,arm.usage,capture,
          observe ? signals=>observe({...signals,...operations}) : undefined);
        if (data.delegated) {
          const {descendants}=await import("./development-v316.mjs");
          const children=await descendants(home,thread,turn,spawned);
          arm.childRecords=children.map(rows=>rows.length);
          arm.records.push(...children.flat());
          arm.usage=arm.records.reduce(plus,empty());
        }
        stage="quality";
        const final = await task.check();
        arm.patch=Boolean(final);
        const proof=final && await task.retest();
        arm.commandSeen=Boolean(tested && tested===final);
        arm.tests=Boolean(proof && proof.hash===final && await task.check()===final &&
          verifiedSuite({command:task.command,aggregatedOutput:proof.report},task));
        arm.valid=arm.answer && arm.tests && arm.patch && arm.commandSeen;
        arm.stage=arm.valid?"complete":stage;
        return arm;
      }
    }
    throw Error("CLI closed");
  } catch (error) {
    if (!task) throw Error(key+" probe failed at "+stage);
    console.error(JSON.stringify({stage,code:error?.code??"host_error",
      line:error?.stack?.match(/host-v314\.mjs:(\d+)/u)?.[1]}));
    arm.stage=stage;
    return arm;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort",abort);
    child.stdin.end();
    child.kill();
    const kill = setTimeout(()=>child.kill("SIGKILL"),3000);
    await closed;
    clearTimeout(kill);
  }
}
