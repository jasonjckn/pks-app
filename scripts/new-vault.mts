/* Make a new PKS vault (pks2, a work vault, a test vault) with the same layout and plugins:
 *   node scripts/new-vault.mts <dir>            plugins from their GitHub releases
 *   node scripts/new-vault.mts <dir> --local    pks-hierarchy from this checkout's dist/ (builds it)
 * Copies template/ (folders, Obsidian settings, Templates, a Home hub), then installs three
 * community plugins: pks-hierarchy (latest release of this repo), Roam Backlinks and BRAT (the
 * files pinned in scripts/plugin-pins.json, checked by SHA-256 and copied to the vault's
 * .obsidian/plugin-pins.json for check-vault). BRAT keeps pks-hierarchy up to date from this repo's
 * releases, on desktop and phone. The vault's own rules (CLAUDE.md, sync, reminders) are the
 * vault's to add: see README › New vault. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readPins, isPin, pinProblems, type Pin } from "./plugin-pins.mts";

const root = path.resolve(import.meta.dirname, "..");
const pinsFile = path.join(root, "scripts/plugin-pins.json");
const pins = readPins(pinsFile);
const FILES = ["main.js", "manifest.json", "styles.css"];

/** Where each plugin's three release files come from: a download URL prefix, or a local dir. */
export function sources(local: boolean): Record<string, string> {
  return {
    "pks-hierarchy": local ? path.join(root, "dist") : "https://github.com/jasonjckn/pks-app/releases/latest/download",
    // a commit of our fork until upstream releases its changed().cancel fix (see tools.mts)
    "roam-backlinks": (pins["roam-backlinks"] as Pin).from,
    "obsidian42-brat": (pins["obsidian42-brat"] as Pin).from,
  };
}

function install(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of FILES) {
    const dest = path.join(to, f);
    if (/^https:/.test(from)) execFileSync("curl", ["-fsSL", "--retry", "3", "-o", dest, `${from}/${f}`], { stdio: "inherit" });
    else fs.copyFileSync(path.join(from, f), dest);
  }
}

export function newVault(dir: string, opts: { local?: boolean; today?: string; sources?: Record<string, string> } = {}) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} exists and is not empty`);
  fs.cpSync(path.join(root, "template"), dir, { recursive: true });
  for (const d of ["Daily", "_attachments"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const home = path.join(dir, "Pages/Home.md");
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  fs.writeFileSync(home, fs.readFileSync(home, "utf8").replace(/^created: .*$/m, `created: ${today}`));
  if (opts.local) execFileSync(process.execPath, [path.join(root, "scripts/build.mts")], { stdio: "inherit" });
  for (const [id, from] of Object.entries(opts.sources ?? sources(!!opts.local))) {
    const to = path.join(dir, ".obsidian/plugins", id), pin = pins[id];
    install(from, to);
    const bad = pin && isPin(pin) ? pinProblems(to, pin) : [];
    if (bad.length) throw new Error(`${id} from ${from} doesn't match scripts/plugin-pins.json:\n${bad.join("\n")}`);
  }
  fs.copyFileSync(pinsFile, path.join(dir, ".obsidian/plugin-pins.json"));
  // Obsidian rewrites workspace files on every open; a vault in git ignores them.
  fs.writeFileSync(path.join(dir, ".gitignore"), ".obsidian/workspace*.json\n.trash/\n.DS_Store\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dir = args.find(a => !a.startsWith("--"));
  if (!dir) { console.error("usage: node scripts/new-vault.mts <dir> [--local]"); process.exit(2); }
  newVault(path.resolve(dir), { local: args.includes("--local") });
  console.log(`new vault at ${dir}: open it in Obsidian (Open folder as vault) and trust its plugins.`);
}
