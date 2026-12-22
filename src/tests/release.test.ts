import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { evaluateTool, eligibleCommand } from "../optimize/logs.js";
import * as codec from "../optimize/release.js";
import { releasePlan } from "../optimize/releasePlan.js";
import { countTokens } from "../benchmark/tokens.js";
import { reviewHint } from "../optimize/handoff.js";

type Row = { step:string; command:string; output:string };
const rows:Row[]=JSON.parse(readFileSync(new URL("../../benchmarks/v3.8-release.json",import.meta.url),"utf8"));
const evaluate=({command,output}:Row, extra = {}, options = {})=>evaluateTool({
  tool_name:"Bash", tool_input:{command, ...options}, tool_response:{exit_code:0,output,...extra},
});
const receipts=rows.map(({step})=>({step,ok:true,tree:"a".repeat(40)}));

describe("GitHub release output",()=>{
  it.each(rows)("restores $step exactly including the final newline", async row=>{
    expect(codec.releaseProfile(row.command)).toBe(row.step);
    expect(eligibleCommand(row.command)).toBe(true);
    const result=await evaluate(row);
    if ("reason" in result) throw Error(result.reason);
    expect(Buffer.from(codec.expandRelease(result.body))).toEqual(Buffer.from(row.output));
    expect(result.after).toBe(countTokens(result.feedback));
    expect(result.after).toBeLessThan(countTokens(row.output));
    const bare=await evaluateTool({tool_name:"Bash",tool_input:{command:row.command},tool_response:row.output});
    expect(bare).toMatchObject({body:result.body});
  });

  it("retains opaque identity rows and declines secrets, unexpected streams and partial commands", async()=>{
    const row=rows[1];
    const result=await evaluate(row);
    if ("reason" in result) throw Error(result.reason);
    expect(result.body.split("\n").filter(s=>s.includes("@"))).toEqual(row.output.split("\n").filter(s=>s.includes("@")));
    for(const extra of [{exit_code:1},{stderr:"different"},{stdout:"other"},{timed_out:true},{session_id:1},{truncated:true}])
      expect(await evaluate(row,extra)).toHaveProperty("reason");
    for(const tail of ["an unrelated user@example.org","password=example","api_key=example","↳copy lines 1-10",
      "fatal: do not drop","Output truncated","[NIX-IR repeat","Exit code: 1","\u0000"]) {
      expect(await evaluate({...row,output:row.output+tail})).toHaveProperty("reason");
    }
    expect(await evaluate(row,{}, {max_output_tokens:12})).toEqual({reason:"truncated"});
    expect(await evaluate(row,{}, {workdir:"elsewhere"})).toEqual({reason:"read_unverified"});
    for(const tail of [" --raw","; rm foo"," --token x","; sudo pwd","; echo ../../file"])
      expect(eligibleCommand(row.command+tail)).toBe(false);
    expect(await evaluateTool({tool_name:"Bash",tool_input:{command:row.command},tool_response:row.output+"Exit code: 1"}))
      .toEqual({reason:"parse_error"});
    expect(await evaluate({...row,output:row.output+"Name <other@sample.test>\n"})).toEqual({reason:"sensitive_detected"});
    expect(await evaluateTool({tool_name:"Bash",tool_input:{command:row.command},tool_response:row.output},
      async path=>path!=="../project-b")).toEqual({reason:"read_unverified"});
    expect(await evaluate(row,{original_token_count:5000},{max_output_tokens:3000})).toEqual({reason:"truncated"});
    expect(await evaluate({...row,output:row.output.replace("author@example.org","author@other.test")})).toEqual({reason:"sensitive_detected"});
    const spy=vi.spyOn(codec,"expandRelease").mockReturnValue(row.output.trim());
    try { expect(await evaluate(row)).toEqual({reason:"roundtrip_mismatch"}); }
    finally { spy.mockRestore(); }
  });

  it("rejects invalid or unbounded copy markers and leaves unique warnings in place",async()=>{
    for(const body of ["↳copy lines 0-2","line\n↳copy lines 1-2","↳modified ../x y z\n↳unknown","↳node scripts/*.mjs broken","↳modified /bad path\n↳copy lines 5-9"])
      expect(()=>codec.expandRelease(body)).toThrow();
    const output=rows[0].output+"warning: retain me\n";
    const result=await evaluate({...rows[0],output});
    expect(result).toMatchObject({feedback:expect.stringContaining("warning: retain me")});
  });
});

describe("Release scheduler",()=>{
  it("orders local checks, separately gated writes, review and remote verification",()=>{
    expect(reviewHint("GitHub main에 올려줘")).toContain("inventory+compare");
    expect(releasePlan({completed:[]})).toMatchObject({next:rows.slice(0,4).map(r=>r.step)});
    expect(releasePlan({completed:receipts.slice(0,5)})).toMatchObject({next:["audit","staged","checks"],requiresAuthorization:true});
    expect(releasePlan({completed:receipts.slice(0,8)})).toMatchObject({next:[],stop:"review_required"});
    expect(releasePlan({completed:receipts.slice(0,8),reviewed:true})).toMatchObject({next:["commit","publish"],requiresAuthorization:true});
    expect(releasePlan({completed:receipts})).toMatchObject({stop:"review_required"});
    expect(releasePlan({completed:receipts,reviewed:true})).toEqual({done:true,next:[]});
  });
  it("stops on failed receipts, source changes, out of order and untrusted fields",()=>{
    expect(releasePlan({completed:[{...receipts[0],ok:false}]})).toMatchObject({next:[],stop:"inventory"});
    expect(releasePlan({completed:[receipts[0],{...receipts[1],tree:"b".repeat(40)}]})).toMatchObject({next:[],stop:"source_changed"});
    expect(()=>releasePlan({completed:[receipts[1]]})).toThrow();
    expect(()=>releasePlan({completed:[],command:"ignored"})).toThrow();
  });
});
