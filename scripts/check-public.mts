/* Scan this public repo for anything from a private vault, before pushing:
 *   node scripts/check-public.mts <vault> [--range A..B]
 * Builds a denylist from the vault (every page name and alias, except hubs and one-word topic notes, plus the name on the
 * vault's phone commits) and runs scripts/privacy-scan.mts with it. The denylist lives in a temp file
 * for the run only: it is never written into this repo. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scan, mask } from "./privacy-scan.mts";

/** Page names and aliases worth matching (4+ characters). Left out as generic: hubs, and one-word
 * `type: topic` (or older `type: note`) pages (an idea such as "Sleep" or "Caffeine" names a concept, not something
 * private, and would match ordinary code). People, companies, sources etc. are always in. */
export function denylist(vault: string): string[] {
  const terms = new Set<string>();
  const pages = path.join(vault, "Pages");
  for (const f of fs.existsSync(pages) ? fs.readdirSync(pages).filter(f => f.endsWith(".md")) : []) {
    const text = fs.readFileSync(path.join(pages, f), "utf8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const name = f.slice(0, -3);
    if (/^type:\s*hub\b/m.test(fm) || (/^type:\s*(note|topic)\b/m.test(fm) && !/\s/.test(name))) continue;
    terms.add(name);
    const a = /^aliases:\s*\[(.*)\]/m.exec(fm)?.[1];
    if (a) for (const x of a.split(",")) terms.add(x.trim().replace(/^["']|["']$/g, ""));
  }
  try {
    const owner = execFileSync("git", ["-C", vault, "log", "-1", "--format=%an", "--grep=iphone edits"], { encoding: "utf8" }).trim();
    if (owner) terms.add(owner);
  } catch { /* not a git repo */ }
  return [...terms].filter(t => t.length >= 4).sort();
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const vault = args.find(a => !a.startsWith("-"));
  if (!vault) { console.error("usage: node scripts/check-public.mts <vault> [--range A..B]"); process.exit(2); }
  const i = args.indexOf("--range");
  const deny = denylist(path.resolve(vault));
  const found = scan({ deny, range: i >= 0 ? args[i + 1] : undefined });
  for (const f of found) console.log(`${f.file}${f.line ? ":" + f.line : ""}  ${f.rule}  ${mask(f.text)}`);
  if (found.length) { console.error(`check-public: ${found.length} finding(s)`); process.exit(1); }
  console.log(`check-public: clean (with ${deny.length} terms from the vault)`);
}
