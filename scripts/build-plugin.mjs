import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { nodeResolution } from "./node-resolution.mjs";
import { join } from "node:path";

const root = "plugins/nix-ir-local";
const out = "dist/plugins/nix-ir-local";
const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
const mcp = JSON.parse(await readFile(join(root, "mcp.json"), "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const versionSource = await readFile("src/version.ts", "utf8");
if (!versionSource.includes('export const VERSION = "' + pkg.version + '";') || pkg.version !== manifest.version) throw Error("Plugin and package versions differ");

await rm(out, { recursive: true, force: true });
await cp(root, out, { recursive: true });
const notices = await Promise.all(["NOTICE", "node_modules/typescript/LICENSE.txt",
  "node_modules/typescript/ThirdPartyNoticeText.txt"].map(file => readFile(file, "utf8")));
await writeFile(join(out, "NOTICE"), notices.join("\n\nTypeScript\n"));
await build({
  entryPoints: { server: "src/host/stdio.ts", auto: "src/auto/cli.ts" },
  outdir: out,
  outExtension: { ".js": ".cjs" },
  platform: "node",
  target: "node20",
  format: "cjs",
  bundle: true,
  plugins: [nodeResolution],
});

// Older local clients discover .codex-plugin and .mcp.json instead of portable manifests.
const { $schema, extensions, ...metadata } = manifest;
const compat = { ...metadata, interface: extensions["com.openai"].interface, skills: "./skills/", mcpServers: "./.mcp.json" };
await mkdir(join(out, ".codex-plugin"), { recursive: true });
await writeFile(join(out, ".codex-plugin/plugin.json"), JSON.stringify(compat, null, 2));
const { type, ...server } = mcp.mcpServers[manifest.name];
await writeFile(join(out, ".mcp.json"), JSON.stringify({ mcpServers: { [manifest.name]: server } }, null, 2));
console.log("Built " + out);
