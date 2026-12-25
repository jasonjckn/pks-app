/* Install one of this repo's plugins into a vault, built from the commit checked out here, and pin it there:
 *   node scripts/install-plugin.mts --plugin <id> --vault <dir> [--reviewed <full SHA>]
 * For a vault whose sync carries its plugins, instead of BRAT (docs/plugin-updates.md). Without --reviewed it
 * only lists what changed since the commit the vault has, and exits 1; --reviewed names the commit you read.
 * It builds HEAD, which must be clean and on origin/main, so what runs is what anyone can read there. It never
 * turns a plugin on: that is the vault's choice. Exit codes: 0 installed (or already was), 1 not, 2 usage. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pluginFiles, pluginRow } from "./build.mts";
import { isPin, pinProblems, readPins, sha256, type Pin, type Pins } from "./plugin-pins.mts";

const root = path.resolve(import.meta.dirname, "..");
const REPO = "https://github.com/jasonjckn/pks-app";
const USAGE = "usage: node scripts/install-plugin.mts --plugin <id> --vault <dir> [--reviewed <full SHA>]";

const pluginDir = (vault: string, id: string) => path.join(vault, ".obsidian/plugins", id);
const pinsFile = (vault: string) => path.join(vault, ".obsidian/plugin-pins.json");
const vaultPins = (vault: string): Pins => fs.existsSync(pinsFile(vault)) ? readPins(pinsFile(vault)) : {};

/** What to do: `pin` is the vault's (null: none yet), `problems` how its files differ from it, `ancestor` whether
 * its commit is in the history of `head`. */
export type Choice = { go: "already" | "review" | "install" } | { go: "refuse", why: string };
export function choose(s: { pin: Pin | null, problems: string[], head: string, reviewed?: string, ancestor: boolean }): Choice {
  if (s.pin?.commit === s.head && !s.problems.length) return { go: "already" };
  if (s.pin && !s.ancestor) return { go: "refuse", why: `the pinned commit ${s.pin.commit} is not in the history of HEAD (was it rewritten?): ask before installing` };
  if (s.reviewed === undefined) return { go: "review" };
  if (s.reviewed !== s.head) return { go: "refuse", why: `--reviewed ${s.reviewed} is not HEAD, ${s.head}: review that commit and give its full SHA` };
  return { go: "install" };
}

/** Write a plugin's built files (name -> content) into the vault and pin them to `commit`. Other files in the
 * plugin's folder (its data.json) and other pins stay as they are. */
export function installPlugin({ vault, id, commit, files }: { vault: string, id: string, commit: string, files: Record<string, string> }): void {
  const dir = pluginDir(vault, id), pins = vaultPins(vault);
  const pin: Pin = { repo: REPO, commit, from: `${REPO}/tree/${commit}`, files: {} };
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, f), text);
    pin.files[f] = sha256(path.join(dir, f));
  }
  pins[id] = pin; // last, so an install cut short leaves files that don't match their pin, and the check fails
  fs.writeFileSync(pinsFile(vault), JSON.stringify(pins, null, 2) + "\n");
}

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr?.trim() || r.error?.message}`);
  return r.stdout.trimEnd();
}
/** Whether commit `a` is in the history of `b`; false too when git doesn't know one of them. */
const isAncestor = (a: string, b: string) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).status === 0;
const quote = (s: string) => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/** What to read before installing, and the command to run after it. */
function reviewText(id: string, vault: string, pin: Pin | null, problems: string[], head: string): string {
  const out: string[] = [];
  if (!pin) out.push(`${id} has no pinned commit in this vault yet: there is no earlier commit to compare with. Review ${head} itself.`);
  else if (pin.commit === head) out.push(`${id} is pinned to HEAD, but its files differ from the pin:`, ...problems.map((p) => `  ${p}`));
  else out.push(
    `commits since the pinned ${pin.commit.slice(0, 8)}:`, git("log", "--date=short", "--format=  %h %ad %an: %s", `${pin.commit}..${head}`),
    "", "files changed:", git("diff", "--name-status", pin.commit, head).replace(/^/gm, "  "),
    "", "read them in full:", `  git -C ${quote(root)} diff ${pin.commit} ${head}`);
  out.push("", "nothing installed. After the review, run:",
    `  node ${quote(path.join(root, "scripts/install-plugin.mts"))} --plugin ${id} --vault ${quote(vault)} --reviewed ${head}`);
  return out.join("\n");
}

/** Returns the exit code; throws an Error whose message is the reason when it refuses. */
async function main(id: string, vault: string, reviewed?: string): Promise<number> {
  const row = pluginRow(id);
  if (git("status", "--porcelain")) throw new Error("this checkout has uncommitted changes: commit or remove them first");
  const head = git("rev-parse", "HEAD");
  if (!isAncestor(head, "origin/main")) throw new Error("HEAD is not on origin/main: push first");
  if (!fs.existsSync(path.join(vault, ".obsidian"))) throw new Error(`${vault} is not a vault: it has no .obsidian folder`);

  const entry = vaultPins(vault)[id], pin = entry && isPin(entry) ? entry : null;
  const problems = pin ? pinProblems(pluginDir(vault, id), pin) : [];
  const choice = choose({ pin, problems, head, reviewed, ancestor: !!pin && isAncestor(pin.commit, head) });
  if (choice.go === "refuse") throw new Error(choice.why);
  if (choice.go === "review") { console.log(reviewText(id, vault, pin, problems, head)); return 1; }

  const { name, version } = JSON.parse(fs.readFileSync(path.join(root, row.files["manifest.json"]), "utf8"));
  const what = `${name} ${version} (${head.slice(0, 8)})`;
  if (choice.go === "already") { console.log(`already installed: ${what}`); return 0; }
  installPlugin({ vault, id, commit: head, files: await pluginFiles(id) });
  console.log(`installed ${what}; it runs after Obsidian restarts`);
  return 0;
}

if (import.meta.main) {
  let args: { plugin?: string, vault?: string, reviewed?: string } = {};
  try { args = parseArgs({ options: { plugin: { type: "string" }, vault: { type: "string" }, reviewed: { type: "string" } } }).values; }
  catch (e) { console.error((e as Error).message); }
  if (!args.plugin || !args.vault) { console.error(USAGE); process.exit(2); }
  try { process.exitCode = await main(args.plugin, path.resolve(args.vault), args.reviewed); }
  catch (e) { console.error(`not installed: ${(e as Error).message}`); process.exitCode = 1; }
}
