// Offline preflight. Both successful and unsuccessful reports are safe to
// share: no matched values, paths, private pattern strings or Git identities.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";

const reviewedImages = new Set([
  // Composer 3.25.1 synthetic dashboard and menu views with the skull icon.
  "57e5e8304dd208ee485e4c5066e880cc762070c1c2be3ad30b58e07368b7b9dc",
  "31ec7ad5f91f9440134d7f70f07c4363a75599053e586667264680c281cf5d58",
  "f5a84cb7fc48d72f7a2a1dd1c5e1ebbdebfb9606b3e65f745a26dbfd410c7929",
  "9c651264f669881424b2b64b1c6ca2c6f5c6115fe95f8c7570b9a3c83235ca8b",
  "9e9c012cdf09c846a65a0a61b73de25b933783b17f7ad9fa7317239efa47a52a",
  "d6c21d6608f1f730f8c78b648bb6b7ecd747dc0816809c34d997717b775b1b38",
  // Composer 3.12 synthetic dashboard and menu views.
  "ff7d924430fa47a2388c8f5e8f45babb0744b8dedfeea5a79b886993ff0f3acb",
  "bc69884f9a8c3a050bf45b505b9e4b3bcf480386c9c16de9c5474f0807a0e276",
  "2018115fa3061d0f3c5c4bba88efd79714b659ba95ce7fd1b4385f30d0c74ce4",
  "84a9d088b17b9b504a10f4ca57ac38f1c1718beaa382321060b98e1a006859d0",
  "be8ec1562c79a682bfb96f0f9b93113199eae878b301c29d4a5602ce6fafe26c",
  "4216a80671eecc1f45c8f49a09933a32899d803770258ac46e1e5ab3e6cd65ee",
  // Composer 3.11 synthetic dashboard and menu views.
  "287f8133d34b41ebf94cd217191991854b5e9481548453c8e2e4a15e6d6ad8fe",
  "910deb5b2c23827f40a3d0a0dd72c7270a0fd87114e2a747a45df0898d59f650",
  "d236db43be2e1d352e1b69c5390686a33ace7d67417d09db967bacbf629ebc18",
  "3d3b958444aa23c32e75e28b30825e214599f24586304113af457ca77f187567",
  "2a37382808fc1d0c227336aad897c67d8572a9a3dd168dc2d19b988d903463a7",
  "3ca8e69cf0cf0abc599beafe098e3855917d8eb3a1c1f98034ff0a0c02784695",
  // Composer 3.10 synthetic dashboard window.
  "f626ba3fae5cfc3c09f9ae5c8ba6b5460ff07d3daa1b581e7d742321989b02b0",
  // Composer 3.9 synthetic project input history and empty state.
  "70090f109bca2ec23d96c20d8a2fd3081b2541decf7773e8c3a049c30aac1bcb",
  "3adcbdb5ea8e5365a3c228b2077dfc9dc38ddd381ebf5e6f0c01fc801bfdc45c",
  "fc375e45959f8385661ac7fa10111d3833f302f511a644355319a2e87b7586f4",
  "0ccac1f4931a22d0e983868f84b26ee019d13a9a169a22bac3edb64b1da43d38",
  "2c0c0ccd001a3ce9c8b02a0c786b625ae418f41c49dc931c5275fa6bbb1c01dd",
  // Composer 3.7 synthetic menu examples reviewed for publication.
  "0189610cc0632bdb196fb8eb3d3b911b5732fa7dcaccccd67fbee6f3d359f518",
  "7eb8563c2026be7b0eeef2235bcda31264c972bad2eb3c6af656ce3acac5e741",
  "5a505401d197b2d2d0326937b7aa270e23a265a5e74c107db8b7da8018165cbc",
  "cfa5632ec43bbc354d5dc53d04e453eef8d801a0308e6f774bcf9d4698f3ccf3",
  "e2a17169a65550851bf6125a70109699fda0bdc7e732f2d71d110d2ba7aedefa",
  // Composer 3.5 synthetic examples for the two menu tabs.
  "2d24fdb6fc0372c07917d95a344a07ffea605407fbc03a45e9eb18eb25f9b1ea",
  "68b95b3613b431cf920e836fb599931182ab76630390ef7604536dd515da153b",
  "356f0f84627fa44d39bfbd66bf8bbf173e62fc9fbf6896f71f7a6748fa592288",
  "c40ba10ee74c4601fa789fab21277bc8e37826291abf65fcebf1305453eb1129",
  "8c6536b9d53b860dd3e207069fdd173dab4b7f54dd4f3b098537b64c98bdb27d",
  // Composer 3.2.1 synthetic project and zero-savings examples.
  "6337277f4362602c61ce64d02c91a9d9798a50573d1fbeb5356ec34672e91c7b",
  "1401b7fc9ef833d83b29bc8d4dec892035f687c4be934f5cb96a1f0397a507f5",
  "33d3087c0253cd6ab4b971fd09d17889a5675286d060fc3f9a353f437f69b29d",
  // Reviewed 3.2 overall and project examples; retain prior images for history.
  "84b332f25e9cdacd1d9121f081cd8122009f81573984dae3ae10ab201320ca1f",
  "219dddad33ef5b9ea74a7c447695ace67f396202f5b34bfa81222ff21143411c",
  "b9b0639cd85545570e9d32bb4e36d6dc0b256bfe7914fc3a54ff459496416391",
  "3a1dbb2439ba2ce428906d602b06be77e39b9414733ea5a2ada84ea6aed5be2c",
  // macos/Preview.swift renders synthetic dashboard samples. Re-review on change.
  "3d038debb24bc84f9162ba8b54154ea9eb1732741c04d2cb4d9cb8bd883f7963",
  "0f12679abc0cc360966ff58cc565d2c6dc8837ea167f8ffa708008773aa8ea6f",
]);
const digest = data => createHash("sha256").update(data).digest("hex");
const id = path => "file-" + digest(path).slice(0, 12);
const limit = 8 * 1024 * 1024;
const privateFile = /(?:^|\/)(?:\.(?:nix-ir|bindings|phrases|v2|v3|composer|deploy|codex|agents|cache|nix-ir-install-backups|ssh|aws|gnupg|pnpm-store|build|swiftpm)|node_modules|dist|coverage|logs|[^/]+\.app)(?:\/|$)|(?:^|\/)(?:\.env[^/]*|\.(?:model|development|release)-comparison\.json|\.public-audit\.local|\.npmrc|\.netrc|\.DS_Store|id_(?:rsa|ed25519|ecdsa|dsa)|(?:credentials|service[-_]account)[^/]*\.json)$|\.(?:bak|backup|log(?:\..*)?|jsonl|ndjson|sqlite\w*|db(?:-.*)?|pem|key|p12|pfx|tgz|tar\.gz|bundle|zip|tsbuildinfo)$/i;
const detectors = [
  ["homePath", /(?:\/(?:Users|home)\/|[a-z]:\\+Users\\+)[^<\s$"'\\/\x60{}]+|\/(?:private\/)?var\/folders\/[\w-]{2}\/[\w-]{16,}/i],
  ["serviceCredential", /\b(?:(?:sk[-_]|glpat-|github_pat_|gh[pousr]_|xox[baprs]-|ya29\.|rk_live_|pk_live_)[a-z0-9_.-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i],
  ["privateKey", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["authorization", /\b(?:Bearer|Basic)\s+[\w.+/=-]{16,}|[a-z][\w+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  ["assignedSecret", /(?:^|[^\w])(?:[a-z0-9]+[_-])*(?:token|secret|password|passwd|passphrase|(?:api|auth|private|access)[_-]?key|secret_access_key)\b["']?\s*[:=]\s*["'\x60](?!(?:test|demo|example)["'\x60])[^\s"'$[\x60]{4,}/i],
  ["envSecret", /\b(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY)\s*=\s*[\w+/=-]{4,}/],
  ["bareSecret", /(?:^|\s)(?:[\w.-]+[-_])?(?:token|secret|passwd|password|api[-_]?key)\s*[:=]\s*[\w.+/!%-]{6,}[\s]*$|[?&](?:token|api[-_]?key|secret|password)=[\w.+/!%-]{6,}/i],
  ["webhook", /https?:\/\/(?:hooks\.slack\.com\/services\/|(?:canary\.)?discord(?:app)?\.com\/api\/webhooks\/|[^\s/]+\/(?:[^\s/]+\/)*webhooks?\/)[^\s"'<>\x60]{4,}/i],
  ["privateAddress", /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}(?![\d.])|\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]*:[0-9a-f:]+|(?<![\w-])(?!(?:public-audit)\.local\b)[\w-]+\.(?:internal|intranet|local|corp|lan)\b/i],
  ["phone", /(?<!\d)(?:0|\+82[- .]?)1[016789][- .]?\d{3,4}[- .]?\d{4}(?!\d)/],
  ["unresolvedLargeFile", /^version https:\/\/git-lfs\.github\.com\/spec\/v1/],
];
const email = /[\p{L}\p{M}0-9_.%+-]{1,64}@([\p{L}\p{M}0-9.-]{1,255}\.[\p{L}]{2,})/giu;
const publicDomain = /^(?:(?:[\w-]+\.)*example\.(?:com|net|org)|(?:users\.)?noreply\.github\.com|[\w.-]+\.(?:invalid|example|test))$/i;
const terms = { TOKEN: /token/gi, SECRET: /secret/gi, "sk-": /sk-/gi, "/Users/": /\/Users\//gi };

function git(args, input) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

function decode(buffer) {
  if (!isUtf8(buffer)) throw Error();
  return buffer.toString("utf8");
}

function records(args) {
  return decode(git(args)).split("\0").filter(Boolean);
}

function outside(root, path) {
  const part = relative(root, path);
  return part === ".." || part.startsWith(".." + sep) || isAbsolute(part);
}

function patterns(root, file) {
  if (file === undefined) return [];
  const path = realpathSync(file);
  if (!outside(root, path) || !lstatSync(path).isFile() || lstatSync(path).size > 65536) throw Error();
  const list = decode(readFileSync(path)).split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.length > 256) throw Error();
  return [...new Set(list)];
}

function audit() {
  const { values } = parseArgs({ options: { history: { type: "boolean" }, "patterns-file": { type: "string" } } });
  const root = realpathSync(decode(git(["rev-parse", "--show-toplevel"])).trimEnd());
  process.chdir(root);
  const deny = patterns(root, values["patterns-file"]);
  const localName = userInfo().username.toLowerCase();
  const summary = { indexFiles: 0, worktreeFiles: 0, untrackedFiles: 0, historyRefs: 0, historyCommits: 0,
    historyTags: 0, historyBlobs: 0, checkedVersions: 0, reviewedImages: 0, privatePatterns: deny.length, findings: 0 };
  const observedTerms = Object.fromEntries(Object.keys(terms).map(k => [k, 0]));
  const findings = [], categories = {};
  function flag(category, source, file, line = 0, count = 1) {
    summary.findings += count;
    categories[category] = (categories[category] ?? 0) + count;
    if (findings.length < 500) findings.push({ category, source, file, line, count });
  }
  function scan(text, source, file, pathOnly = false) {
    if (!pathOnly) {
      for (const [name, re] of Object.entries(terms)) observedTerms[name] += text.match(re)?.length ?? 0;
    }
    let line = 0;
    for (const value of text.split(/\r\n?|\n/)) {
      if (!pathOnly) line++;
      for (const [category, re] of detectors) if (re.test(value)) flag(category, source, file, line);
      for (const m of value.matchAll(email)) {
        if (!publicDomain.test(m[1]) && m[0] !== "git@github.com") flag("email", source, file, line);
      }
      if (deny.length && deny.some(s => value.toLowerCase().includes(s))) flag("privatePattern", source, file, line);
      if (source === "commit" || source === "tag") {
        const who = /^(?:author|committer|tagger) (.+?) <([^>]+)>/.exec(value);
        if (who && (who[1].toLowerCase() === localName || !publicDomain.test(who[2].split("@").at(-1)))) {
          flag("identity", source, file, line);
        }
      }
    }
  }
  const names = new Set(), versions = new Set(), blobs = new Map(), reachable = new Set();
  function name(path, source, mode) {
    if (mode && !mode.startsWith("100")) flag("nonRegularFile", source, id(path));
    if (names.has(path)) return;
    names.add(path);
    scan(path, source, id(path), true);
    if (privateFile.test(path) || /(?:^|\/)(?:\.request-ids\.json|\.pending\.json|\.learn\.lock(?:\/.*)?)$/i.test(path)) {
      flag("privateFile", source, id(path));
    }
  }
  function content(path, data, source) {
    const sha = digest(data);
    const key = path + "\0" + sha;
    if (versions.has(key)) return;
    versions.add(key);
    summary.checkedVersions++;
    const file = id(path);
    if (reviewedImages.has(sha)) { summary.reviewedImages++; return; }
    if (!isUtf8(data) || data.includes(0)) return flag("unreviewedBinary", source, file);
    const text = decode(data);
    if (/(?:^|\/)(?:miss-log|learned\.dict)\.json$/i.test(path) && !["[]", "{}"].includes(text.trim())) {
      flag("localDictionary", source, file);
    }
    scan(text, source, file);
  }
  const entries = new Set();
  function register(rows, source) {
    for (const record of rows) {
      const tab = record.indexOf("\t");
      if (tab < 0) throw Error();
      const info = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      const [mode, oid] = [info[0], source === "index" ? info[1] : info[2]];
      if (source === "index") {
        if (info[2] !== "0") flag("unmerged", source, id(path));
        entries.add(path);
      }
      name(path, source, mode);
      if (!mode.startsWith("100")) continue;
      if (!blobs.has(oid)) blobs.set(oid, { source, path });
    }
  }

  register(records(["ls-files", "--stage", "-z"]), "index");
  summary.indexFiles = entries.size;
  const others = records(["ls-files", "--others", "--exclude-standard", "-z"]);
  summary.untrackedFiles = others.length;
  for (const path of [...entries, ...others]) {
    const source = entries.has(path) ? "worktree" : "untracked";
    name(path, source);
    const file = id(path);
    const disk = resolve(root, path);
    let stat;
    try { stat = lstatSync(disk); } catch (error) {
      if (error.code === "ENOENT" && source === "worktree") continue;
      throw error;
    }
    summary.worktreeFiles++;
    if (!stat.isFile() || outside(root, realpathSync(disk))) flag("nonRegularFile", source, file);
    else if (stat.size > limit) flag("oversize", source, file);
    else content(path, readFileSync(disk), source);
  }

  if (values.history) {
    if (decode(git(["rev-parse", "--is-shallow-repository"])).trim() !== "false") throw Error();
    const refs = decode(git(["for-each-ref", "--format=%(refname)"])).split("\n").filter(Boolean);
    summary.historyRefs = refs.length;
    for (const ref of refs) scan(ref, "ref", id(ref), true);
    // ls-tree per unique root (rather than rev-list filenames) also catches
    // a rename to a private path when identical content already existed.
    const trees = new Set(decode(git(["log", "--all", "--format=%T"])).trim().split("\n").filter(Boolean));
    for (const line of decode(git(["for-each-ref", "--format=%(objecttype) %(objectname)%0a%(*objecttype) %(*objectname)"])).split("\n")) {
      if (line.startsWith("tree ")) trees.add(line.slice(5));
    }
    for (const tree of trees) register(records(["ls-tree", "-rz", tree]), "history");
    for (const oid of decode(git(["rev-list", "--objects", "--all", "--no-object-names"])).split("\n")) {
      if (!oid) continue;
      reachable.add(oid);
      if (!blobs.has(oid)) blobs.set(oid, { source: "history", path: oid });
    }
  }

  const keys = [...blobs.keys()];
  if (keys.length) {
    const objects = decode(git(["cat-file", "--batch-check"], keys.join("\n") + "\n")).trimEnd().split("\n");
    if (objects.length !== keys.length) throw Error();
    const pending = [];
    function flush() {
      if (!pending.length) return;
      const data = git(["cat-file", "--batch"], pending.join("\n") + "\n");
      let offset = 0;
      for (const oid of pending) {
        const end = data.indexOf(10, offset);
        const [actual, kind, size] = data.toString("ascii", offset, end).split(" ");
        if (end < 0 || actual !== oid || !/^\d+$/.test(size)) throw Error();
        const raw = data.subarray(end + 1, end + 1 + Number(size));
        offset = end + 2 + Number(size);
        if (raw.length !== Number(size)) throw Error();
        const { path, source } = blobs.get(oid);
        if (kind === "blob") content(path, raw, source);
        else scan(decode(raw), kind, kind + "-" + digest(oid).slice(0, 12));
      }
      if (offset !== data.length) throw Error();
      pending.length = 0;
    }
    let bytes = 0;
    for (const row of objects) {
      const [oid, kind, size] = row.split(" ");
      if (!/^\d+$/.test(size) || !blobs.has(oid)) throw Error();
      if (kind === "tree") continue;
      if (kind === "commit") summary.historyCommits++;
      else if (kind === "tag") summary.historyTags++;
      else if (kind === "blob" && reachable.has(oid)) summary.historyBlobs++;
      if (Number(size) > limit) { flag("oversize", "git", id(blobs.get(oid).path)); continue; }
      if (bytes + Number(size) > 16 * 1024 * 1024) { flush(); bytes = 0; }
      pending.push(oid);
      bytes += Number(size);
    }
    flush();
  }
  return { ok: summary.findings === 0, history: !!values.history, summary, observedTerms, categories, findings };
}

try {
  const report = audit();
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
} catch {
  console.log(JSON.stringify({ ok: false, error: "audit_incomplete" }));
  process.exitCode = 2;
}
