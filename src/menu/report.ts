import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { isAbsolute, basename, join, normalize } from "node:path";
import { getMenuName, menuBindings } from "../auto/bindings.js";
import { readComparison, readDevelopment, readRelease } from "../optimize/comparison.js";
import { dashboardDetails, menuActivity, projectId } from "../optimize/project.js";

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

export async function menuReport(root: string, codexHome: string) {
  const data = await dashboardDetails(root);
  const names = new Map<string, string | undefined>();
  const missing = new Set<string>();
  for (const row of data.rows) {
    const label = await getMenuName(root, row.id).catch(() => undefined);
    if (label) row.label = label;
    else missing.add(row.id);
  }
  if (missing.size) {
    for (const dir of await roots(codexHome).catch(() => [])) {
      const name = displayName(dir);
      if (!name) continue;
      for (const binding of await menuBindings(root, dir).catch(() => [])) {
        const id = projectId(binding);
        if (missing.has(id)) names.set(id, names.has(id) && names.get(id) !== name ? undefined : name);
      }
    }
  }
  const activity = await menuActivity(root, data.rows).catch(() => undefined);
  const rows = data.rows.map(row => ({
    id: row.id, label: row.label ?? names.get(row.id),
    metrics: { ...row.metrics, activity: activity?.get(row.id) },
  }));
  return { ...data, rows, comparison: await readComparison(root), development: await readDevelopment(root),
    release: await readRelease(root) };
}
