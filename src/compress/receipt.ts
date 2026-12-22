import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isSensitive } from "./rules.js";

const ticket = z.object({ id: z.uuid(), issued: z.number().int().positive() }).strict();

export function isPrimarySubmission(event: Record<string, unknown>) {
  if (event.agent_id && event.agent_id !== event.session_id) return false;
  return !event.agent_type || event.agent_type === "default" || event.agent_type === "codex";
}

// Only the composer opens a verification window. Never create its directory,
// persist plaintext, change the submitted turn or write to hook stdout.
export async function recordSubmission(root: string, prompt: string): Promise<void> {
  if (!prompt || prompt.length > 32768 || !process.getuid) return;
  try {
    const uid = process.getuid();
    const base = resolve(root);
    const dir = join(base, ".composer");
    for (const directory of [base, dir]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) return;
    }

    const path = join(dir, "ticket.json");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600
        || stat.size > 512 || stat.nlink !== 1) return;
      const { id, issued } = ticket.parse(JSON.parse(await file.readFile("utf8")));
      const at = Date.now();
      if (at < issued || at - issued > 15_000 || isSensitive(prompt)) return;

      // Keep independent submissions from overwriting one another. Swift
      // checks only the filename corresponding to the exact replacement.
      const digest = createHash("sha256").update(id + "\n" + prompt).digest("hex");
      const temp = join(dir, randomUUID() + ".part");
      try {
        await writeFile(temp, JSON.stringify({ id, at }), { flag: "wx", mode: 0o600 });
        const current = await lstat(path);
        if (stat.dev !== current.dev || stat.ino !== current.ino || Date.now() - issued > 15_000) return;
        await rename(temp, join(dir, id + "." + digest + ".ack"));
      } finally {
        await rm(temp, { force: true });
      }
    } finally {
      await file.close();
    }
  } catch {
    // Missing, malformed or unwritable verification files are a silent pass.
  }
}
