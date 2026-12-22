import { homedir } from "node:os";
import { join } from "node:path";
import { menuReport } from "./report.js";

const root = process.env.NIX_IR_HOME || join(homedir(), ".nix-ir");
const home = process.env.CODEX_HOME || join(homedir(), ".codex");
menuReport(root, home).then(data => console.log(JSON.stringify(data))).catch(() => { process.exitCode = 1; });
