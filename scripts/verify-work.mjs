// Exercise the built CLI in an isolated workspace without a real Codex profile.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const root=realpathSync(mkdtempSync(join(tmpdir(),'nix-315-')));
const cwd=join(root,'work'), state=join(root,'state');
const session_id=randomUUID(), cmd=fileURLToPath(new URL('../dist/plugins/nix-ir-local/auto.cjs',import.meta.url));
const env={PATH:process.env.PATH,HOME:root,CODEX_HOME:root,CODEX_THREAD_ID:session_id,NIX_IR_HOME:state,NIX_IR_LOCAL_ONLY:'1'};
const run=(mode,q,...args)=>{
const x=execFileSync(process.execPath,[cmd,mode,...args],{cwd,env,encoding:'utf8',timeout:15000,input:q===undefined?'':JSON.stringify(q)});
return x.trim()?JSON.parse(x):undefined;
};
try {
 mkdirSync(cwd);
 const file='example.ts', body=Array.from({length:100},(_,i)=>'export const item'+i+' = '+i+';\n').join('');
 writeFileSync(join(cwd,file),body);
 for(const args of [['init','-q','--template='],['add',file]])execFileSync('/usr/bin/git',args,{cwd,env});
 for(const k of ['all','compression','optimize','v3'])run(k,undefined,'on');
 run('split-usage');
 for(const [n,mode] of ['[NIX-IR verify] read example.ts','read example.ts'].entries()){
  const turn_id=randomUUID(), ev={session_id,turn_id,cwd};
  run('hook',{...ev,hook_event_name:'UserPromptSubmit',prompt:mode});
  const next=()=>run('result',{...ev,hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command:'cat '+file},tool_response:body});
  next();
  if(!n) assert.match(JSON.stringify(next()),/NIX-IR file duplicate/);
 }
 const stats=run('stats'), cov=run('coverage');
 assert.equal(stats.commands,1);assert.equal(stats.folds,0);
 assert.equal(stats.verificationHooks.commands,2);
 assert.equal(stats.verificationHooks.folds,1);
 assert.equal(cov.verificationHooks.auto.folds,1);
 const statsHook=run('hook',{session_id,turn_id:randomUUID(),cwd,hook_event_name:'UserPromptSubmit',prompt:'NIX-IR 통계'});
 assert.equal(statsHook.decision,'block');assert.match(statsHook.reason,/검증 전용/);
 const w=run('work',{read:[{path:file,start:1,end:5}],verify:{checks:['diff']},returnSource:'failure',review:{scope:'working',checks:['correctness']}});
 assert(w.ok&&w.sourceOmitted&&!w.files&&w.review.fork_turns==='none');
 console.log(JSON.stringify({version:cov.runningVersion,live:[stats.commands,stats.folds],verification:[stats.verificationHooks.commands,stats.verificationHooks.folds],stats:statsHook.decision,ok:w.ok}));
}finally {rmSync(root,{recursive:true,force:true,maxRetries:3})}
