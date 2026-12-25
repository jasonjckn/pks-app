/* Build a vault's index, `.synthesis/_index.md`: every page on one line, in the hierarchy's order,
 * made from the pages themselves, so it can't drift from them. An agent reads it first to find
 * which pages a question is about.
 *   node scripts/build-index.mts <vault>      writes the file, and prints what was wrong
 * A line is `- [[Page]] · summary · also: alias, alias · N notes · date`: the summary is the
 * page's `summary:` frontmatter, the aliases its `aliases:`, and the last two come from the page's
 * synthesis (`.synthesis/<Page>.md`: how many notes it was written from, and when). A page sits
 * under its first parent, indented by its depth. The top page and its childless children share the
 * first section; each of its other children heads a section. Pages without a parent that isn't
 * the top page come last, under Unfiled. check-vault fails when the file isn't what this makes. */
import fs from "node:fs";
import path from "node:path";
import { aliasList, parseLinkValues, parseSynthesis } from "../plugin/src/core.ts";
import { frontmatter, pagePaths } from "./vault.mts";

export type IndexPage = { name: string, parents: string[], aliases: string[], summary: string };
export type IndexSynthesis = { notes: number, updated: string };

const HEAD = `# Index
Every page in the vault, one line each, in the hierarchy's order: page · summary · other names · notes in its synthesis · when that was written.
Made from each page's frontmatter (\`summary:\`, \`aliases:\`, \`parent:\`) by pks-app's scripts/build-index.mts. Don't edit it: change the page, then run the script.
`;
const byNameOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);

/** The index for these pages; `syntheses` by page name. */
export function indexText(pages: IndexPage[], syntheses: Map<string, IndexSynthesis> = new Map()): string {
  const byName = new Map(pages.map((p) => [p.name, p]));
  const kids = new Map<string, string[]>(), tops: string[] = [];
  for (const p of [...pages].sort((a, b) => byNameOrder(a.name, b.name))) {
    const parent = p.parents.find((n) => n !== p.name && byName.has(n));
    if (parent === undefined) tops.push(p.name); else kids.set(parent, [...(kids.get(parent) ?? []), p.name]);
  }
  const line = (name: string, depth: number): string => {
    const p = byName.get(name)!, s = syntheses.get(name); // every name here came from `pages`
    return `${"  ".repeat(depth)}- [[${name}]] · ${p.summary.replace(/\s+/g, " ").trim() || "(no summary)"}`
      + (p.aliases.length ? ` · also: ${p.aliases.join(", ")}` : "")
      + (s ? ` · ${s.notes} note${s.notes === 1 ? "" : "s"} · ${s.updated}` : "");
  };
  const seen = new Set<string>(); // a page whose parents form a loop is reached once, or not at all
  const tree = (name: string, depth: number): string[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return [line(name, depth), ...(kids.get(name) ?? []).flatMap((k) => tree(k, depth + 1))];
  };
  const out: string[] = [];
  const section = (title: string, lines: string[]) => { if (lines.length) out.push("", `## ${title}`, ...lines); };
  const roots = tops.filter((n) => kids.has(n)), loose = tops.filter((n) => !kids.has(n));
  for (const root of roots) {
    const leaves = (kids.get(root) ?? []).filter((k) => !kids.has(k)), branches = (kids.get(root) ?? []).filter((k) => kids.has(k));
    seen.add(root);
    section(root, [line(root, 0), ...leaves.flatMap((k) => tree(k, 0))]);
    for (const b of branches) section(b, tree(b, 0));
  }
  section(roots.length ? "Unfiled" : "Pages", [...loose, ...pages.map((p) => p.name).sort(byNameOrder).filter((n) => !seen.has(n) && !loose.includes(n))].flatMap((n) => tree(n, 0)));
  return HEAD + out.join("\n") + "\n";
}

/** The index of the vault at `vault`, and its problems: pages without a `summary:`. */
export function buildIndex(vault: string): { text: string, problems: string[] } {
  const problems: string[] = [];
  const pages = pagePaths(vault).map((p): IndexPage => {
    const { data } = frontmatter(vault, p), name = path.basename(p, ".md");
    const summary = typeof data.summary === "string" ? data.summary : "";
    if (!summary.trim()) problems.push(`${p}: no summary: in its frontmatter (one line: what someone would look for here)`);
    return { name, parents: parseLinkValues(data.parent), aliases: aliasList(data.aliases ?? data.alias), summary };
  });
  const syntheses = new Map<string, IndexSynthesis>(), dir = path.join(vault, ".synthesis");
  for (const p of pages) {
    const f = path.join(dir, `${p.name}.md`);
    if (!fs.existsSync(f)) continue;
    const s = parseSynthesis(fs.readFileSync(f, "utf8"));
    syntheses.set(p.name, { notes: s.inputs.length, updated: s.updated.slice(0, 10) });
  }
  return { text: indexText(pages, syntheses), problems };
}

if (import.meta.main) {
  const vault = process.argv[2];
  if (!vault) { console.error("usage: node scripts/build-index.mts <vault>"); process.exit(2); }
  const { text, problems } = buildIndex(vault), file = path.join(vault, ".synthesis/_index.md");
  const was = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (was !== text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  console.log(was === text ? "index: already current" : `index: wrote ${file}`);
  for (const p of problems) console.error(p);
  process.exit(problems.length ? 1 : 0);
}
