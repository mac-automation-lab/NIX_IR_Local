import { basename, dirname, join } from "node:path";
import type { Binding } from "../auto/bindings.js";
import { inScope } from "./resultRoute.js";
import { safePath, safeReadPath, trackedText } from "./focus.js";
import { scopedSource } from "./gather.js";
import { directTarget } from "./related.js";

// No shell parser or repository enumeration. A single literal Vitest path
// and a named edit are required. A test command alone never opts in.
export function testSelector(text: string) {
  if (text.length > 1600 || !/고쳐|고치|수정|변경|추가|개선|구현|바꿔|\b(?:fix|change|edit|update|modify|patch|refactor)\b/iu.test(text) ||
      !/실행|돌려|\brun\s+pnpm\b/iu.test(text) ||
      /[;&|<>$\\]|\s--?|금지|제외|말고|하지|마세요|없이|취소|(?:테스트|파일|코드|소스|경로|폴더)\s*만|읽지|보내지|참조하지|\b(?:never|except|skip|avoid|without|not|only|ignore|exclude)\b/iu.test(text)) return;
  const suite=/(?:^|\s)pnpm exec vitest run ((?:\.\/)?[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=$|\s|[.!]$)/u.exec(text);
  if (!suite || text.match(/\bpnpm\b/gu)?.length!==1 || text.match(/\.[cm]?[jt]sx?\b/gu)?.length!==1) return;
  const path=suite[1].replace(/^\.\//u,"");
  if (!safePath(path) || !safeReadPath(path) || path.length>220) return;
  const rest=text.replace(suite[0]," ");
  if (/(?:[\w.-]+\/|\.\.|:\/\/|[\w-]+\.[a-zA-Z]{1,10}\b|@)/u.test(rest)) return;
  const names=new Set<string>();
  for (const m of rest.matchAll(/(?:^|[\s(])(?:\x60?([A-Za-z_$][\w$]{2,95})\x60?(?=\(\)|에서|\s*(?:함수|메서드))|(?:function|method)\s+\x60?([A-Za-z_$][\w$]{2,95})\b)/gu))
    names.add(m[1]??m[2]);
  if (names.size!==1) return;
  const [name]=names;
  const anchors=[...new Set([...rest.matchAll(/\b[A-Za-z][\w$]{2,95}\b/gu)]
    .map(m=>m[0]).filter(s=>s!==name && /[a-z][A-Z]|[a-zA-Z]_[a-zA-Z]/u.test(s)))];
  return { path, name, symbols:[name,...anchors.slice(0,4)] };
}

// The test is routing evidence only. Never forward its bytes. Resolve a
// unique named import, or the only relative module if its basename also
// matches the test and the request names a local helper in that module.
export async function fromTest(root:string, cwd:string, owner:Binding,
    selector:NonNullable<ReturnType<typeof testSelector>>, suspect:RegExp) {
  const {path:test,name,symbols}=selector;
  const read=()=>scopedSource(root,cwd,owner,test);
  const text=await read();
  if (Buffer.byteLength(text)>96*1024 || suspect.test(text)) return;
  const {default:ts}=await import("typescript");
  const ast=ts.createSourceFile(test,text,ts.ScriptTarget.Latest,false);
  if ((ast as typeof ast & {parseDiagnostics?:unknown[]}).parseDiagnostics?.length!==0) return;
  const modules=new Set<string>(), named=new Set<string>();
  for (const stmt of ast.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec=stmt.moduleSpecifier.text;
    if (!/^\.{1,2}\//u.test(spec)) continue;
    modules.add(spec);
    const clause=stmt.importClause, bindings=clause?.namedBindings;
    if (!clause?.isTypeOnly && bindings && ts.isNamedImports(bindings) &&
        bindings.elements.some(e=>!e.isTypeOnly && !e.propertyName && e.name.text===name)) named.add(spec);
  }
  const [single]=modules;
  const base=basename(test).replace(/\.(test|spec)\.[cm]?[jt]sx?$/u,"");
  const spec=named.size===1 ? [...named][0] : !named.size && modules.size===1 &&
    basename(single).replace(/\.[cm]?[jt]sx?$/u,"")===base ? single : undefined;
  if (!spec) return;
  const resolve=()=>directTarget(root,cwd,owner,test,spec);
  const path=await resolve();
  if (!path || /\.(test|spec)\./u.test(path) || !safePath(path)) return;
  // Apply the existing named-edit index rules only to the implementation.
  // The suite itself always passes the full sensitive-content filter.
  const folder=dirname(join(cwd,path));
  const implementation=async()=>await inScope(root,owner,folder)
    ? trackedText(folder,basename(path),owner.directory,true) : undefined;
  const source=await implementation();
  if (!source || suspect.test(source)) return;
  return {file:{path,named:name,symbols},source,
    current:async()=>text===await read() && path===await resolve() &&
      source===await implementation()};
}
