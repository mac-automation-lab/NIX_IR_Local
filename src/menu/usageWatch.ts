import { homedir } from "node:os";
import { join } from "node:path";
import { watchUsage } from "./usageSync.js";

const root = process.env.NIX_IR_HOME || join(homedir(), ".nix-ir");
const home = process.env.CODEX_HOME || join(homedir(), ".codex");
// A private pipe from Composer owns this worker. No launch service, sockets
// or session identifiers in process arguments. Exit when the parent exits.
const stop = watchUsage(root, home, () => { process.stdout.write("updated\n"); });
process.stdin.once("end", stop).once("error", stop).resume();
process.stdout.once("error", () => { stop(); process.stdin.destroy(); });
process.stdout.write("ready\n");
