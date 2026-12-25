/* Check a PKS vault: every parent: link resolves, Home is the only root, no two pages share a name
 * or alias, [[links]] name pages exactly (links to pages not made yet are allowed), and (when the vault's CLAUDE.md has a ## Routing table) that the
 * table and the vault's sections and .claude/skills match. Uses the plugin's own helpers from the
 * vault's installed main.js (what the phone runs), or --plugin FILE.
 * When the vault has a `.synthesis/` folder, also that every page `--synthesis-min` notes (default 2)
 * link to has a synthesis there, as does every `--synthesis-types` page (default `topic`) that any note
 * links to, and that each is current (same notes, same linking bullets).
 * When it has a `.synthesis/_index.md` (a catalog an agent reads first), also that it lists every page once.
 *   node scripts/check-vault.mts <vault> [--plugin main.js] [--synthesis-min N] [--synthesis-ignore "Filed by Claude"] [--synthesis-types topic]
 * Frontmatter is read with a real YAML parser (the `yaml` package), so a page whose frontmatter
 * Obsidian can't read (bad YAML, a duplicate key, an unquoted [[link]]) fails instead of passing.
 * When the vault has `.obsidian/plugin-pins.json` (scripts/plugin-pins.mts), also that every enabled
 * plugin has an entry there and each pinned plugin's files match their SHA-256.
 * Node's built-in test runner; exit 1 on any failure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { builtinModules } from "node:module";
import { noteFiles } from "../reminders/reminders.mts";
import { readNotes, loadCore } from "./plugin-core.mts";
import { readPins, isPin, pinProblems } from "./plugin-pins.mts";
import { parseDocument } from "yaml";

/** The part of the plugin's `_core` these tests use (the full types are in pks-app's plugin/src/main.ts). */
type PageInfo = { path: string, name: string, type: string, parents: string[], aliases: string[] };
type Core = {
  parseLinkValues(v: unknown): string[];
  aliasList(a: unknown): string[];
  buildGraph(pages: PageInfo[]): { roots: string[], byPath: Map<string, PageInfo>, children: Map<string, string[]> };
  findCollisions(pages: PageInfo[]): { key: string, names: string[] }[];
  taskDue(text: string): { date: string, time: string, text: string } | null;
  synthesisLinkIndex?(notes: { path: string, name: string, text: string }[], opts: { min: number, ignoreHeadings: string[] }): Map<string, { all: string[], counted: number }>;
  synthesisProblems?(notes: { path: string, name: string, text: string }[], pages: Set<string>, files: Map<string, string>, opts: { min: number, ignoreHeadings: string[] }): string[];
};

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const vaultArg = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--plugin");
if (!vaultArg) { console.error("usage: node scripts/check-vault.mts <vault> [--plugin main.js]"); process.exit(2); }
const vault = path.resolve(vaultArg);
/* the plugin's pure helpers: the vault's installed copy (what the phone runs) unless --plugin */
const core = loadCore(vault, opt("--plugin")) as unknown as Core; // typed loosely: an older installed plugin may lack newer helpers

/** Vault-relative paths of every page: the notes the reminders scan (the plugin's isNote rule) minus daily notes. */
const pages = noteFiles(vault).filter((p) => !p.startsWith("Daily/"));
const byName = new Map(pages.map(p => [path.basename(p, ".md"), p]));

/** A page's frontmatter as YAML: its data ({} without one) and what's wrong with it. A `[[link]]`
 * left unquoted is YAML for a list in a list, which Obsidian doesn't read as a link either. */
function frontmatter(p: string): { data: Record<string, unknown>, problems: string[] } {
  const txt = fs.readFileSync(path.join(vault, p), "utf8");
  const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(txt);
  if (!fm || !fm[1]) return { data: {}, problems: [] };
  const doc = parseDocument(fm[1], { prettyErrors: false });
  const problems = doc.errors.map((e) => `${p}: frontmatter: ${e.message.split("\n")[0]}`);
  const data = doc.toJS() ?? {};
  if (typeof data !== "object" || Array.isArray(data)) return { data: {}, problems: [...problems, `${p}: frontmatter is not a list of key: value lines`] };
  for (const [k, v] of Object.entries(data)) {
    if ((Array.isArray(v) ? v : [v]).some((x) => Array.isArray(x))) problems.push(`${p}: frontmatter ${k}: an unquoted [[link]]; write it as "[[…]]"`);
  }
  return { data, problems };
}
const fms = new Map(pages.map((p) => [p, frontmatter(p)]));

/** Frontmatter of every page, parents resolved to paths; throws on a parent that names no page. */
function readPages() {
  return pages.map(p => {
    const fm = fms.get(p)!.data; // fms has every page
    const type = typeof fm.type === "string" ? fm.type : "";
    const parents = core.parseLinkValues(fm.parent).map((n: string) => { const q = byName.get(n); if (!q) throw new Error(`${p}: unresolved parent ${n}`); return q; });
    const aliases = core.aliasList(fm.aliases ?? fm.alias);
    return (({ path: p, name: path.basename(p, ".md"), type, parents, aliases }) as PageInfo);
  });
}

/** CLAUDE.md's Routing: the `§` sections and `pks-` skills it names (table "Follow" column plus the
 * "Every request" line), and the sections and skills that exist (`skillDirs`: names of `.claude/skills/*`). */
function routing(md: string, skillDirs: string[]): { named: { sections: string[], skills: string[] }, sections: string[], skills: string[] } {
  const sections = [...md.matchAll(/^## (.+)$/gm)].map(m => m[1].trim());
  const body = (md.split(/^## Routing$/m)[1] || "").split(/^## /m)[0];
  const follow = [
    ...[...body.matchAll(/^Every request: (.+)$/gm)].map(m => m[1]),
    ...body.split("\n").filter(l => /^\|/.test(l) && !/^\|[-| ]+\|$/.test(l)).slice(1).map(l => l.split("|")[3] || ""),
  ].join(" · ");
  const parts = follow.split("·").map(s => s.trim());
  return {
    named: {
      sections: parts.filter(p => p.startsWith("§ ")).map(p => p.slice(2).trim()),
      skills: parts.map(p => p.replace(/\s*\(.*\)$/, "")).filter(p => /^pks-[a-z0-9-]+$/.test(p)),
    },
    sections, skills: skillDirs,
  };
}
/** A `§ X` reference names heading `X` itself or `X (qualifier)`. */
const namesSection = (ref: string, h: string) => h === ref || h.startsWith(ref + " (");

const claudeMd = path.join(vault, "CLAUDE.md");
const hasRouting = fs.existsSync(claudeMd) && /^## Routing$/m.test(fs.readFileSync(claudeMd, "utf8"));
test("routing: every § and skill the table names exists; every section and skill is routed; skills are pks-…", { skip: !hasRouting && "no ## Routing in CLAUDE.md" }, () => {
  const md = fs.readFileSync(claudeMd, "utf8");
  const skillsDir = path.join(vault, ".claude/skills");
  const dirs = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter(d => fs.statSync(path.join(skillsDir, d)).isDirectory()) : [];
  const r = routing(md, dirs);
  assert.ok(r.named.sections.length > 5 && r.named.skills.length > 0, "Routing table parsed");
  for (const ref of r.named.sections) assert.ok(r.sections.some(h => namesSection(ref, h)), `Routing names § ${ref}, but CLAUDE.md has no such section`);
  for (const s of r.named.skills) assert.ok(dirs.includes(s), `Routing names ${s}, but .claude/skills/${s}/ is missing`);
  // Routing itself is the table; every other section must be reachable from it
  for (const h of r.sections.filter(h => h !== "Routing")) assert.ok(r.named.sections.some(ref => namesSection(ref, h)), `section "## ${h}" is not named in Routing`);
  for (const d of dirs) {
    assert.match(d, /^pks-[a-z0-9-]+$/, `skill ${d} must be named pks-…`);
    assert.ok(r.named.skills.includes(d), `skill ${d} is not named in Routing`);
    const sk = fs.readFileSync(path.join(skillsDir, d, "SKILL.md"), "utf8");
    assert.match(sk, new RegExp(`^---\\nname: ${d}\\ndescription: \\S`), `${d}/SKILL.md frontmatter: name ${d}, then a description`);
  }
  // guard: the rule for making skills lives in pks-routing-change, so CLAUDE.md must keep pointing to it
  if (dirs.includes("pks-routing-change")) assert.ok(/follow `pks-routing-change`/.test(md.split(/^## /m)[0]), "CLAUDE.md's intro must say to follow `pks-routing-change` when changing Routing or skills");
});
test("routing parser: rows, Every request line, qualified headings", () => {
  const md = "## Routing\nEvery request: § Sync\n\n| R | L | Follow | D |\n|---|---|---|---|\n| a | b | § Attachments · pks-x (with a file) | d |\n| e | f | this table | g |\n## Attachments (photos)\n## Sync\n";
  const r = routing(md, ["pks-x"]);
  assert.deepStrictEqual(r.named, { sections: ["Sync", "Attachments"], skills: ["pks-x"] });
  assert.ok(namesSection("Attachments", "Attachments (photos)") && !namesSection("Attach", "Attachments (photos)"));
});

test("vault: every page's frontmatter is YAML that Obsidian reads", () => {
  assert.deepStrictEqual([...fms.values()].flatMap((f) => f.problems), []);
});

test("vault: every parent: link names an existing page", () => {
  assert.doesNotThrow(readPages);
});

test("vault: Home is the only root", () => {
  const g = core.buildGraph(readPages());
  const lines: string[] = [];
  const print = (p: string, d: number) => { lines.push("  ".repeat(d) + g.byPath.get(p).name); for (const c of g.children.get(p) || []) print(c, d + 1); };
  g.roots.forEach((r: string) => print(r, 0));
  console.log("\nVault tree:\n" + lines.join("\n"));
  assert.deepStrictEqual(g.roots.map((r: string) => g.byPath.get(r).name), ["Home"]);
});

test("vault: no two pages share a name or alias (qualified siblings may share the plain alias)", () => {
  const info = readPages();
  const clashes = core.findCollisions(info).map((c: { key: string, names: string[] }) => `"${c.key}": ${c.names.join(" / ")}`);
  assert.deepStrictEqual(clashes, [], "name/alias collisions — qualify them, e.g. Mercury (bank) / Mercury (planet)");
});

/* A [[link]] to a page that doesn't exist yet is fine: Obsidian keeps it as a link-only idea and
 * creates the page (with the new-page wizard) when it's tapped. What fails is a link that misses a
 * page it was meant for (same name in another case, or a page's alias, which Obsidian doesn't
 * resolve) and an attachment link whose file is missing. */
test("vault: [[links]] name pages exactly (link-only ideas allowed) and attachments exist", () => {
  const bad: string[] = [];
  const near = new Map<string, string>();
  for (const pg of readPages()) for (const n of [pg.name, ...core.aliasList(pg.aliases)]) near.set(n.toLowerCase(), pg.name);
  const daily = path.join(vault, "Daily");
  for (const p of [...pages, ...(fs.existsSync(daily) ? fs.readdirSync(daily).map(f => "Daily/" + f) : [])]) {
    const txt = fs.readFileSync(path.join(vault, p), "utf8");
    for (const m of txt.matchAll(/\[\[([^\]|#]+)/g)) {
      const target = m[1].trim();
      if (/\.(?!md$)\w+$/.test(target)) { if (!fs.existsSync(path.join(vault, "_attachments", target))) bad.push(`${p} -> ${target} (missing attachment)`); continue; }
      if (byName.has(target)) continue;
      const page = near.get(target.toLowerCase());
      if (page) bad.push(`${p} -> ${target} (link [[${page}]] instead)`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

/* Source pages (`type: source`, one per imported input) are named `<Author> – <Title> (<YYYY-MM-DD>)`
 * so they can be found with a regex: the author exactly as the `author:` page (or plain value), one
 * spaced en dash, a title with no en dash or parentheses, and the day of `date:` (when the source was
 * created; it may carry a time) in parentheses. */
const SOURCE_NAME = /^(.+?) – ([^–()]+) \((\d{4}-\d{2}-\d{2})\)$/;
test("vault: source pages are named <Author> – <Title> (<date>) from their author: and date:", () => {
  const bad: string[] = [];
  for (const p of pages) {
    const fm = fms.get(p)!.data; // fms has every page
    if (fm.type !== "source") continue;
    const field = (k: string) => (fm[k] == null ? "" : fm[k] instanceof Date ? (fm[k] as Date).toISOString() : String(fm[k])).trim();
    const author = field("author").replace(/^\[\[([^\]|#]+).*\]\]$/, "$1").trim(), date = field("date");
    const name = path.basename(p, ".md"), m = SOURCE_NAME.exec(name);
    if (!m) bad.push(`${p}: name must be "<Author> – <Title> (<YYYY-MM-DD>)"`);
    else if (m[1] !== author || m[3] !== date.slice(0, 10)) bad.push(`${p}: name says ${m[1]} / ${m[3]}, frontmatter says author ${author || "(none)"} / date ${date || "(none)"}`);
  }
  assert.deepStrictEqual(bad, []);
});

/* Plugins we don't own load on the phone and the Mac from the files committed here; their pins say
 * which files those are, so a changed file (a tapped Update, a tampered copy) fails until audited. */
const pinsPath = path.join(vault, ".obsidian/plugin-pins.json");
test("plugins: every enabled plugin is pinned or ours, and pinned files match", { skip: !fs.existsSync(pinsPath) && "no .obsidian/plugin-pins.json" }, () => {
  const pins = readPins(pinsPath);
  const enabledPath = path.join(vault, ".obsidian/community-plugins.json");
  const enabled: string[] = fs.existsSync(enabledPath) ? JSON.parse(fs.readFileSync(enabledPath, "utf8")) : [];
  const problems = enabled.filter((id) => !pins[id]).map((id) => `${id}: enabled, but not in .obsidian/plugin-pins.json`);
  for (const [id, pin] of Object.entries(pins)) {
    if (isPin(pin)) problems.push(...pinProblems(path.join(vault, ".obsidian/plugins", id), pin).map((p) => `${id}: ${p}`));
  }
  assert.deepEqual(problems, [], "plugin files that don't match their pins (audit the change, then update the pin):\n" + problems.join("\n"));
});

/* Syntheses (plugin §7.14) are kept by an agent, so a check, not memory, says when one is due:
 * a page that enough notes link to needs one, and one must be rewritten when a note linking to its
 * page comes, goes, or changes its linking bullets (fingerprints in `inputs`; write them with
 * scripts/synthesis-inputs.mts). Same helpers as the plugin's panel. */
const synthDir = path.join(vault, ".synthesis");
test("vault: pages linked from enough notes have a synthesis, and every synthesis is current", { skip: !fs.existsSync(synthDir) && "no .synthesis/ folder" }, () => {
  assert.ok(core.synthesisProblems, "the plugin is older than 0.15.0 (no synthesisProblems); update it or pass --plugin");
  const files = new Map(fs.readdirSync(synthDir).filter(f => f.endsWith(".md") && !f.startsWith("_"))
    .map(f => [f.slice(0, -3), fs.readFileSync(path.join(synthDir, f), "utf8")] as [string, string]));
  const min = Number(opt("--synthesis-min") ?? 2);
  const ignore = opt("--synthesis-ignore") ?? "Filed by Claude";
  assert.deepStrictEqual(core.synthesisProblems!(readNotes(vault), new Set(byName.keys()), files, { min, ignoreHeadings: [ignore] }), []);
});

/* A topic page (a subject an import is mainly about) is made to hold a synthesis, so it needs one
 * as soon as one note links to it, not only once the --synthesis-min notes do. */
test("vault: topic pages that notes link to have a synthesis", { skip: !fs.existsSync(synthDir) && "no .synthesis/ folder" }, () => {
  assert.ok(core.synthesisLinkIndex, "the plugin is older than 0.15.0 (no synthesisLinkIndex); update it or pass --plugin");
  const types = (opt("--synthesis-types") ?? "topic").split(",").map(t => t.trim());
  const idx = core.synthesisLinkIndex!(readNotes(vault), { min: 0, ignoreHeadings: [opt("--synthesis-ignore") ?? "Filed by Claude"] });
  const missing = readPages().filter(p => types.includes(p.type) && (idx.get(p.name)?.counted || 0) > 0 && !fs.existsSync(path.join(synthDir, p.name + ".md")))
    .map(p => `${p.name}: a ${p.type} page notes link to, with no synthesis`);
  assert.deepStrictEqual(missing, []);
});

/* The index is read to find pages, so a page it leaves out is one a question can miss. A line is
 * `- [[Page]] · what it is`; which heading it sits under is up to the vault. */
const indexPath = path.join(synthDir, "_index.md");
test("vault: .synthesis/_index.md lists every page once, with a summary", { skip: !fs.existsSync(indexPath) && "no .synthesis/_index.md" }, () => {
  const lines = [...fs.readFileSync(indexPath, "utf8").matchAll(/^\s*- \[\[([^\]|#]+)\]\](.*)$/gm)].map((m) => ({ name: m[1].trim(), rest: m[2] }));
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.name, (count.get(l.name) ?? 0) + 1);
  assert.deepStrictEqual([
    ...[...byName.keys()].filter((n) => !count.has(n)).map((n) => `${n}: not in the index; add its line`),
    ...[...count].filter(([n]) => !byName.has(n)).map(([n]) => `${n}: in the index, but no such page`),
    ...[...count].filter(([, c]) => c > 1).map(([n, c]) => `${n}: in the index ${c} times`),
    ...lines.filter((l) => !/^ · \S/.test(l.rest)).map((l) => `${l.name}: no " · summary" on its line`),
  ], []);
});

// Phone and Mac load the same committed plugins and settings, so a plugin that can't run on mobile
// breaks the phone silently: Obsidian just skips it there.
const pluginsDir = path.join(vault, ".obsidian/plugins");
const enabledFile = path.join(vault, ".obsidian/community-plugins.json");
const nodeModules = new Set([...builtinModules, "electron"]);
test("plugins: every enabled plugin is committed and runs on mobile", { skip: !fs.existsSync(enabledFile) && "no community-plugins.json" }, () => {
  const problems: string[] = [];
  for (const id of JSON.parse(fs.readFileSync(enabledFile, "utf8")) as string[]) {
    const dir = path.join(pluginsDir, id);
    if (!fs.existsSync(path.join(dir, "main.js")) || !fs.existsSync(path.join(dir, "manifest.json"))) { problems.push(`${id}: enabled but its main.js/manifest.json isn't in the vault`); continue; }
    if (JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).isDesktopOnly === true) problems.push(`${id}: manifest says isDesktopOnly`);
    const js = fs.readFileSync(path.join(dir, "main.js"), "utf8");
    // a Node/Electron module is fine only behind a Platform.isDesktop / isMobile check, as BRAT does for "os"
    for (const m of js.matchAll(/require\(\s*["']((?:node:)?[\w/.-]+)["']\s*\)/g)) {
      if (!nodeModules.has(m[1].replace(/^node:/, ""))) continue;
      if (/is(Desktop|Mobile)/.test(js.slice(Math.max(0, m.index - 80), m.index))) continue;
      problems.push(`${id}: require("${m[1]}") without a Platform.isDesktop check`);
    }
  }
  assert.deepEqual(problems, [], "plugins that wouldn't run on the phone:\n" + problems.join("\n"));
});
