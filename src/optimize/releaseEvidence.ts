import { createHash } from "node:crypto";
import { IRFailure } from "../schema/safety.js";
import { safeReadOperand } from "./focus.js";

// Explicit stdin-only release reports, not a replacement for reviewing a
// patch. The host keeps the original and must check the producer exit code.
function stop(): never { throw new IRFailure("RELEASE_EVIDENCE_UNAVAILABLE","v3"); }
function fingerprint(text: string) {
  if (!text || Buffer.byteLength(text)>2*1024*1024 || !text.endsWith("\n") ||
      /[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(text)) stop();
  return createHash("sha256").update(text).digest("hex");
}

export function releaseDiff(text: string, expected?: string) {
  const digest=fingerprint(text);
  if (expected!==undefined && digest!==expected) stop();
  const rows=text.slice(0,-1).split("\n");
  const files: [string,number,number][]=[];
  const seen=new Set<string>();
  let added=0,removed=0,i=0;
  while (i<rows.length) {
    const header=/^diff --git a\/(.{1,240}) b\/\1$/u.exec(rows[i++]);
    if (!header || !safeReadOperand(header[1]) || seen.has(header[1]) || files.length>=128) stop();
    const name=header[1];
    seen.add(name);
    const mode=/^(new file|deleted file) mode 100(?:644|755)$/u.exec(rows[i]);
    if (mode) i++;
    const index=/^index ([a-f0-9]{40}|[a-f0-9]{64})\.\.([a-f0-9]{40}|[a-f0-9]{64})(?: (100(?:644|755)))?$/u.exec(rows[i++]);
    if (!index || index[1].length!==index[2].length || !!index[3]===!!mode || index[1]===index[2]) stop();
    const create=mode?.[1]==="new file",deleted=mode?.[1]==="deleted file";
    if (/^0+$/u.test(index[1])!==create || /^0+$/u.test(index[2])!==deleted) stop();
    if (rows[i++]!=="--- "+(create?"/dev/null":"a/"+name) ||
        rows[i++]!=="+++ "+(deleted?"/dev/null":"b/"+name)) stop();
    let plus=0,minus=0,previousOld=0,previousNew=0;
    while (i<rows.length && !rows[i].startsWith("diff --git ")) {
      const h=/^@@ -(\d{1,8})(?:,(\d{1,8}))? \+(\d{1,8})(?:,(\d{1,8}))? @@(?: .*)?$/u.exec(rows[i++]);
      if (!h) stop();
      let old=Number(h[2]??1),current=Number(h[4]??1);
      const a=Number(h[1])-(old?1:0),b=Number(h[3])-(current?1:0);
      if (a<previousOld || b<previousNew || a-previousOld!==b-previousNew ||
          (create && old) || (deleted && current) || !(old+current)) stop();
      previousOld=a+old;
      previousNew=b+current;
      while (old || current) {
        const prefix=rows[i++]?.[0];
        if (prefix==="+") { plus++;current--; }
        else if (prefix==="-") { minus++;old--; }
        else if (prefix===" ") { current--;old--; }
        else stop();
        if (current<0 || old<0) stop();
        if (rows[i]==="\\ No newline at end of file") i++;
      }
    }
    if (!plus && !minus) stop();
    added+=plus;
    removed+=minus;
    files.push([name,plus,minus]);
  }
  const stat={digest,count:files.length,added,removed};
  if (expected) return {...stat,unchanged:true};
  return {...stat,reviewRequired:true,files};
}

// Accept only complete green Vitest summaries. No heuristic removal of
// warnings, skipped tests, partial suites or unfamiliar stderr.
export function releaseTests(text:string) {
  const digest=fingerprint(text);
  const rows=text.split("\n").filter(row=>row.length);
  if (!/^ RUN  v[\d.]+ .+$/u.test(rows.shift()??"")) stop();
  const suites=new Set<string>();
  let tests=0,slow=0,i=0;
  for (;i<rows.length;i++) {
    const row=rows[i];
    const m=/^ ✓ ([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?) \(([1-9]\d{0,5}) tests?\) \d+ms$/u.exec(row);
    if (m) {
      if (!safeReadOperand(m[1]) || suites.has(m[1])) stop();
      suites.add(m[1]); tests+=Number(m[2]);
    } else if (suites.size && /^   ✓ .+  \d+ms$/u.test(row)) slow++;
    else break;
  }
  if (!tests || slow>tests || rows[i++]!==" Test Files  "+suites.size+" passed ("+suites.size+")" ||
      rows[i++]!=="      Tests  "+tests+" passed ("+tests+")") stop();
  if (/^   Start at  \d\d:\d\d:\d\d$/u.test(rows[i])) i++;
  if (!/^   Duration  [\d.]+s \(transform [\d.]+m?s, setup [\d.]+m?s, collect [\d.]+m?s, tests [\d.]+m?s, environment [\d.]+m?s, prepare [\d.]+m?s\)$/u.test(rows[i++]) ||
      i!==rows.length) stop();
  return {digest,files:suites.size,passed:tests,slow};
}
