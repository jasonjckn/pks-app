/* Check a PKS vault: every parent: link resolves, Home is the only root, no two pages share a name
 * or alias, [[links]] name pages exactly (links to pages not made yet are allowed), and (when the vault's CLAUDE.md has a ## Routing table) that the
 * table and the vault's sections and .claude/skills match. Uses the plugin's own helpers from the
 * vault's installed main.js (what the phone runs), or --plugin FILE.
 * When the vault has a `.synthesis/` folder, also that every page `--synthesis-min` notes (default 2)
 * link to has a synthesis there, and that each synthesis lists exactly the notes linking now.
 *   node scripts/check-vault.mts <vault> [--plugin main.js] [--synthesis-min N] [--synthesis-ignore "Filed by Claude"]
 * Node's built-in test runner; exit 1 on any failure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { noteFiles } from "../reminders/reminders.mts";
import { synthesisProblems } from "./synthesis.mts";

/** The part of the plugin's `_core` these tests use (the full types are in pks-app's plugin/src/main.ts). */
type PageInfo = { path: string, name: string, type: string, parents: string[], aliases: string[] };
type Core = {
  parseLinkValues(v: unknown): string[];
  aliasList(a: string[]): string[];
  buildGraph(pages: PageInfo[]): { roots: string[], byPath: Map<string, PageInfo>, children: Map<string, string[]> };
  findCollisions(pages: PageInfo[]): { key: string, names: string[] }[];
  taskDue(text: string): { date: string, time: string, text: string } | null;
  parseSynthesis?(text: string): { updated: string, inputs: string[], body: string };
};

const require = createRequire(import.meta.url);

// main.js requires "obsidian", which only exists inside the app: stub what it touches at load time.
const M: any = Module;
const origLoad = M._load;
class Base {}
M._load = function (req: string, ...rest: any[]) {
  if (req === "obsidian") return { Plugin: Base, ItemView: Base, Menu: Base, Modal: Base, FuzzySuggestModal: Base, Notice: Base, MarkdownView: Base, MarkdownRenderer: Base, MarkdownRenderChild: Base, Component: Base, TFile: Base, Platform: {}, moment: () => null, setIcon(){} };
  return origLoad.call(this, req, ...rest);
};
const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const vaultArg = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--plugin");
if (!vaultArg) { console.error("usage: node scripts/check-vault.mts <vault> [--plugin main.js]"); process.exit(2); }
const vault = path.resolve(vaultArg);
/* the plugin's pure helpers: the vault's installed copy (what the phone runs) unless --plugin */
const core: Core = require(path.resolve(opt("--plugin") ?? path.join(vault, ".obsidian/plugins/pks-hierarchy/main.js")))._core;

/** Vault-relative paths of every page: the notes the reminders scan (the plugin's isNote rule) minus daily notes. */
const pages = noteFiles(vault).filter((p) => !p.startsWith("Daily/"));
const byName = new Map(pages.map(p => [path.basename(p, ".md"), p]));

/** Frontmatter of every page, parents resolved to paths; throws on a parent that names no page. */
function readPages() {
  return pages.map(p => {
    const txt = fs.readFileSync(path.join(vault, p), "utf8");
    const fm = (txt.match(/^---\n([\s\S]*?)\n---/) || [, ""])[1];
    const par = (fm.match(/^parent:\s*(.*)$/m) || [, ""])[1].replace(/^"|"$/g, "");
    const type = (fm.match(/^type:\s*(.*)$/m) || [, ""])[1];
    const parents = core.parseLinkValues(par).map((n: string) => { const q = byName.get(n); if (!q) throw new Error(`${p}: unresolved parent ${n}`); return q; });
    let aliases: string[] = [];
    const inline = fm.match(/^aliases?:[ \t]*(\S.*)$/m), block = fm.match(/^aliases?:[ \t]*\n((?:[ \t]+-.*\n?)+)/m);
    if (inline) aliases = inline[1].replace(/^\[|\]$/g, "").split(",");
    else if (block) aliases = block[1].split("\n").map(l => l.replace(/^\s*-\s*/, ""));
    aliases = core.aliasList(aliases.map(a => a.trim().replace(/^["']|["']$/g, "")));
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
    const txt = fs.readFileSync(path.join(vault, p), "utf8");
    const fm = (txt.match(/^---\n([\s\S]*?)\n---/) || [, ""])[1];
    if ((fm.match(/^type:\s*(.*)$/m) || [, ""])[1].trim() !== "source") continue;
    const field = (k: string) => (fm.match(new RegExp(`^${k}:\\s*(.*)$`, "m")) || [, ""])[1].trim().replace(/^["']|["']$/g, "");
    const author = field("author").replace(/^\[\[([^\]|#]+).*\]\]$/, "$1").trim(), date = field("date");
    const name = path.basename(p, ".md"), m = SOURCE_NAME.exec(name);
    if (!m) bad.push(`${p}: name must be "<Author> – <Title> (<YYYY-MM-DD>)"`);
    else if (m[1] !== author || m[3] !== date.slice(0, 10)) bad.push(`${p}: name says ${m[1]} / ${m[3]}, frontmatter says author ${author || "(none)"} / date ${date || "(none)"}`);
  }
  assert.deepStrictEqual(bad, []);
});

/* Syntheses (plugin §7.14) are kept by an agent, so a check, not memory, says when one is due:
 * a page that enough notes link to needs one, and one whose `inputs` no longer match the notes
 * linking to its page must be rewritten. */
const synthDir = path.join(vault, ".synthesis");
test("vault: pages linked from enough notes have a synthesis, and every synthesis is current", { skip: !fs.existsSync(synthDir) && "no .synthesis/ folder" }, () => {
  assert.ok(core.parseSynthesis, "the plugin is older than 0.14.0 (no parseSynthesis); update it or pass --plugin");
  const daily = path.join(vault, "Daily");
  const all = [...pages, ...(fs.existsSync(daily) ? fs.readdirSync(daily).filter(f => f.endsWith(".md")).map(f => "Daily/" + f) : [])];
  const notes = all.map(p => ({ path: p, name: path.basename(p, ".md"), text: fs.readFileSync(path.join(vault, p), "utf8") }));
  const files = fs.readdirSync(synthDir).filter(f => f.endsWith(".md") && !f.startsWith("_"))
    .map(f => ({ name: f.slice(0, -3), inputs: core.parseSynthesis!(fs.readFileSync(path.join(synthDir, f), "utf8")).inputs }));
  const min = Number(opt("--synthesis-min") ?? 2);
  const ignore = opt("--synthesis-ignore") ?? "Filed by Claude";
  assert.deepStrictEqual(synthesisProblems(notes, new Set(byName.keys()), files, { min, ignoreHeadings: [ignore] }), []);
});
