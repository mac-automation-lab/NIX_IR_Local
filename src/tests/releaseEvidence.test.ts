import { readFileSync } from "node:fs";
import { expect,it } from "vitest";
import { releaseDiff, releaseTests } from "../optimize/releaseEvidence.js";

const file="src/example.ts";
const old="a".repeat(40), current="b".repeat(40);
const patch="diff --git a/"+file+" b/"+file+"\nindex "+old+".."+current+" 100644\n"+
  "--- a/"+file+"\n+++ b/"+file+"\n@@ -1,2 +1,3 @@\n-old\n+changed\n same\n+last\n";
const tests=readFileSync(new URL("../../benchmarks/v3.7-release-tests.txt",import.meta.url),"utf8")+"\n";

it("describes the exact change without returning the patch or marking it reviewed",()=>{
  const row=releaseDiff(patch);
  expect(row).toMatchObject({count:1,added:2,removed:1,files:[[file,2,1]],reviewRequired:true});
  expect(JSON.stringify(row)).not.toContain("changed");
  expect(releaseDiff(patch,row.digest)).toMatchObject({unchanged:true});
  expect(()=>releaseDiff(patch.replace("changed","another"),row.digest)).toThrow();
});
it("counts file creation, deletion and no-newline markers",()=>{
  const create=patch.split("index ")[0]+"new file mode 100644\nindex "+"0".repeat(40)+".."+current+
    "\n--- /dev/null\n+++ b/"+file+"\n@@ -0,0 +1 @@\n+one\n\\ No newline at end of file\n";
  expect(releaseDiff(create)).toMatchObject({added:1,removed:0});
  const del=patch.split("index ")[0]+"deleted file mode 100644\nindex "+current+".."+"0".repeat(40)+
    "\n--- a/"+file+"\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n";
  expect(releaseDiff(del)).toMatchObject({added:0,removed:1});
});
it.each(["",patch.slice(0,-1),patch.slice(0,-6),patch+patch,patch+"warning\n",patch.replace("+1,3","+2,3"),
  patch.replace("100644","120000"),patch.replace(" same","-same"),patch.replace(old,"aaa"),
  ...["../x.ts",".env","id_rsa","private/file.ts","credentials.txt"].map(path=>patch.replaceAll(file,path))])
  ("rejects incomplete or unsafe patches %#",text=>expect(()=>releaseDiff(text)).toThrow());
it("checks totals against all per-file rows before removing timings",()=>{
  const row=releaseTests(tests);
  expect(row).toMatchObject({files:48,passed:1033});
  expect(JSON.stringify(row)).not.toContain("src/tests");
  for (const text of [tests.replace("1033 passed","1034 passed"),tests.replace("48 passed","47 passed"),
    tests.replace("10 tests","11 tests"),tests+"stderr: warning\n",tests.replace(" ✓ "," × "),tests.replace(" RUN "," FAIL "),
    tests.replace("   Duration","   warning\n   Duration"),tests.slice(0,-32)]) expect(()=>releaseTests(text)).toThrow();
});
