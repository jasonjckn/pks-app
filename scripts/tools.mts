/* Download the pinned tools in scripts/versions.json into .tools/ (git-ignored), each once:
 * the Obsidian desktop app (e2e, screenshots), Roam Backlinks (test vaults), BRAT (new vaults) and
 * gitleaks (privacy). CI caches .tools/ keyed on versions.json and this file, so a cache hit skips it.
 *   node scripts/tools.mts
 * Needs github.com and its release downloads; uses curl and tar. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tools = path.join(root, ".tools");
const v: Record<string, string> = JSON.parse(fs.readFileSync(path.join(root, "scripts/versions.json"), "utf8"));
const run = (cmd: string, args: string[], cwd = tools) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
const get = (url: string, to: string) => run("curl", ["-fsSL", "--retry", "3", "-o", to, url]);
const have = (dir: string, version: string) => { try { return fs.readFileSync(path.join(tools, dir, ".version"), "utf8").trim() === version; } catch { return false; } };
fs.mkdirSync(tools, { recursive: true });

if (!have("obsidian-app", v.obsidian)) {
  console.log(`== Obsidian ${v.obsidian}`);
  get(`https://github.com/obsidianmd/obsidian-releases/releases/download/v${v.obsidian}/Obsidian-${v.obsidian}.AppImage`, "Obsidian.AppImage");
  fs.chmodSync(path.join(tools, "Obsidian.AppImage"), 0o755);
  run("./Obsidian.AppImage", ["--appimage-extract"]);
  fs.rmSync(path.join(tools, "obsidian-app"), { recursive: true, force: true });
  fs.renameSync(path.join(tools, "squashfs-root"), path.join(tools, "obsidian-app"));
  fs.rmSync(path.join(tools, "Obsidian.AppImage"));
  fs.writeFileSync(path.join(tools, "obsidian-app/.version"), v.obsidian);
}

/** The three release files an Obsidian plugin ships. */
function plugin(dir: string, repo: string, tag: string) {
  if (have(dir, tag)) return;
  console.log(`== ${dir} ${tag}`);
  fs.mkdirSync(path.join(tools, dir), { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) get(`https://github.com/${repo}/releases/download/${tag}/${f}`, path.join(dir, f));
  fs.writeFileSync(path.join(tools, dir, ".version"), tag);
}
plugin("roam-backlinks", "matsurimw/roam-backlinks", v["roam-backlinks"]);
plugin("brat", "tfthacker/obsidian42-brat", v.brat);

const gl = path.join(tools, "gitleaks");
let glv = "";
try { glv = execFileSync(gl, ["version"], { encoding: "utf8" }).trim(); } catch { /* not installed */ }
if (glv !== v.gitleaks) {
  console.log(`== gitleaks ${v.gitleaks}`);
  get(`https://github.com/gitleaks/gitleaks/releases/download/v${v.gitleaks}/gitleaks_${v.gitleaks}_linux_x64.tar.gz`, "gitleaks.tar.gz");
  run("tar", ["-xzf", "gitleaks.tar.gz", "gitleaks"]);
  fs.rmSync(path.join(tools, "gitleaks.tar.gz"));
}
console.log(`tools ok: obsidian ${v.obsidian}, roam-backlinks ${v["roam-backlinks"]}, brat ${v.brat}, gitleaks ${v.gitleaks}`);
