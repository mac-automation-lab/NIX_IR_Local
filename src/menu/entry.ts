import { homedir } from "node:os";
import { join } from "node:path";
import { menuDetails } from "./detail.js";
import { menuReport } from "./report.js";

const root = process.env.NIX_IR_HOME || join(homedir(), ".nix-ir");
const home = process.env.CODEX_HOME || join(homedir(), ".codex");
async function run() {
  if (process.argv[2] !== "--details") return menuReport(root, home);
  if (process.argv.length > 4) throw Error("Invalid dashboard scope");
  return menuDetails(root, process.argv[3]);
}

run().then(data => console.log(JSON.stringify(data))).catch(() => { process.exitCode = 1; });
