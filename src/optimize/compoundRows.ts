import type { Compound } from "./compound.js";
import type { RowRules } from "./logCodec.js";
import { rowPattern } from "./toolRows.js";

// Only the marked columns may vary. Never merge a warning, failure,
// commit subject, branch update or test summary with a successful row.
const testFile = /^[ \t]*[✓✔] ([\p{L}\p{M}\p{N}_./@-]+) \((\d+) tests?\) (\d+(?:\.\d+)?)(?:ms|s)\r?\n?$/du;
const artifact = /^[ \t]*([\w./@-]+\.[\w]+)[ \t]+(\d+(?:\.\d+)?) [kKM]?B(?:[ \t]+│ gzip:[ \t]+(\d+(?:\.\d+)?) [kKM]?B)?\r?\n?$/du;
const workspace = /^([\w./@-]+) (?:build|test|typecheck): (?:Done|Running\.\.\.)(?: in (\d+)ms)?\r?\n?$/du;
const mode = /^ (?:create|delete) mode [0-7]{6} ([\p{L}\p{M}\p{N}_./@-]+)\r?\n?$/du;
const progress = /^(?:remote: )?(?:Counting objects|Compressing objects|Writing objects|Resolving deltas): +([0-9]{1,3})% \((\d+)\/\d+\)[ \t]*\r?\n?$/du;
const stat = /^ ?([\w./가-힣-]+)[ \t]+\|[ \t]+(\d+)[ \t]+([+-]+)\r?\n?$/du;
const numstat = /^(\d+)\t(\d+)\t([\w./가-힣-]+)\r?\n?$/du;
const path = /^([\p{L}\p{M}\p{N}_./@-]+\.[\w-]+)\r?\n?$/du;
const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u;

function patterns({ kinds }: Compound) {
  const rules: RegExp[] = [];
  if (kinds.has("test") || kinds.has("build")) rules.push(workspace);
  if (kinds.has("build")) rules.push(artifact);
  if (kinds.has("status")) rules.push(rowPattern("status")!);
  if (kinds.has("commit")) rules.push(mode);
  if (kinds.has("push")) rules.push(progress);
  if (kinds.has("diff") || kinds.has("commit")) rules.push(stat, numstat);
  if (kinds.has("diff")) rules.push(rowPattern("diff")!);
  if (kinds.has("paths")) rules.push(path);
  if (kinds.has("search")) rules.push(rowPattern("search")!);
  return rules;
}

export function compoundRows(command: Compound): RowRules {
  const rules = patterns(command);
  return lines => {
    let patch = false;
    return lines.map(line => {
      if (command.kinds.has("diff")) {
        if (hunk.test(line)) patch = true;
        else if (patch && !/^[ +-]/u.test(line)) patch = false;
        else if (patch && line.startsWith(" ") && line.endsWith("\n")) return "context";
      }
      return rules.find(rule => rule.test(line));
    });
  };
}

export function recognizedRows(command: Compound, text: string) {
  const rows = patterns(command);
  if (command.kinds.has("test")) rows.push(testFile);
  return text.split(/\r?\n/u).some(line => rows.some(rule => rule.test(line)));
}

// Git emits its normal push transcript on stderr. Require the destination
// and a successful ref update before allowing a second stream.
export function pushResult(command: Compound, text: string) {
  return command.kinds.has("push") && /^To \S+\r?$/mu.test(text) &&
    /^[ \t]+(?:\w+\.\.\w+|\* \[new (?:branch|tag)\]) +\S+ -> \S+\r?$/mu.test(text) &&
    !/(?:fatal:|error:|\[rejected\]|failed to push)/iu.test(text);
}
