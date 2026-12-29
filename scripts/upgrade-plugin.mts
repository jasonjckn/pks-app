/* Upgrade a plugin we don't own to a commit somebody audited, in two steps (skill: plugin-upgrade):
 *   node scripts/upgrade-plugin.mts --plugin <id> [--to <version, tag or commit>] [--vault <dir>] [--repo <GitHub URL>]
 *     gathers what to read into a new folder and installs nothing. --to defaults to the latest release;
 *     --repo is for a plugin that has no pin yet, or whose repo moved.
 *   node scripts/upgrade-plugin.mts --install <that folder> --reviewed <full SHA> [--vault <dir>]
 *     installs the files in that folder, not a new download, so what runs is what was read.
 * With --vault it works on the vault's pins and plugin files, otherwise on scripts/plugin-pins.json and .tools/.
 * It never runs the plugin's code, and never turns a plugin on. Needs git and github.com for the first step.
 * Exit codes: 0 done, 1 refused or failed, 2 usage. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { installPinned, isPin, pinProblems, readPins, sha256, type Pin } from "./plugin-pins.mts";

const root = path.resolve(import.meta.dirname, "..");
const USAGE = "usage: node scripts/upgrade-plugin.mts --plugin <id> [--to <version, tag or commit>] [--vault <dir>] [--repo <GitHub URL>]\n"
  + "       node scripts/upgrade-plugin.mts --install <review folder> --reviewed <full SHA> [--vault <dir>]";
const FILES = ["main.js", "manifest.json", "styles.css"]; // all that Obsidian loads; styles.css is optional

type Place = { pinsFile: string, pluginsDir: string };
const place = (vault?: string): Place => vault === undefined
  ? { pinsFile: path.join(root, "scripts/plugin-pins.json"), pluginsDir: path.join(root, ".tools") }
  : { pinsFile: path.join(vault, ".obsidian/plugin-pins.json"), pluginsDir: path.join(vault, ".obsidian/plugins") };

const tryGit = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { maxBuffer: 1 << 28 });
function git(dir: string, ...args: string[]): Buffer {
  const r = tryGit(dir, ...args);
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr?.toString().trim() || r.error?.message}`);
  return r.stdout;
}

/** The commit `to` names in a clone, and its tag when it has one. A version also matches its tag with a "v" before it. */
export function resolveTarget(clone: string, to: string): { commit: string, tag: string | null } {
  const sha = (rev: string) => { const r = tryGit(clone, "rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`); return r.status === 0 ? r.stdout.toString().trim() : null; };
  for (const tag of [to, `v${to}`]) { const commit = sha(`refs/tags/${tag}`); if (commit) return { commit, tag }; }
  const commit = /^[0-9a-f]{7,40}$/.test(to) ? sha(to) : null; // not a branch: it names another commit tomorrow
  if (!commit) throw new Error(`no tag or commit "${to}" in the plugin's repo`);
  return { commit, tag: git(clone, "tag", "--points-at", commit).toString().split("\n")[0] || null };
}

/** What a person or agent reading the text could miss, one line each: characters that don't show, and very long lines. */
export function hardToSee(text: string): string[] {
  return text.split("\n").flatMap((line, i) => {
    // zero-width and direction-changing characters can make code read differently from how it runs
    const hidden = line.match(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g);
    return [
      ...hidden ? [`line ${i + 1}: invisible characters ${[...new Set(hidden)].map((c) => `U+${c.charCodeAt(0).toString(16).toUpperCase()}`).join(" ")}`] : [],
      ...line.length > 1000 ? [`line ${i + 1}: ${line.length} characters long`] : [],
    ];
  });
}

/** Install the files of a review folder, if they are still what was reviewed and `reviewed` names their commit. */
export function installReviewed({ review, reviewed, pinsFile, pluginsDir }: { review: string, reviewed: string } & Place): { id: string, pin: Pin } {
  const { id, pin } = JSON.parse(fs.readFileSync(path.join(review, "review.json"), "utf8")) as { id: string, pin: Pin };
  if (reviewed !== pin.commit) throw new Error(`--reviewed ${reviewed} is not the commit in that folder, ${pin.commit}`);
  const problems = pinProblems(path.join(review, "new"), pin);
  if (problems.length) throw new Error(`the files changed since they were gathered:\n${problems.join("\n")}`);
  const files = Object.fromEntries(Object.keys(pin.files).map((f) => [f, fs.readFileSync(path.join(review, "new", f))]));
  installPinned({ dir: path.join(pluginsDir, id), pinsFile, id, source: pin, files });
  return { id, pin };
}

/** null when there is no such file. */
async function download(url: string): Promise<Buffer | null> {
  let r = await fetch(url);
  for (let tries = 1; r.status >= 500 && tries < 4; tries++) { await new Promise((go) => setTimeout(go, tries * 1000)); r = await fetch(url); }
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
async function latestRelease(slug: string): Promise<string> {
  const data = await download(`https://api.github.com/repos/${slug}/releases/latest`); // leaves out drafts and prereleases
  if (!data) throw new Error(`${slug} has no release: name a commit with --to`);
  return JSON.parse(data.toString()).tag_name;
}

/** Gather everything to read about an upgrade into a new folder, and say what is there. */
async function gather(id: string, at: Place, to?: string, newRepo?: string): Promise<void> {
  if (!/^[\w-]+$/.test(id)) throw new Error(`"${id}" is not a plugin id`); // it becomes a folder name
  const pins = fs.existsSync(at.pinsFile) ? readPins(at.pinsFile) : {}, listed = Object.hasOwn(pins, id) ? pins[id] : null;
  const old = listed && isPin(listed) ? listed : null, repo = newRepo ?? old?.repo;
  if (!repo) throw new Error(`${id} has no pin in ${at.pinsFile}: give its repo with --repo`);
  const slug = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repo)?.[1];
  if (!slug) throw new Error(`${repo} is not https://github.com/<owner>/<repo>`);
  if (slug.toLowerCase() === "jasonjckn/pks-app") throw new Error("a plugin of this repo: use scripts/install-plugin.mts");

  const review = fs.mkdtempSync(path.join(os.tmpdir(), `upgrade-${id}-`)), clone = path.join(review, "source.git");
  const [oldDir, newDir] = ["old", "new"].map((d) => path.join(review, d));
  fs.mkdirSync(oldDir); fs.mkdirSync(newDir);
  git(review, "clone", "--quiet", "--bare", repo, clone);
  const { commit, tag } = resolveTarget(clone, to ?? await latestRelease(slug));
  if (old?.commit === commit) { fs.rmSync(review, { recursive: true }); console.log(`${id} is already pinned to ${commit}${tag ? ` (${tag})` : ""}`); return; }

  if (old) {
    const dir = path.join(at.pluginsDir, id), problems = pinProblems(dir, old);
    if (problems.length) throw new Error(`the installed ${id} is not what its pin says, so there is nothing sound to compare with:\n${problems.join("\n")}`);
    for (const f of Object.keys(old.files)) fs.copyFileSync(path.join(dir, f), path.join(oldDir, f));
  }

  // The plugin is what its author committed, when they commit the build: a commit can't be swapped, a release file can.
  const committed = (f: string) => { const r = tryGit(clone, "show", `${commit}:${f}`); return r.status === 0 ? r.stdout : null; };
  const released = (f: string) => tag ? download(`${repo}/releases/download/${encodeURIComponent(tag)}/${f}`) : Promise.resolve(null);
  const inRepo = !!committed("main.js"), warnings: string[] = [], unseen: string[] = [];
  const pin: Pin = { repo, commit, from: inRepo ? `https://raw.githubusercontent.com/${slug}/${commit}` : `${repo}/releases/download/${tag}`, files: {} };
  for (const f of FILES) {
    const theirs = await released(f), data = inRepo ? committed(f) : theirs;
    if (inRepo && theirs && !(data && theirs.equals(data))) warnings.push(`the release's ${f} differs from the one committed at ${commit}`);
    if (!data) { if (f !== "styles.css") throw new Error(`${id} ${tag ?? commit} has no ${f}, neither committed nor in a release`); continue; }
    fs.writeFileSync(path.join(newDir, f), data);
    pin.files[f] = sha256(path.join(newDir, f));
    unseen.push(...hardToSee(data.toString()).map((w) => `${f} ${w}`));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(newDir, "manifest.json"), "utf8"));
  if (manifest.id !== id) throw new Error(`its manifest.json says it is "${manifest.id}", not ${id}`);
  if (tag && manifest.version !== tag.replace(/^v/, "")) warnings.push(`manifest.json says version ${manifest.version}, the tag is ${tag}`);
  if (!inRepo) warnings.push("main.js is not in the repo, only in the release: nothing shows that it was built from this source");
  const known = !!old && tryGit(clone, "cat-file", "-e", `${old.commit}^{commit}`).status === 0;
  const follows = known && tryGit(clone, "merge-base", "--is-ancestor", old.commit, commit).status === 0;
  if (old && !follows) warnings.push(`the pinned ${old.commit} is ${known ? "not in the history of the new commit (older, or another branch?)" : "not in this repo (a fork, or rewritten history?)"}`);

  warnings.push(...unseen); // last: a minified file has many, and the list is cut

  // --text: a file with a NUL byte in it would otherwise be shown as "Binary files differ"
  const diff = spawnSync("git", ["diff", "--no-index", "--text", "old", "new"], { cwd: review, maxBuffer: 1 << 28 }).stdout;
  fs.writeFileSync(path.join(review, "files.diff"), diff);
  fs.writeFileSync(path.join(review, "review.json"), JSON.stringify({ id, pin }, null, 2) + "\n");

  const lines = diff.toString().split("\n"), count = (sign: string) => lines.filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3))).length;
  console.log([
    `${id}: ${old ? `${old.commit} -> ` : "new, "}${commit} (${tag ?? "no tag"}, version ${manifest.version}, ${git(clone, "log", "-1", "--format=%cs", commit).toString().trim()})`,
    "", "gathered:",
    `  ${path.join(review, "files.diff")}   what Obsidian would load, against what it loads now: ${count("+")} lines added, ${count("-")} removed`,
    `  ${newDir}   the new files whole`,
    `  ${clone}   the repo, to read the source and history with git`,
    "", known ? "commits since the pinned one:" : "last commits:",
    git(clone, "log", "--date=short", "--format=  %h %ad %an: %s", ...known ? [`${old.commit}..${commit}`] : ["-20", commit]).toString().trimEnd(),
    ...warnings.length ? ["", "look at these first:", ...warnings.slice(0, 40).map((w) => `  ${w}`), ...warnings.length > 40 ? [`  and ${warnings.length - 40} more`] : []] : [],
    "", "nothing installed. After the audit and the user's yes:",
    `  node scripts/upgrade-plugin.mts --install '${review}' --reviewed ${commit}   (and --vault <dir> for a vault)`,
  ].join("\n"));
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  let a: { plugin?: string, to?: string, vault?: string, repo?: string, install?: string, reviewed?: string } = {};
  try { a = parseArgs({ options: { plugin: text, to: text, vault: text, repo: text, install: text, reviewed: text } }).values; }
  catch (e) { console.error((e as Error).message); }
  const gathering = a.plugin && !a.install && !a.reviewed, installing = a.install && a.reviewed && !a.plugin && !a.to && !a.repo;
  if (!gathering && !installing) { console.error(USAGE); process.exit(2); }
  try {
    if (a.vault !== undefined && !fs.existsSync(path.join(a.vault, ".obsidian"))) throw new Error(`${a.vault} is not a vault: it has no .obsidian folder`);
    const at = place(a.vault === undefined ? undefined : path.resolve(a.vault));
    if (installing) {
      const { id, pin } = installReviewed({ review: path.resolve(a.install!), reviewed: a.reviewed!, ...at });
      console.log(`installed ${id} ${pin.commit} and pinned it in ${at.pinsFile}`);
    } else await gather(a.plugin!, at, a.to, a.repo);
  } catch (e) { console.error(`nothing installed: ${(e as Error).message}`); process.exitCode = 1; }
}
