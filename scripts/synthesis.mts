/* Which pages need a synthesis, and which syntheses are out of date (see the plugin's §7.14 and a
 * vault's `.synthesis/` folder). Pure functions, used by check-vault and unit-tested.
 *
 * A note "links" a page when its body (not frontmatter, not an embed) has a [[link]] to it: the same
 * rule the plugin uses to mark a synthesis out of date. A page needs a synthesis once `min` notes
 * link to it, not counting links that sit only under an ignored heading (an agent's own log of what
 * it filed, e.g. "Filed by Claude"). */

export type Note = { path: string, name: string, text: string };
export type SynthesisFile = { name: string, inputs: string[] };
export type SynthesisOptions = { min: number, ignoreHeadings: string[] };

/** [[link]] targets in a note's body with the `## ` heading each sits under ("" before any). */
export function bodyLinks(text: string): { target: string, heading: string }[] {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "");
  const out: { target: string, heading: string }[] = [];
  let heading = "", fence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const h = /^##\s+(.*?)\s*$/.exec(line);
    if (h) { heading = h[1]; continue; }
    for (const m of line.matchAll(/(!?)\[\[([^\]|#\n]+)/g)) if (!m[1]) out.push({ target: m[2].trim(), heading });
  }
  return out;
}

/** For each page name: the notes linking to it (`all`, sorted paths) and how many count toward `min`. */
export function linkIndex(notes: Note[], opts: SynthesisOptions): Map<string, { all: string[], counted: number }> {
  const idx = new Map<string, { all: string[], counted: number }>();
  for (const n of notes) {
    const seen = new Map<string, boolean>(); // target -> has a link outside the ignored headings
    for (const l of bodyLinks(n.text)) {
      if (l.target === n.name) continue;
      seen.set(l.target, !!seen.get(l.target) || !opts.ignoreHeadings.includes(l.heading));
    }
    for (const [t, counts] of seen) {
      const e = idx.get(t) || { all: [], counted: 0 };
      e.all.push(n.path);
      if (counts) e.counted++;
      idx.set(t, e);
    }
  }
  for (const e of idx.values()) e.all.sort();
  return idx;
}

/** Problems, one line each: a page (or link-only idea) that needs a synthesis and has none, and a
 * synthesis whose `inputs` differ from the notes that link to its page now, or whose page is gone. */
export function synthesisProblems(notes: Note[], pages: Set<string>, files: SynthesisFile[], opts: SynthesisOptions): string[] {
  const idx = linkIndex(notes, opts), have = new Map(files.map((f) => [f.name, f])), out: string[] = [];
  for (const [name, e] of [...idx].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (e.counted < opts.min || have.has(name)) continue;
    out.push(pages.has(name)
      ? `${name}: ${e.counted} notes link to it but it has no synthesis`
      : `${name}: ${e.counted} notes link to it; make its page and its synthesis`);
  }
  for (const f of files) {
    if (!pages.has(f.name)) { out.push(`${f.name}: synthesis for a page that doesn't exist`); continue; }
    const now = idx.get(f.name)?.all || [], had = new Set(f.inputs), cur = new Set(now);
    const added = now.filter((p) => !had.has(p)), removed = f.inputs.filter((p) => !cur.has(p));
    if (added.length || removed.length) out.push(`${f.name}: synthesis out of date (${[...added.map((p) => "+ " + p), ...removed.map((p) => "− " + p)].join(", ")})`);
  }
  return out;
}
