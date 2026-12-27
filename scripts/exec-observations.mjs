// Diagnostic counters only, never approval or evidence that a command ran.
// Read the in-memory isolated turn used by the meter. No strings leave it.
export function execObservations(events) {
  const counts = {exec:0,patch:0,combined:0,patchOnly:0,polls:0,empty:0,pending:0};
  const calls = new Set();
  for (const {type,payload:p} of events) {
    if (type!=="response_item" || typeof p?.call_id!=="string") continue;
    if (p.type==="custom_tool_call" && p.name==="exec") {
      if (calls.has(p.call_id)) continue;
      calls.add(p.call_id);
      counts.exec++;
      if (typeof p.input!=="string" || p.input.length>32768) continue;
      // Lexical signals only. Never evaluate JS or commands from a rollout.
      const patch=/\btools\.apply_patch\s*\(/u.exec(p.input);
      if (patch) {
        counts.patch++;
        if (/\btools\.exec_command\s*\(/u.test(p.input.slice(patch.index+patch[0].length))) counts.combined++;
        else counts.patchOnly++;
      }
      if (/\btools\.write_stdin\s*\(/u.test(p.input)) counts.polls++;
    } else if (p.type==="custom_tool_call_output" && calls.delete(p.call_id)) {
      const text=typeof p.output==="string" ? p.output :
        Array.isArray(p.output) && p.output.length===1 ? p.output[0]?.text : undefined;
      if (typeof text!=="string" || text.length>512) continue;
      if (/^Script completed\r?\nWall time: [\d.]+ seconds\r?\nOutput:\s*$/u.test(text)) counts.empty++;
      if (/^Script running with cell ID /u.test(text)) counts.pending++;
    }
  }
  return counts;
}
