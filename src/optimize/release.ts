import { isSensitive } from "../compress/rules.js";

// This classifier describes the SHAPE of a completed result, not a shell
// parser or an authorization to run/read anything. It never resolves even a
// single operand. In particular sibling repos and here-docs remain opaque.
const profiles = {
  inventory: [/^pwd[;\n]/u, /git status --short/u, /git remote -v/u, /git diff --stat/u],
  compare: [/^set -e[;\n]/u, /fetch --no-tags/u, /rev-list --left-right --count/u, /git diff --check/u],
  policy: [/^rg /u, /public-audit\.mjs/u, /git check-ignore/u, /git log/u],
  inspect: [/^sed -n /u, /git status/u, /git diff --check/u, /git ls-files/u],
  stage: [/^set -e[;\n]/u, /git add -- /u, /diff --cached --check/u, /apply --check --index/u, /git write-tree/u],
  audit: [/^python3 - <<'PY'\n/u, /subprocess\.run/u, /public-audit\.mjs/u, /--history/u],
  staged: [/^date[;\n]/u, /status --porcelain/u, /config --get-regexp/u, /log -1 --format/u],
  checks: [/^set -e[;\n]/u, /for \w+ in [^;\n]*typecheck [^;\n]*test/u, /pnpm -s /u, /tail -/u],
  commit: [/^set -e[;\n]/u, /GIT_AUTHOR_NAME=/u, /write-tree/u, /commit -m/u, /diff --check/u],
  publish: [/^set -e[;\n]/u, /remote get-url --push/u, /push origin refs\/heads\//u, /ls-remote --exit-code/u],
};
export type Release = keyof typeof profiles;
const signatures: Record<Release,RegExp> = {
  inventory: /^## \S+\.\.\.\S+/mu, compare: /^diff --git /mu, policy: /"node scripts\//u,
  inspect: /^ M [\w./-]+$/mu, stage: /^[a-f0-9]{40,64}\n \d+ files changed,/mu,
  audit: /^(\w+) True \{'indexFiles':/mu, staged: /^M  [\w./-]+$/mu,
  checks: /^typecheck passed\n[\s\S]*Tests +\d+ passed/mu, commit: /^\[[\w./-]+ [a-f0-9]+\] /mu,
  publish: /^To \S+\n +[a-f0-9]+\.\.[a-f0-9]+ +\S+ -> \S+$/mu,
};

// Only complete stages with a recognizable tail qualify. None of these
// strings is passed to the OS, interpreted as shell syntax or expanded.
const endings: Record<Release,RegExp> = {
  inventory: /(?:command -v pnpm|done|git diff --stat)$/u,
  compare: /(?:^|[;\n]) *git diff --(?:check| [\w./ -]+)$/u,
  policy: /(?:git (?:-C [\w./-]+ )?log -1|cut -c1-\d+)$/u,
  inspect: /(?:git ls-files \| wc -l|rev-parse --show-toplevel)$/u,
  stage: /diff --cached --shortstat$/u,
  audit: /\nPY$/u,
  staged: /(?:done|head -\d+ [\w./-]+)$/u,
  checks: /(?:^|[;\n]) *done$/u,
  commit: /(?:\nPY|diff --check HEAD\^ HEAD)$/u,
  publish: /(?:done|ls-remote --exit-code origin refs\/heads\/main)$/u,
};

export function releaseDirectories(command: string) {
  const result = new Set(["."]);
  // Only literal sibling checkout names or literal relative git roots.
  // Never expand a wildcard used by an inventory command.
  for (const m of command.matchAll(/(?:^|[\s"'=,])(\.\.\/[\w-][\w.-]*)(?=[/\s"';,)]|$)|\bgit -C ["']?([\w.-]+(?:\/[\w.-]+)*)["']?(?=\s)/gu))
    result.add(m[1]??m[2]);
  return result;
}

export function releaseProfile(command: unknown): Release | undefined {
  if (typeof command !== "string" || command.length > 8192 || /[\x00-\x09\x0b-\x1f`]|\.\.\/\.\.\/|--(?:raw|exec|eval|no-compress(?:ion)?|password|token|secret|api-key)\b|(?:^|[;\s|])(?:eval|curl|wget|sudo|rm|ssh|exec)\s|\$\((?!(?:git|cat|date)\s)|(?:^|[\s=])(?:-C +)?["\x27]?\/(?:[\w.-]+\/)+[\w.-]+/iu.test(command)) return;
  const text = command.trim();
  const shape = (Object.keys(profiles) as Release[]).find(k=>profiles[k].every(r=>r.test(text)));
  if (!shape || !endings[shape].test(text) || releaseDirectories(text).size>4) return;
  if (shape==="audit" || shape==="commit" && text.endsWith("\nPY")) {
    const script = text.split("python3 - <<'PY'\n");
    if (script.length!==2 || !script[1].includes("public-audit.mjs") ||
        !script[1].includes("subprocess.run") || /\b(?:eval|exec|os\.system|__import__)\s*\(/u.test(script[1])) return;
  }
  // SSH's fixed GitHub transport username and an anonymous example address
  // are not credentials. Do not allow arbitrary author values here.
  const screened = text.replaceAll("git@github.com:", "github.com:")
    .replace(/(GIT_(?:AUTHOR|COMMITTER)_EMAIL=)(?:contributors|author)@example\.org(?=[;\s]|$)/gu,"$1example");
  if (!isSensitive(screened)) return shape;
}

// Never transform identity or policy rows. The narrow exceptions are confined
// to a known shape; sensitive material elsewhere still vetoes the whole result.
export function protectedRelease(text: string, shape: Release, command: string) {
  if (!isSensitive(text)) return true;
  const lines = text.split("\n");
  const safe = [...lines];
  const paired = shape==="compare" && command.includes("var GIT_AUTHOR_IDENT | sed -E") &&
    command.includes("%an <%ae>") && command.includes("for d in ");
  const identities = paired ? lines.filter((_,i)=>/^[a-f0-9]{7,40} [a-f0-9]{40,64} .+ <[\w.+-]+@example\.org>$/u.test(lines[i-1]??"")) : [];
  for (const [i, line] of lines.entries()) {
    if (!isSensitive(line)) continue;
    const remote = shape === "inventory" && !isSensitive(line.replace("git@github.com:","github.com:")) && /^[\w.-]+[\t ]git@github\.com:[\w.-]+\/[\w.-]+ \((?:fetch|push)\)$/u.test(line);
    // Freeze only an anonymous author or the second, unchanged Git identity
    // printed directly after the commit/tree identity in a paired comparison.
    const gitPair = identities.length===2 && identities.every(row=>row===line) && /^[a-f0-9]{7,40} [a-f0-9]{40,64} .+ <[\w.+-]+@example\.org>$/u.test(lines[i-1]??"");
    const identity = (gitPair || ((shape === "compare" || shape === "policy") && /@example\.org> ?$/u.test(line))) &&
      !isSensitive(line.replace("@", " at ")) &&
      /^(?:[a-f0-9]{7,40} [a-f0-9]{40,64} )?[\p{L}\p{M} ._-]{1,96} <[\w.+-]{1,64}@[\w.-]{1,128}> ?$/u.test(line);
    const audit = (shape === "policy" || shape === "inspect") && line.includes("publicDomain.test(") &&
      !isSensitive(line.replaceAll("git@github.com", "git-ssh"));
    const fixture = shape === "inspect" && /^\+ +expect\(.{1,160}\)\.toBe\(false\);$/u.test(line) &&
      !isSensitive(line.replace(/ password=(?:private|fake|mock|example)"/u, '"'));
    if (!(remote || identity || audit || fixture)) return false;
    safe[i] = "";
  }
  return !isSensitive(safe.join("\n"));
}

const auditKeys = ["indexFiles","worktreeFiles","untrackedFiles","historyRefs","historyCommits",
  "historyTags","historyBlobs","checkedVersions","reviewedImages","privatePatterns","findings"];
const auditPattern = new RegExp("^(\\w+) True \\{" + auditKeys.map(k=>"'"+k+"': (\\d+)").join(", ") + "\\} \\{\\} \\[\\]$");
const marker = "↳";
const limit = 196608;
const path = /^[\w./-]{1,256}$/u;
const duration = /^   Duration  ([\d.]+s) \(transform ([\d.]+m?s), setup ([\d.]+m?s), collect ([\d.]+m?s), tests ([\d.]+m?s), environment ([\d.]+m?s), prepare ([\d.]+m?s)\)$/u;
const script = /^    "([\w:-]+)": "node scripts\/([\w.-]+)\.mjs( [\w-]+)?"(,?)$/u;

export function packRelease(text: string, shape: Release) {
  if (text.length > limit || text.includes(marker) || text.includes("\r") || !signatures[shape].test(text)) return;
  const lines = text.split("\n");
  if (lines.length > 4096) return;
  const output: string[] = [];
  const seen = new Map<string, number>();
  let repeats = 0;
  for (let i=0; i<lines.length; i++) {
    const line = lines[i];
    const prior = seen.get(line);
    if (isSensitive(line)) { output.push(line); continue; }
    if (prior !== undefined && line.length >= 10 && !/^[+-]|error|warning|failed/iu.test(line)) {
      let n = 1;
      while (prior+n<i && i+n<lines.length && lines[prior+n]===lines[i+n] &&
        !/^[+-]|error|warning|failed/iu.test(lines[i+n]) && !isSensitive(lines[i+n])) n++;
      if (n>1 && lines.slice(i,i+n).join("\n").length>52) {
        output.push("↳copy lines "+(prior+1)+"-"+(prior+n));
        repeats+=n; i+=n-1; continue;
      }
    }
    seen.set(line,i);
    const diff = /^diff --git a\/([\w./-]+) b\/\1$/u.exec(line);
    const index = /^index ([a-f0-9]+\.\.[a-f0-9]+ \d{6})$/u.exec(lines[i+1] ?? "");
    const stats = /^ (\d+) files changed, (\d+) insertions\(\+\), (\d+) deletions\(-\)$/u.exec(line);
    const audit = auditPattern.exec(line);
    const time = duration.exec(line);
    const tests = /^ Test Files  (\d+) passed \((\d+)\)$/u.exec(line);
    const cases = /^      Tests  (\d+) passed \((\d+)\)$/u.exec(lines[i+1]??"");
    if (diff && index && lines[i+2]==="--- a/"+diff[1] && lines[i+3]==="+++ b/"+diff[1]) {
      output.push("↳diff "+diff[1]+" "+index[1]); i+=3;
    } else if (stats) {
      output.push("↳"+stats[1]+" files +"+stats[2]+" -"+stats[3]);
    } else if (audit && audit.at(-1)==="0") {
      output.push("↳"+audit[1]+" audit OK index/work/new/refs/commits/tags/blobs/versions/images/patterns/findings "+audit.slice(2).join("/"));
    } else if (time) {
      output.push("↳duration "+time[1]+" transform/setup/collect/tests/env/prepare "+time.slice(2).join(" "));
    } else if (tests && cases && tests[1]===tests[2] && cases[1]===cases[2]) {
      output.push("↳passed "+tests[1]+" files "+cases[1]+" tests"); i++;
    } else if (script.test(line)) {
      const rows: string[]=[];
      let s;
      while ((s=script.exec(lines[i+rows.length]??""))) {
        rows.push(s[1]+"="+s[2]+(s[3]??"")+s[4]);
      }
      if (rows.length<4) { output.push(line); continue; }
      output.push("↳node scripts/*.mjs "+rows.join(" ")); i+=rows.length-1;
    } else if (/^ M [\w./-]+$/u.test(line)) {
      const names: string[]=[];
      while (/^ M [\w./-]+$/u.test(lines[i+names.length]??"")) names.push(lines[i+names.length].slice(3));
      if (names.length<6) { output.push(line); continue; }
      output.push("↳modified "+names.join(" ")); i+=names.length-1;
    } else { output.push(line); continue; }
    repeats++;
  }
  if (repeats) return {body:output.join("\n"),repeats};
}

function invalid(): never { throw Error("Invalid release row"); }
export function expandRelease(body: string) {
  if (body.length>limit) invalid();
  const out: string[]=[];
  let size=0;
  const append=(s:string)=>{
    size+=s.length+(out.length?1:0);
    if (size>limit || out.length>=4096) invalid();
    out.push(s);
  };
  for (const row of body.split("\n")) {
    if (!row.includes(marker)) { append(row); continue; }
    const copy=/^↳copy lines (\d+)-(\d+)$/u.exec(row);
    const diff=/^↳diff ([\w./-]+) ([a-f0-9]+\.\.[a-f0-9]+ \d{6})$/u.exec(row);
    const stats=/^↳(\d+) files \+(\d+) -(\d+)$/u.exec(row);
    const audit=/^↳(\w+) audit OK index\/work\/new\/refs\/commits\/tags\/blobs\/versions\/images\/patterns\/findings ((?:\d+\/){10}0)$/u.exec(row);
    const time=/^↳duration ([\d.]+s) transform\/setup\/collect\/tests\/env\/prepare ((?:[\d.]+m?s ){5}[\d.]+m?s)$/u.exec(row);
    const tests=/^↳passed (\d+) files (\d+) tests$/u.exec(row);
    if (copy) {
      if (+copy[1]<1 || +copy[2]<+copy[1] || +copy[2]>out.length) invalid();
      for (let i=+copy[1]-1;i<+copy[2];i++) append(out[i]);
    } else if (diff) {
      append("diff --git a/"+diff[1]+" b/"+diff[1]); append("index "+diff[2]);
      append("--- a/"+diff[1]); append("+++ b/"+diff[1]);
    } else if (stats) append(" "+stats[1]+" files changed, "+stats[2]+" insertions(+), "+stats[3]+" deletions(-)");
    else if (audit) {
      const values=audit[2].split("/");
      append(audit[1]+" True {"+auditKeys.map((k,i)=>"'"+k+"': "+values[i]).join(", ")+"} {} []");
    } else if (time) {
      const [a,b,c,d,e,f]=time[2].split(" ");
      append("   Duration  "+time[1]+" (transform "+a+", setup "+b+", collect "+c+", tests "+d+", environment "+e+", prepare "+f+")");
    } else if (tests) {
      append(" Test Files  "+tests[1]+" passed ("+tests[1]+")");
      append("      Tests  "+tests[2]+" passed ("+tests[2]+")");
    } else if (row.startsWith("↳node scripts/*.mjs ")) {
      for (const item of row.slice("↳node scripts/*.mjs ".length).split(/ (?=[\w:-]+=)/u)) {
        const m=/^([\w:-]+)=([\w.-]+)( [\w-]+)?(,?)$/u.exec(item);
        if (!m) invalid();
        append('    "'+m[1]+'": "node scripts/'+m[2]+'.mjs'+(m[3]??"")+'"'+m[4]);
      }
    } else if (row.startsWith("↳modified ")) {
      for (const name of row.slice("↳modified ".length).split(" ")) {
        if (!path.test(name)) invalid();
        append(" M "+name);
      }
    } else invalid();
  }
  return out.join("\n");
}
