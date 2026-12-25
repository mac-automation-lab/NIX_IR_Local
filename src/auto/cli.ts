import { homedir } from "node:os";
import { once } from "node:events";
import { isUtf8 } from "node:buffer";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { IRFailure } from "../converter/validate.js";
import { publicError } from "../host/tools.js";
import {
  allEnabled, composerEnabled, compressionEnabled, disable, enable, lookup, optimizationEnabled,
  registerLabel, registerRoot, reset, setAll, setComposer, setCompression, setOptimization,
  setV3, v3Enabled, getMenuName, setMenuName, delegation, delegationDigest, setDelegation,
} from "./bindings.js";
import { memoryKey, permitsGeneral, prepare, runGeneral, type GeneralResult } from "../compress/general.js";
import { forget, learningStats } from "../compress/memory.js";
import { inline, serveComposer } from "../compress/composer.js";
import { isPrimarySubmission, recordSubmission } from "../compress/receipt.js";
import { active, dashboard, dashboardDetails, initializeLive, Project, projectId } from "../optimize/project.js";
import { readComparison, readDevelopment, readDevelopment312, recordDevelopment312, readRelease } from "../optimize/comparison.js";
import { doctor, lifecycle, submitted, syncModel } from "../optimize/hooks.js";
import { releaseDiff, releaseTests } from "../optimize/releaseEvidence.js";
import { releasePlan } from "../optimize/releasePlan.js";
import { handoff } from "../optimize/handoff.js";
import { batch, workingSet } from "../optimize/workingSet.js";
import { configureLocations } from "../optimize/locator.js";
import { gather } from "../optimize/gather.js";
import { coverage } from "../optimize/coverage.js";
import { evaluateManual, maxLogLength } from "../optimize/logs.js";
import { usage } from "../optimize/usage.js";
import { focus, safeReadPath } from "../optimize/focus.js";
import { createTextStore } from "../host/textStore.js";
import { runAuto, type AutoResult } from "./gateway.js";

const [mode, ...args] = process.argv.slice(2);
const root = process.env.NIX_IR_HOME || join(homedir(), ".nix-ir");
const cwd = process.cwd();

async function stdin(maxBytes: number) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) throw new IRFailure("INPUT_LIMIT", "auto");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!isUtf8(bytes)) throw new IRFailure("INVALID_UTF8", "auto");
  return bytes.toString("utf8");
}

// This command may be used in a pipe. Ineligible/binary input must remain
// byte-for-byte intact. Switch to streaming once no candidate is possible.
async function filterLogs() {
  let size = 0, streaming = false;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (!streaming && (size += chunk.length) > maxLogLength * 4) {
      streaming = true;
      if (!process.stdout.write(Buffer.concat(chunks))) await once(process.stdout, "drain");
      chunks.length = 0;
    }
    if (!streaming) chunks.push(chunk);
    else if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
  }
  const bytes = Buffer.concat(chunks);
  const result = await (async () => {
    const binding = await active(root, cwd);
    if (!binding) return;
    const project = new Project(root, binding);
    if (streaming || !isUtf8(bytes)) {
      await project.skip(streaming ? "oversized" : "parse_error");
      return;
    }
    const result = await evaluateManual(bytes.toString("utf8"));
    if (!isDeepStrictEqual(binding, await active(root, cwd))) return;
    if ("reason" in result) {
      await project.skip(result.reason);
      return;
    }
    if (await project.record(result.before, result.after, result.repeats)) return result.body;
  })().catch(() => undefined);
  if (!streaming) process.stdout.write(result ?? bytes);
}

function block(reason: string) {
  return { decision: "block", reason: "[NIX-IR Local] " + reason };
}

function describeGeneral({ kind, before, after, learned, answer, usage }: GeneralResult) {
  const safe = answer.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "");
  const header = (kind === "chat" ? "독립 질문" : "코드 설명") + " · 입력 추정 " + before + " → " + after
    + " · 학습 표현 " + learned + "개 · 별도 Codex 실사용 " + (usage.input + usage.output) + " 토큰";
  return block(header + "\n\n" + safe);
}

function describe({ project, kind, result, usage }: AutoResult) {
  const data = result as { rev: number; summary?: string; question?: string; changes?: unknown; unchanged?: boolean };
  const label = usage ? "모델 " + (usage.input + usage.output) + " 토큰" : "모델 호출 0회";
  const body = data.question ?? data.summary ?? (data.unchanged ? "변경 없음" : JSON.stringify(data.changes));
  const safe = body.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ");
  return block(project + " · r" + data.rev + " · " + kind + " · " + label + "\n"
    + (safe.length > 1600 ? safe.slice(0, 1600) + "…" : safe));
}

async function main() {
  if (mode === "session" || mode === "result") {
    if (process.env.NIX_IR_CHILD === "1" || !isAbsolute(root)) return;
    return lifecycle(root, mode, JSON.parse(await stdin(2 * 1024 * 1024)));
  }
  if (mode === "hook") {
    if (process.env.NIX_IR_CHILD === "1" || !isAbsolute(root)) return;
    let event;
    try {
      event = JSON.parse(await stdin(2 * 1024 * 1024));
    } catch {
      // An invalid or oversized host envelope is not a recognized edit.
      return;
    }
    if (event?.hook_event_name !== "UserPromptSubmit" || typeof event.prompt !== "string"
      || typeof event.cwd !== "string" || !isAbsolute(event.cwd)) return;
    const reply = await submitted(root,event).catch(() => undefined);
    if (reply) return block(reply);
    const result = await runAuto(root, event.cwd, event.prompt, undefined, event.permission_mode === "plan");
    if (result) return describe(result);
    // Keep the original Codex turn even if the companion is stopped or the UI
    // is unsupported. Never re-dispatch a same-thread message via V1.4.
    const composer = await composerEnabled(root).catch(() => undefined);
    // V2 stays in this thread even if the keyboard helper is turned off.
    if (composer !== false || await optimizationEnabled(root).catch(() => true)) {
      if (composer && await compressionEnabled(root).catch(() => false)) {
        const active = await lookup(root, event.cwd).catch(() => undefined);
        if (active) {
          if (isPrimarySubmission(event)) await recordSubmission(root, event.prompt);
          if (event.permission_mode !== "plan") await registerLabel(root, active).catch(() => undefined);
        }
      }
      return workingSet(root, event).catch(() => undefined);
    }
    if (!permitsGeneral(event)) return;
    const id = typeof event.turn_id === "string" && event.turn_id
      ? JSON.stringify([event.session_id, event.turn_id]) : undefined;
    try {
      const reply = await runGeneral(root, event.cwd, event.prompt, id);
      // Empty stdout is essential: any plaintext would become extra developer context.
      return reply && describeGeneral(reply);
    } catch {
      return block("별도 Codex 응답을 확인하지 못했습니다. 중복 전송을 막기 위해 원문 전송을 중단했습니다.");
    }
  }
  if (!isAbsolute(root)) throw new IRFailure("INVALID_HOME", "auto");
  if (mode === "v3" && args.length === 1 && ["on","off","status"].includes(args[0])) {
    if (args[0] !== "status") await setV3(root,args[0] === "on");
    return { v3: await v3Enabled(root) };
  }
  if ((mode==="release-diff" || mode==="release-tests") && !process.stdin.isTTY) {
    if (args.length>(mode==="release-diff"?1:0) || !await v3Enabled(root) || !await active(root,cwd))
      throw new IRFailure("RELEASE_EVIDENCE_UNAVAILABLE","v3");
    const text=await stdin(2*1024*1024);
    return mode==="release-diff" ? releaseDiff(text,args[0]) : releaseTests(text);
  }
  if (mode === "release-plan" && !args.length && !process.stdin.isTTY) {
    if (!await v3Enabled(root) || !await active(root,cwd)) throw new IRFailure("PLAN_UNAVAILABLE","v3");
    return releasePlan(JSON.parse(await stdin(8192)));
  }
  if (mode === "handoff" && !args.length && !process.stdin.isTTY) {
    if (!await v3Enabled(root) || !await active(root, cwd)) throw new IRFailure("HANDOFF_UNAVAILABLE", "v3");
    return handoff(JSON.parse(await stdin(8192)));
  }
  if (mode === "batch" && !args.length && !process.stdin.isTTY)
    return batch(root, cwd, JSON.parse(await stdin(8192)));
  if (mode === "coverage" && !args.length) return coverage(root, cwd);
  if (mode === "locations" && !args.length && !process.stdin.isTTY)
    return configureLocations(root, cwd, JSON.parse(await stdin(4096)));
  if (mode === "gather" && !args.length && !process.stdin.isTTY)
    return gather(root, cwd, JSON.parse(await stdin(8192)));
  // Only an explicit invocation in the caller's execution environment can
  // run package scripts. Hook input can never select this command.
  if (mode === "checks" && !args.length && !process.stdin.isTTY) {
    const binding = await active(root,cwd);
    if (!await v3Enabled(root) || !binding) throw new IRFailure("CHECKS_UNAVAILABLE","v3");
    const input = JSON.parse(await stdin(8192));
    const { inScope } = await import("../optimize/resultRoute.js");
    if (Array.isArray(input?.files)) {
      if (input.files.length > 16) throw new IRFailure("CHECKS_UNAVAILABLE","v3");
      for (const path of input.files) {
        if (typeof path !== "string" || !safeReadPath(path) ||
            !await inScope(root,binding,dirname(join(cwd,path)))) throw new IRFailure("CHECKS_UNAVAILABLE","v3");
      }
    }
    const { runChecks } = await import("../optimize/runChecks.js");
    const result = await runChecks(cwd, input);
    if (!result.ok) process.exitCode = 1;
    return result;
  }
  if (mode === "sync-usage" && !args.length) {
    await syncModel(root, cwd, process.env.CODEX_THREAD_ID);
    return dashboard(root);
  }
  if (mode === "optimize" && args.length === 1 && ["on","off","status"].includes(args[0])) {
    if (args[0] !== "status") await setOptimization(root,args[0] === "on");
    return { optimize: await optimizationEnabled(root) };
  }
  if (mode === "logs" && !args.length && !process.stdin.isTTY) return filterLogs();
  if (mode === "split-usage" && !args.length) return initializeLive(root);
  if (mode === "development312" && !args.length) return recordDevelopment312(root, JSON.parse(await stdin(512)));
  if (mode === "doctor" && !args.length) return doctor(root, cwd, process.env.CODEX_THREAD_ID ?? "");
  if (mode === "dashboard" && (!args.length || args.length === 1 && args[0] === "--projects")) {
    const development312 = await readDevelopment312(root);
    const comparison = await readComparison(root), development = await readDevelopment(root), release = await readRelease(root);
    if (!args.length) return { ...await dashboard(root), comparison, development, development312, release };
    const data = await dashboardDetails(root);
    for (const row of data.rows) {
      const label = await getMenuName(root, row.id).catch(() => undefined);
      if (label) row.label = label;
    }
    return { ...data, comparison, development, development312, release };
  }
  if (mode === "menu-name" && (!args.length || args.length === 2 && args[0] === "set" ||
      args.length === 1 && args[0] === "clear")) {
    const binding = await lookup(root, cwd);
    if (!binding) throw new IRFailure("NO_BINDING", "composer");
    const id = projectId(binding);
    if (args.length) await setMenuName(root, id, args[1]);
    return { id, label: await getMenuName(root, id) ?? null };
  }
  if (["focus","memo","stats","usage"].includes(mode)) {
    const target = mode === "stats" && args.length === 2 && args[0] === "--project" && args[1]
      ? resolve(cwd, args[1]) : undefined;
    const binding = await lookup(root,target ?? cwd);
    if (!binding) throw new IRFailure("NO_BINDING","v2");
    const project = new Project(root,binding);
    if (mode === "stats" && (!args.length || target)) return project.stats();
    if (mode === "usage" && !args.length) return await usage(process.env.CODEX_THREAD_ID ?? "") ?? { available:false };
    if (mode === "focus" && !args.length && !process.stdin.isTTY) {
      return focus(cwd, JSON.parse(await stdin(16384)),binding.directory);
    }
    if (mode === "memo" && !args.length) return project.notes();
    if (mode === "memo" && args.length === 1 && args[0] === "clear") return project.memo({});
    if (mode === "memo" && args.length === 1 && args[0] === "set" && !process.stdin.isTTY) {
      return project.memo(JSON.parse(await stdin(4096)));
    }
    throw new IRFailure("USAGE","v2");
  }
  if (mode === "composer-worker" && !args.length) return serveComposer(root);
  if (mode === "composer" && args.length === 1 && ["on", "off", "status"].includes(args[0])) {
    if (args[0] !== "status") await setComposer(root, args[0] === "on");
    return { composer: await composerEnabled(root) };
  }
  if (mode === "composer" && args[0] === "register" && args.length <= 2) {
    const active = await lookup(root, cwd);
    if (!active) throw new IRFailure("NO_BINDING", "composer");
    await registerLabel(root, active, args[1]);
    return { registered: true };
  }
  if (mode === "inline" && (!args.length || args.length === 1 && args[0] === "--preview") && !process.stdin.isTTY) {
    return inline(root, cwd, await stdin(131072), args[0] === "--preview");
  }
  if (mode === "delegated" && args.length === 3 && ["on", "off", "status"].includes(args[0])) {
    const [action, receiver, source] = args;
    const binding = await active(root, cwd);
    if (!binding || binding.directory !== cwd) throw new IRFailure("NO_BINDING", "auto");
    if (action !== "status") await setDelegation(root, binding, receiver, source, action === "on");
    return { delegated: await delegation(root, receiver) === delegationDigest(binding, receiver, source) };
  }
  if (mode === "enable" && args.length === 1) return { enabled: true, ...await enable(root, cwd, args[0]) };
  if (mode === "all" && args.length === 1 && ["on", "off", "status"].includes(args[0])) {
    if (args[0] !== "status") await setAll(root, args[0] === "on");
    return { all: await allEnabled(root) };
  }
  if (mode === "compression" && args.length === 1 && ["on", "off", "status"].includes(args[0])) {
    if (args[0] !== "status") await setCompression(root, args[0] === "on");
    return { compression: await compressionEnabled(root) };
  }
  if (mode === "learning" && args.length === 1 && ["status", "forget"].includes(args[0])) {
    const binding = await lookup(root, cwd);
    if (!binding) throw new IRFailure("NO_BINDING", "compress");
    const key = memoryKey(binding);
    if (args[0] === "forget") await forget(root, key);
    return learningStats(root, key);
  }
  if (["status", "disable", "reset", "root"].includes(mode) && !args.length) {
    if (mode === "root") await registerRoot(root, cwd);
    const removed = mode === "disable" ? await disable(root, cwd) : mode === "reset" ? await reset(root, cwd) : undefined;
    const active = await lookup(root, cwd);
    const ready = !!active && !!(await createTextStore(root).load(active.project)).state.spec;
    return { all: await allEnabled(root), compression: await compressionEnabled(root), composer: await composerEnabled(root),
      optimize: await optimizationEnabled(root), enabled: !!active, ready, ...active, removed };
  }
  if (["ask", "preview"].includes(mode) && (args.length === 1 || (!args.length && !process.stdin.isTTY))) {
    const text = args[0] ?? await stdin(131072);
    const result = mode === "preview" ? await prepare(root, cwd, text, { preview: true })
      : await runAuto(root, cwd, text.trim()) ?? await runGeneral(root, cwd, text);
    return result ?? { kind: "pass", forwarded: false };
  }
  throw new IRFailure("USAGE: all|compression|composer|optimize|v3 on|off|status | doctor | usage | sync-usage | split-usage | development312 | dashboard [--projects] | menu-name [set <alias>|clear] | stats [--project <path>] | memo [set|clear] | focus | batch | gather | checks | locations | coverage | release-diff [digest] | release-tests | release-plan | handoff | logs | composer register [name] | inline [--preview] | learning status|forget | root | delegated on|off|status <receiver> <sender> | enable <project> | status | disable | reset | ask|preview <text>", "auto");
}

main().then(result => {
  if (result) console.log(JSON.stringify(result));
}).catch(error => {
  if (mode === "session" || mode === "result") return;
  const failure = publicError(error);
  if (mode === "hook") {
    // Never echo a failed edit as context or fall back to another model call.
    console.log(JSON.stringify(block(failure.code + " · 자동 처리 중단. 저장 상태를 확인하세요.")));
  } else {
    console.error(JSON.stringify(failure));
    process.exitCode = 1;
  }
});
