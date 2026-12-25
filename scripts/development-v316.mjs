// Real code and suites from the paired maintenance protocol. The wording here
// is identical for both builds. Two prompts omit the implementation paths.
import assert from "node:assert/strict";
import {lstat, readFile, readdir, realpath} from "node:fs/promises";
import {join} from "node:path";
import {counts, empty, model, plus} from "./check-v314.mjs";
import {tasks} from "./tasks-v314.mjs";

const goals = {
  feature: "src/optimize/project.ts의 evidence()에서 거부된 기록의 사유가 안 보여. 사유가 있을 때만 automaticFolds 다음에 denialReason을 조건부 스프레드로 추가해 줘.",
  bugfix: "Git 밖의 하위 폴더를 다른 프로젝트로 판정하는 오류를 고쳐 줘. src/optimize/hooks.ts의 sameProject()에서 현재 바인딩 디렉터리를 전달하고 src/optimize/project.ts의 active()에서 선택적 readScope 문자열을 lookup에 넘겨 줘.",
  diagnostics: "diff 헤더까지 변경 줄로 세는 버그를 고쳐줘. changes에서 첫 hunk 전의 +/- 줄은 무시하고 hunk 안에서는 추가와 삭제를 다 집계해야 해.",
  release: "배포 검사 로직 오류를 고쳐줘. releasePlan에서 완료 항목 중 하나라도 첫 항목과 tree가 다르면 source_changed를 반환해야 해. 수정 범위는 이 함수로 제한해 줘. 로컬 테스트까지만 진행해 줘.",
};
export const maintenance = tasks.map(t=>({...t, prompt:goals[t.type]+" "+t.command+" 실행 후 결과를 간단히 알려 줘."}));

// The host may copy parent history into child rollouts. Accept only native
// child response units, scoped to this session, root turn and direct child.
// No prompt, path, command, agent ID or transcript enters a published report.
export function childRecords(raw, root, turn, seen) {
  assert.ok(raw.endsWith("\n"));
  const events=raw.trimEnd().split("\n").map(line=>JSON.parse(line));
  const {type,payload:meta}=events[0];
  assert.equal(type,"session_meta");
  assert.ok(meta.id && meta.id!==root && meta.session_id===root && meta.parent_thread_id===root);
  const rows=[];
  let running, sum=empty(), threadSum=empty();
  const normalize=u=>counts(u.input_tokens,u.cached_input_tokens,u.output_tokens,u.total_tokens);
  for (const {type,payload:p} of events) {
    if (type==="event_msg" && p.type==="task_started" && p.turn_id!==turn) {
      assert.ok(!running && p.turn_id && p.root_turn_id===turn);
      running=p.turn_id;
      sum=empty();
    } else if (type==="token_usage_record" && p.thread_id!==root) {
      assert.ok(running && p.thread_id===meta.id && p.session_id===root &&
        p.root_turn_id===turn && p.turn_id===running && p.model===model);
      assert.ok(typeof p.response_id==="string" && p.response_id && !seen.has(p.response_id));
      seen.add(p.response_id);
      const r=normalize(p.usage);
      rows.push(r);
      sum=plus(sum,r);
      threadSum=plus(threadSum,r);
      assert.deepEqual(sum,normalize(p.turn_token_usage));
      assert.deepEqual(threadSum,normalize(p.thread_token_usage));
    } else if (type==="event_msg" && p.type==="task_complete" && p.turn_id!==turn) {
      assert.ok(running && p.turn_id===running && p.root_turn_id===turn && sum.total);
      running=undefined;
    }
  }
  assert.ok(!running && rows.length);
  return {id:meta.id,rows};
}

export async function descendants(home,root,turn,spawned) {
  const dir=join(home,"sessions");
  const files=(await readdir(dir,{recursive:true})).filter(f=>f.endsWith(".jsonl")).sort();
  const seen=new Set(), children=new Map();
  let parent;
  const read=async f=>{
    const path=join(dir,f), info=await lstat(path);
    assert.ok(info.isFile() && info.nlink===1 && info.size<32*1024*1024 && await realpath(path)===path);
    return readFile(path,"utf8");
  };
  for (const f of files.filter(f=>f.endsWith("-"+root+".jsonl"))) {
    assert.ok(!parent);
    parent=await read(f);
    for(const line of parent.trimEnd().split("\n")) {
      const e=JSON.parse(line);
      if(e.type==="token_usage_record") seen.add(e.payload.response_id);
    }
  }
  assert.ok(parent && seen.size);
  for (const f of files.filter(f=>!f.endsWith("-"+root+".jsonl"))) {
    const {id,rows}=childRecords(await read(f),root,turn,seen);
    assert.ok(!children.has(id) && f.endsWith("-"+id+".jsonl"));
    children.set(id,rows);
  }
  for(const id of spawned) assert.ok(children.has(id));
  return [...children.values()];
}
