import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_POLICY } from "../converter/validate.js";
import { compressForProject } from "../dictionary/store.js";
import type { Optimize } from "./project.js";
import { createTextStore } from "./textStore.js";
import { invoke } from "./tools.js";

// The plugin's working directory can change on every install. Keep data outside it.
const root = resolve(process.env.NIX_IR_HOME || join(homedir(), ".nix-ir"));
const store = createTextStore(root);

export function invokeLocal(name: string, args: unknown) {
  let optimize: Optimize | undefined;
  if (process.env.NIX_IR_AUTO_LEARN === "1") {
    optimize = async payload => {
      // Tokenizer ranks are only needed for an opt-in model request.
      const { countTokens } = await import("../benchmark/tokens.js");
      const requestId = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      // invoke validates both the tool and the project slug before using this callback.
      const { project } = args as { project: string };
      const result = await compressForProject(root, project, payload, {
        allowed: Object.keys(DEFAULT_POLICY.tables), countTokens, requestId,
      });
      return result.payload;
    };
  }
  return invoke(name, args, store, DEFAULT_POLICY, optimize);
}
