/* Reading a vault from Node, for the scripts that judge one (check-vault, build-index,
 * synthesis-inputs). The rules themselves are the plugin's: plugin/src/core.ts. */
import path from "node:path";
import fs from "node:fs";
import { parseDocument } from "yaml";
import { noteFiles } from "../reminders/reminders.mts";

/** Every note (pages and daily notes) with its name and text, as synthesis checks read them. */
export function readNotes(vault: string): { path: string, name: string, text: string }[] {
  return noteFiles(vault).map((p) => ({ path: p, name: path.basename(p, ".md"), text: fs.readFileSync(path.join(vault, p), "utf8") }));
}

/** Vault-relative paths of every page: the notes minus the daily notes. */
export const pagePaths = (vault: string): string[] => noteFiles(vault).filter((p) => !p.startsWith("Daily/"));

/** A note's frontmatter as YAML: its data ({} without one) and what's wrong with it. Read with a
 * real YAML parser, so frontmatter Obsidian can't read (bad YAML, a duplicate key) is a problem,
 * not a pass. A `[[link]]` left unquoted is YAML for a list in a list, which Obsidian doesn't read
 * as a link either. */
export function frontmatter(vault: string, p: string): { data: Record<string, unknown>, problems: string[] } {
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
