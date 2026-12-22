import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// One persistent parent per arm. Count every response exactly once. Review
// uses a second ephemeral read-only thread with the same model and effort.
export async function dialogue({desktopCLI,version,cwd,env,model},prompt,step) {
  const child=spawn(desktopCLI,["app-server","--disable","apps","--disable","multi_agent","--disable","multi_agent_v2",
    "--disable","memories","--disable","hooks","--disable","shell_tool",
    "-c",'web_search="disabled"',"-c",'model_reasoning_effort="medium"'],
    {cwd,env:{...env,NIX_IR_CHILD:"1"},stdio:["pipe","pipe","ignore"]});
  const timer=setTimeout(()=>child.kill("SIGKILL"),300000);
  const send=(method,params,id)=>child.stdin.write(JSON.stringify({method,params,id})+"\n");
  let threadId,turnId,answer="",request=2;
  const snapshots=[];
  const start=text=>{
    answer="";
    send("turn/start",{threadId,input:[{type:"text",text,text_elements:[]}]},++request);
  };
  try {
    send("initialize",{clientInfo:{name:"nix_release",version},capabilities:{experimentalApi:true}},1);
    for await(const line of createInterface({input:child.stdout})) {
      const {id,method,params,error,result}=JSON.parse(line);
      if(error) throw Error("RPC error "+error.code);
      if(method==="error"&&!params.willRetry)throw Error("Provider failure "+(params.error?.codexErrorInfo?.type??""));
      assert.ok(!method||id==null,"External approval request");
      if(id===1){
        send("initialized",{});
        send("thread/start",{cwd,model,ephemeral:true,sandbox:"read-only",approvalPolicy:"never"},2);
      } else if(id===2){
        assert.ok(result.model===model&&result.cwd===cwd&&result.thread.ephemeral);
        assert.ok(result.sandbox.type==="readOnly"&&!result.sandbox.networkAccess);
        threadId=result.thread.id;
        start(prompt);
      } else if(id===request)turnId=result.turn.id;
      else if(!threadId||params?.threadId!==threadId)continue;
      else if(method==="thread/tokenUsage/updated"&&params.turnId===turnId){
        const {inputTokens:input,cachedInputTokens:cached,outputTokens:output,totalTokens:total}=params.tokenUsage.total;
        if(total===snapshots.at(-1)?.total)continue;
        const prev=snapshots.at(-1);
        assert.ok(input+output===total && cached<=input && output>(prev?.output??0) && input>(prev?.input??0));
        snapshots.push({input,cached,uncached:input-cached,output,total});
      } else if(method==="item/completed"){
        const item=params.item;
        if(item.type==="agentMessage")answer=item.text.trim();
        assert.ok(!["commandExecution","mcpToolCall","fileChange","webSearch","dynamicToolCall"].includes(item.type));
      } else if(method==="turn/completed"){
        assert.ok(params.turn.id===turnId&&params.turn.status==="completed"&&answer);
        assert.equal(snapshots.length,request-2,"Missing or extra model response");
        const next=await step(answer);
        if(next===undefined)return {answer,snapshots,counters:snapshots.at(-1)};
        start(next);
      }
    }
    throw Error("Host closed before reporting usage");
  } finally {clearTimeout(timer);child.kill();}
}
