/* Download the pinned tools in scripts/versions.json and the plugins in scripts/plugin-pins.json into
 * .tools/ (git-ignored), each once: the Obsidian desktop app (e2e, screenshots), Roam Backlinks (test
 * vaults) and BRAT (new vaults), each plugin file checked against its pinned SHA-256,
 * gitleaks (privacy) and, when the running Node is older than 26, Node itself (`.tools/node`, checked
 * against nodejs.org's SHA-256 list; setup.mts puts it first on PATH). CI caches .tools/ keyed on both pin files and this file, so a cache hit skips it.
 *   node scripts/tools.mts
 * Needs github.com and its release downloads; uses curl and tar. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { readPins, isPin, pinProblems } from "./plugin-pins.mts";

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

/* Plugins we don't own, into .tools/<plugin id>/. Roam Backlinks is upstream's commit just after
 * 1.3.2 (its manifest still says 1.3.2): the first with the Obsidian 1.16.2 fix, before 1.3.3 restructured main.js. */
const pins = readPins(path.join(root, "scripts/plugin-pins.json"));
for (const [id, pin] of Object.entries(pins)) {
  if (!isPin(pin)) continue;
  const dir = path.join(tools, id);
  if (have(id, pin.commit) && !pinProblems(dir, pin).length) continue;
  console.log(`== ${id} ${pin.commit}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of Object.keys(pin.files)) get(`${pin.from}/${f}`, path.join(dir, f));
  const bad = pinProblems(dir, pin);
  if (bad.length) throw new Error(`${id}: downloaded files don't match scripts/plugin-pins.json:\n${bad.join("\n")}`);
  fs.writeFileSync(path.join(dir, ".version"), pin.commit);
}

const gl = path.join(tools, "gitleaks");
let glv = "";
try { glv = execFileSync(gl, ["version"], { encoding: "utf8" }).trim(); } catch { /* not installed */ }
if (glv !== v.gitleaks) {
  console.log(`== gitleaks ${v.gitleaks}, node ${"Temporal" in globalThis ? process.versions.node : v.node}`);
  get(`https://github.com/gitleaks/gitleaks/releases/download/v${v.gitleaks}/gitleaks_${v.gitleaks}_linux_x64.tar.gz`, "gitleaks.tar.gz");
  run("tar", ["-xzf", "gitleaks.tar.gz", "gitleaks"]);
  fs.rmSync(path.join(tools, "gitleaks.tar.gz"));
}
/* Node 26+ (Temporal): CI's setup-node has it; elsewhere (cloud sessions ship Node 22) fetch the pinned one. */
if (!("Temporal" in globalThis) && process.platform === "linux" && !have("node", v.node)) {
  console.log(`== node ${v.node}`);
  const arch = process.arch === "arm64" ? "arm64" : "x64", name = `node-v${v.node}-linux-${arch}`;
  get(`https://nodejs.org/dist/v${v.node}/${name}.tar.xz`, "node.tar.xz");
  get(`https://nodejs.org/dist/v${v.node}/SHASUMS256.txt`, "node.sums");
  const want = fs.readFileSync(path.join(tools, "node.sums"), "utf8").split("\n").find((l) => l.endsWith(`  ${name}.tar.xz`))?.split(" ")[0];
  const got = crypto.createHash("sha256").update(fs.readFileSync(path.join(tools, "node.tar.xz"))).digest("hex");
  if (!want || want !== got) throw new Error(`node ${v.node}: checksum mismatch (${got} vs ${want})`);
  run("tar", ["-xJf", "node.tar.xz"]);
  fs.rmSync(path.join(tools, "node"), { recursive: true, force: true });
  fs.renameSync(path.join(tools, name), path.join(tools, "node"));
  for (const f of ["node.tar.xz", "node.sums"]) fs.rmSync(path.join(tools, f));
  fs.writeFileSync(path.join(tools, "node/.version"), v.node);
}
console.log(`tools ok: obsidian ${v.obsidian}, ${Object.entries(pins).filter(([, p]) => isPin(p)).map(([id, p]) => `${id} ${(p as { commit: string }).commit.slice(0, 7)}`).join(", ")}, gitleaks ${v.gitleaks}`);
