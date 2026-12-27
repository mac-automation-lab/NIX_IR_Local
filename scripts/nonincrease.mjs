// Supplemental cost check for a verified live ledger. Quality, build binding,
// traces and the 50% deployment criteria stay with the versioned verifier.
import assert from "node:assert/strict";
import {aggregate,metadata,types} from "./check-v314.mjs";

const weights=metadata.weightsPerMillion;

function compare(pairs,summary) {
  function totals(key) {
    const {total,uncached,cached,output,responses}=summary[key];
    const creditMicros=uncached*weights.uncached+cached*weights.cached+output*weights.output;
    assert.ok(Number.isSafeInteger(creditMicros));
    const firstUncached=pairs.reduce((sum,p)=>sum+p[key].records[0].uncached,0);
    return {total,uncached,creditMicros,responses,firstUncached};
  }
  const base=totals("base"),candidate=totals("candidate");
  const metrics=Object.keys(base);
  // Compare integer counts, including a possible zero uncached baseline.
  const blockedBy=metrics.filter(k=>candidate[k]>base[k]);
  const reductionPct=Object.fromEntries(metrics.map(k=>
    [k,base[k] ? 100*(base[k]-candidate[k])/base[k] : null]));
  return {pairs:pairs.length,base,candidate,reductionPct,blockedBy,passed:!blockedBy.length};
}

export function assessNonIncrease(data) {
  assert.equal(data.versions.base,"3.19.0");
  assert.equal(data.mode,"live");
  assert.equal(data.bothOn,true);
  assert.equal(data.source,metadata.source);
  assert.deepEqual(data.weightsPerMillion,weights);
  assert.equal(data.plannedPairs,metadata.plannedPairs);
  const {pairs}=data;
  assert.equal(pairs.length,data.plannedPairs);
  for (const pair of pairs) for (const arm of [pair.base,pair.candidate])
    assert.ok(["complete","quality"].includes(arm.stage) && arm.records.length,"Missing native measurement");

  // Recompute from all scheduled arms, including failed attempts and direct
  // children. aggregate validates the schedule and each usage/record sum.
  const {allAttempts,byType}=aggregate(pairs,true);
  const overall=compare(pairs,allAttempts);
  const tasks=Object.fromEntries(types.map(type=>
    [type,compare(pairs.filter(p=>p.type===type),byType[type])]));
  const blockedBy=Object.entries({overall,...tasks}).flatMap(([name,group])=>
    group.blockedBy.map(metric=>name+"."+metric));
  return {passed:!blockedBy.length,blockedBy,overall,tasks};
}
