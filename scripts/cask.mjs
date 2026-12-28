// Non-interactive Homebrew entry point. Codex and macOS retain the review UI.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installerArgs, payload, workspace } from "./homebrew.mjs";
import { signingCommand } from "./composer-signing.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const { installerVersion } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
const usage = "nix-ir-setup setup | check | verify | resume ID | rollback ID | signing (status | list | select <40HEX>)";

async function run(args) {
  if (args.length === 1 && args[0] === "--version") { console.log(installerVersion); return 0; }
  if (!args.length || args[0] === "--help") { console.log(usage); return 0; }
  if (process.getuid() === 0) throw Error("일반 사용자 계정으로 설치하세요.");
  if (args[0] === "signing") {
    console.log(JSON.stringify(await signingCommand(args.slice(1)), null, 2));
    return 0;
  }
  const command = installerArgs(args);
  if (!command.length) command.push("--auto");
  const base = join(homedir(), ".local/share/nix-ir/homebrew");
  const cwd = ["--check", "--rollback"].includes(command[0]) ? source :
    await workspace(source, base, installerVersion, command[0] === "--auto", payload);

  const env = { ...process.env, NIX_IR_BREW: "cask" };
  if (command[0] !== "--rollback" && env.NIX_IR_PNPM_BIN) {
    const pnpm = spawnSync("pnpm", ["--version"], { cwd, env, encoding: "utf8", timeout: 30000 });
    if (pnpm.status !== 0 || !/^10\./.test(pnpm.stdout)) env.PATH = env.NIX_IR_PNPM_BIN + ":" + env.PATH;
  }
  const child = spawnSync(process.execPath, [join(cwd, "scripts/install-local.mjs"), ...command], {
    cwd, env, stdio: ["ignore", "inherit", "inherit"],
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

try { process.exitCode = await run(process.argv.slice(2)); }
catch (error) {
  console.error(error.code === "ENOENT" ? "설치 파일이 없습니다. nix-ir-setup setup을 실행하세요." :
    error.message.replace("nix-ir-local", "nix-ir-setup"));
  process.exitCode = 1;
}
