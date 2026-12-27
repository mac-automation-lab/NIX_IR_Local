import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { v3Enabled } from "../auto/bindings.js";
import { active, Project, turnKey } from "./project.js";
import { Reader, scan, tailLimit, withSessionFile } from "./usage.js";
import type { RequestTrace } from "./requestTrace.js";

// Read on demand from the host's existing transcript. No transcript copy,
// path argument, additional hook, or model invocation. Verify the current
// project and its matching, unexpired, allowed receipt before tokenizing.
export async function lastRequests(root: string, cwd: string, session: unknown) {
  if (typeof session !== "string" || !await v3Enabled(root)) return;
  const thread = session.toLowerCase(), binding = await active(root, cwd);
  if (!binding) return;
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const project = new Project(root, binding);
  return withSessionFile(thread, home, async (file, size, deadline) => {
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    const first = (await file.read(head, 0, head.length, 0)).bytesRead;
    const eol = head.subarray(0,first).indexOf(10);
    if (eol < 0) return;
    const {type, payload:meta} = JSON.parse(head.subarray(0,eol).toString("utf8"));
    if (type !== "session_meta" || meta?.id !== thread || meta.session_id !== thread ||
        meta.agent_id || meta.parent_thread_id || meta.source?.subagent || meta.thread_source === "subagent") return;
    const snapshot = await scan(file, size, deadline, new Reader(thread));
    const turn = snapshot?.completed, expected = snapshot?.usage?.lastCompleted;
    if (!turn?.responses || !expected || snapshot?.usage?.source !== "thread_token_usage") return;
    const key = turnKey({session_id:thread,turn_id:turn.id});
    if (!key) return;
    const allowed = async () => {
      const receipt = await project.evidence(key);
      return receipt.state === "observed" && receipt.eligible && receipt.submittedAt !== undefined &&
        receipt.submittedAt <= turn.at && !receipt.delegatedAt && (receipt.firstBashAt ?? 0) <= turn.at;
    };
    if (!await allowed()) return;

    // Only collect rows in the matching completed turn. Ignore incomplete
    // last writes, never return a partial turn as a complete one.
    const bytes = Buffer.alloc(Math.min(size,tailLimit));
    if ((await file.read(bytes,0,bytes.length,size-bytes.length)).bytesRead !== bytes.length) return;
    let start = size === bytes.length ? 0 : bytes.indexOf(10)+1;
    if (!start && size > bytes.length) return;
    let open = false, complete = false, scoped = false;
    const rows: unknown[] = [];
    while (start < bytes.length) {
      const end = bytes.indexOf(10,start);
      if (end < 0) break;
      const line = bytes.subarray(start,end);
      start = end+1;
      if (!line.length || (!open && !line.subarray(0,512).includes("task_started"))) continue;
      const row = JSON.parse(line.toString("utf8"));
      const p = row.payload;
      if (row.type === "event_msg" && p?.type === "task_started") {
        if (open || (p.turn_id === turn.id && complete)) return;
        open = p.turn_id === turn.id;
      }
      if (!open) continue;
      if (rows.length >= 25000) return;
      if (row.type === "turn_context") {
        if (p.turn_id !== turn.id || p.cwd !== cwd || p.disabled_plugin_ids?.includes("nix-ir-local@personal")) return;
        scoped = true;
      }
      rows.push(row);
      if (row.type === "event_msg" && p?.type === "task_complete") {
        if (p.turn_id !== turn.id) return;
        open = false;
        complete = true;
      }
    }
    if (!scoped || !complete || (await file.stat()).size !== size) return;
    const { traceRequests } = await import("./requestTrace.js");
    const report = traceRequests(rows,thread,turn.id);
    if (!report || report.requests.length !== turn.responses ||
        report.requests.reduce((sum,r)=>sum+r.usage.total,0) !== expected.total ||
        !await v3Enabled(root) || !isDeepStrictEqual(binding,await active(root,cwd)) || !await allowed()) return;
    return report;
  });
}

// One stage is one completed main turn. Only follow-ups have a within-turn
// baseline. A cached-input drop is an observation, not proof of eviction.
// Rank by native counters across the full validated trace, never by estimates.
const uncachedThreshold = 2048;
function stageSummary({ requests: rows, unmatchedCalls }: RequestTrace) {
  const first = rows[0].usage.uncached;
  if (rows.length === 1) return [`비캐시 입력 · 첫 요청 ${first}토큰 · 후속 요청 없음`];
  const spikes: number[] = [];
  let followUp = 0, cacheDrops = 0;
  let peak = rows[1];
  for (let i = 1; i < rows.length; i++) {
    const { uncached, cached } = rows[i].usage;
    followUp += uncached;
    if (uncached > peak.usage.uncached) peak = rows[i];
    if (uncached > uncachedThreshold) {
      spikes.push(i);
      if (cached < rows[i - 1].usage.cached) cacheDrops++;
    }
  }
  const summary = [
    `비캐시 입력 · 첫 요청 ${first}토큰 · 후속 합계 ${followUp}토큰 · 후속 최대 #${peak.index} ${peak.usage.uncached}토큰`,
    `후속 비캐시 입력 ${uncachedThreshold.toLocaleString("en-US")}토큰 초과 ${spikes.length}회 · 이 중 직전 요청보다 캐시 입력 감소 ${cacheDrops}회`,
  ];
  if (!spikes.length) return summary;
  const top = spikes.sort((a, b) => rows[b].usage.uncached - rows[a].usage.uncached).slice(0, 3);
  summary.push(`초과 요청 상위 ${top.length}회 참고값(토큰) · 원인 미확정` +
    (unmatchedCalls ? ` · 턴 내 결과 미연결 호출 ${unmatchedCalls}건` : ""));
  for (const i of top) {
    const { index, usage, outputs } = rows[i], previous = rows[i - 1].usage;
    const issues = [];
    if (outputs.some(o => !o.matched)) issues.push("호출 미연결");
    if (outputs.some(o => o.tokens === null)) issues.push("계측 불완전");
    const estimate = issues.length ? `?(${issues.join(", ")})` :
      outputs.length ? outputs.reduce((sum, o) => sum + o.tokens!, 0) : "기록 없음";
    summary.push(`  #${index} 비캐시 ${usage.uncached} · 직전 모델 출력 ${previous.output} · 이번 도구 출력 추정 ${estimate}` +
      (usage.cached < previous.cached ? " · 캐시 입력 감소" : ""));
  }
  return summary;
}

export function requestSummary(report?: RequestTrace) {
  if (!report?.requests.length) return "이 프로젝트의 직전 완료 턴에 연결할 도구 계측이 없습니다. 접수 기록과 대화 범위를 확인하세요.";
  const rows = report.requests;
  const titles = ["직전 완료 턴 · 메인 모델 요청 " + rows.length + "회 · 도구 출력은 o200k_base 추정",
    ...stageSummary(report),
    "순번 / 비캐시 입력 / 도구 종류와 출력 토큰" + (report.partial ? " · 일부 계측 불가" : "")];
  if (rows.length > 24) titles.push("최근 24회 표시 · 전체는 로컬 CLI requests로 확인");
  return [...titles,...rows.slice(-24).map(r => {
    const output = r.outputs.slice(0,8).map(o=>o.tool+" "+(o.tokens ?? "?")+
      (o.oversized ? "↑" : "")+(o.duplicate ? " 반복" : "")+(o.failed ? " 실패" : "")).join(", ");
    return "#"+r.index+" / "+r.usage.uncached+" / "+(output || "—")+
      (r.outputs.length>8 ? " 외 "+(r.outputs.length-8)+"개" : "");
  }),"↑ 2,048토큰 초과 · 도구 출력은 모델 입력에 더하지 않음 · 조회 모델 호출 0회"].join("\n");
}
