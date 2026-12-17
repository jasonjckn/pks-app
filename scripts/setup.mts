/* Setup for a Claude Code cloud session or a fresh clone (.claude/setup.sh runs this): Electron's
 * libraries and a headless display (apt, when missing), the npm packages, the pinned tools
 * (scripts/tools.mts) and the pre-commit privacy hook. Needs package managers, github.com and its
 * release downloads. */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const root = path.resolve(import.meta.dirname, "..");
const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: root, stdio: "inherit" }).status === 0;
const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;

console.log("== system packages");
if (!has("xvfb-run") && has("apt-get")) {
  const sudo = process.getuid?.() === 0 ? [] : ["sudo", "-n"];
  const apt = (...a: string[]) => sh(sudo[0] ?? "apt-get", [...sudo.slice(1), ...(sudo.length ? ["apt-get"] : []), ...a]);
  apt("update", "-qq");
  for (const pkg of ["xvfb", "xauth", "libnss3", "libgbm1", "libgtk-3-0", "libxss1", "libasound2t64", "libasound2", "libdrm2", "libxkbcommon0", "libsecret-1-0"])
    if (!apt("install", "-y", "-qq", pkg)) console.log(`  (skipped ${pkg})`);
}
console.log(has("xvfb-run") ? "  xvfb-run ok" : "  WARNING: xvfb-run missing; e2e will fail");

console.log("== node packages");
if (!sh("npm", ["ci", "--no-audit", "--no-fund", "--silent"])) process.exit(1);
execFileSync(process.execPath, [path.join(root, "scripts/tools.mts")], { stdio: "inherit" });
execFileSync("git", ["-C", root, "config", "core.hooksPath", ".githooks"]);
// Node 26+ (Temporal): a cloud session ships an older one, so put tools.mts's pinned Node first on
// PATH (~/.local/bin precedes the system Node there). Only in a Claude Code cloud session: never
// touch PATH on someone's own machine.
const pinned = path.join(root, ".tools/node/bin");
if (!("Temporal" in globalThis) && process.env.CLAUDE_CODE_REMOTE === "true" && fs.existsSync(pinned)) {
  const bin = path.join(os.homedir(), ".local/bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const t of ["node", "npm", "npx"]) { fs.rmSync(path.join(bin, t), { force: true }); fs.symlinkSync(path.join(pinned, t), path.join(bin, t)); }
  console.log(`== node: ~/.local/bin/node -> .tools/node (${fs.readFileSync(path.join(root, ".tools/node/.version"), "utf8").trim()})`);
}
console.log("== pre-commit privacy hook on\n== done. Run: npm test && npm run e2e");
