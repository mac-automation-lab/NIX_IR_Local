import { createInterface } from "node:readline";
import { countTokens } from "../benchmark/tokens.js";
import { pass } from "./composer.js";
import { guardedCompose } from "./guarded.js";

// Dedicated, local stdin/stdout child. No IPC listeners or persisted drafts.
async function serve(root: string) {
  countTokens("ready");
  console.log(JSON.stringify({ ready: true }));
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const msg = line.length <= 262144 && JSON.parse(line);
      if (typeof msg?.text === "string" && typeof msg.label === "string" && msg.label.length <= 256) {
        const result = await guardedCompose(root, msg.label, msg.text, msg.preview === true);
        console.log(JSON.stringify(result));
        continue;
      }
    } catch { /* Never return draft fragments, even in diagnostics. */ }
    console.log(JSON.stringify(pass));
  }
}

if (process.env.NIX_IR_HOME) void serve(process.env.NIX_IR_HOME);
