import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { isAbsolute, basename, join, normalize } from "node:path";
import { composerScope, getMenuName, menuBindings } from "../auto/bindings.js";
import { readComparison, readDevelopment, readDevelopment312, readRelease } from "../optimize/comparison.js";
import { dashboardDetails, usageDirectory, menuActivity, projectId } from "../optimize/project.js";

// Read only project headers in the user-owned Codex configuration. Do not
// visit any workspace, parse settings values, or persist the discovered names.
async function roots(home: string) {
  const result = new Set<string>();
  if (!isAbsolute(home)) return result;
  const base = await lstat(home);
  if (!base.isDirectory() || base.uid !== process.getuid?.() || base.mode & 0o022) return result;
  const file = await open(join(home, "config.toml"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== base.uid || st.mode & 0o022 || st.nlink !== 1 || st.size > 2**20) return result;
    const {buffer,bytesRead} = await file.read(Buffer.alloc(st.size + 1), 0, st.size + 1, 0);
    if (bytesRead !== st.size) return result;
    for (const raw of buffer.toString("utf8", 0, bytesRead).split(/\r?\n/u)) {
      if (result.size >= 2048) break;
      const match = /^\s*\[projects\.("(?:[^"\\]|\\.)*"|'[^']*')\]\s*(?:#.*)?$/u.exec(raw);
      if (!match) continue;
      try {
        const quoted = match[1];
        const dir = quoted[0] === "'" ? quoted.slice(1, -1) : JSON.parse(quoted);
        if (typeof dir === "string" && isAbsolute(dir) && dir.length <= 4096 &&
          !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(dir)) result.add(normalize(dir).replace(/\/$/u, ""));
      } catch { /* Skip unsupported TOML escapes. */ }
    }
  } finally { await file.close(); }
  return result;
}

function displayName(dir: string) {
  const name = basename(dir).normalize("NFC").trim();
  // Only disclose short, ordinary workspace names. Never show a path or a
  // credential-looking string. An explicit user alias still takes priority.
  if (!/^[\p{L}\p{N} _.,()+-]{1,48}$/u.test(name) ||
      /^[.]+$|^(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)|[a-f0-9]{32,}/iu.test(name)) return;
  return name;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export async function menuReport(root: string, codexHome: string) {
  const data = await dashboardDetails(root);
  const old = await usageDirectory(root) !== join(root, ".v2")
    ? await dashboardDetails(root, true).catch(() => undefined) : undefined;
  const allRows = [...data.rows, ...old?.rows ?? []];
  const names = new Map<string, string | undefined>();
  const current = new Map<string, string>();
  const ids = new Set(allRows.map(r => r.id));
  for (const row of allRows) {
    const label = await getMenuName(root, row.id).catch(() => undefined);
    if (label) row.label = label;
  }
  // Match the registered sidebar label, never a display alias. Historical
  // automatic rows can coexist with a live manual binding for one directory.
  const dirs = ids.size ? [...await roots(codexHome).catch(() => [])] : [];
  const keys = dirs.map(dir => hash(basename(dir).trim().normalize("NFC").toLowerCase()).slice(0, 32));
  for (const [i, dir] of dirs.entries()) {
    const name = displayName(dir);
    if (!name) continue;
    const bindings = await menuBindings(root, dir).catch(() => []);
    for (const binding of bindings) {
      const id = projectId(binding);
      if (ids.has(id)) names.set(id, names.has(id) && names.get(id) !== name ? undefined : name);
    }
    const binding = bindings.at(-1);
    if (!binding || !ids.has(projectId(binding)) || keys.indexOf(keys[i]) !== keys.lastIndexOf(keys[i])) continue;
    if (await composerScope(root, name).catch(() => undefined) === hash(dir)) {
      current.set(projectId(binding), keys[i]);
    }
  }
  const activity = await menuActivity(root, data.rows).catch(() => undefined);
  const rows = data.rows.map(row => ({
    id: row.id, label: row.label ?? names.get(row.id),
    health: activity?.get(row.id)?.health, inputKey: current.get(row.id), submissions: activity?.get(row.id)?.submissions,
    metrics: { ...row.metrics, activity: row.metrics.folds ? undefined : activity?.get(row.id)?.activity },
  }));
  const history311 = old && (old.projects || old.skipped) ? {
    projects: old.projects, skipped: old.skipped, folds: old.folds, saved: old.saved, matched: old.matched,
    rows: old.rows.map(row => ({ id: row.id, label: row.label ?? names.get(row.id), metrics: row.metrics })),
  } : undefined;
  return { ...data, rows, history311, development312: await readDevelopment312(root), comparison: await readComparison(root), development: await readDevelopment(root),
    release: await readRelease(root) };
}
