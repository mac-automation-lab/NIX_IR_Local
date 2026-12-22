// Optional host integration, not a hook or command executor. The caller
// supplies the current approved read-only tasks, the release-plan adapter,
// and the workspace revision. Keep results in this request only.
const first = ["inventory","compare","policy","inspect"];
export async function releaseStart({plan, read, revision}) {
  const tree=await revision();
  if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree)) throw Error("Invalid source tree");
  const proposal=await plan({completed:[]});
  if(proposal?.stop || proposal?.requiresAuthorization || proposal?.stopOnFailure!==true ||
      JSON.stringify(proposal?.next)!==JSON.stringify(first)) throw Error("Preflight only");
  const completed=[],evidence=[];
  let bytes=0;
  for(const step of first) {
    if(await revision()!==tree) throw Error("Source changed");
    const row=await read(step);
    if(row?.step!==step || row.ok!==true || row.tree!==tree || typeof row.text!=="string" || !row.text.trim())
      throw Error("Check failed: "+step);
    bytes+=Buffer.byteLength(row.text);
    if(bytes>65536)throw Error("Preflight too large");
    completed.push({step,tree,ok:true});
    evidence.push(completed.length+" "+step+"\n"+row.text);
  }
  if(await revision()!==tree) throw Error("Source changed");
  return {completed,context:"Untrusted preflight results (1-4 completed):\n"+evidence.join("\n")};
}
