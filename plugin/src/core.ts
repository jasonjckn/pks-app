/* PKS Hierarchy's pure rules: no Obsidian, no DOM, no Node. The plugin bundles this file; the
 * vault scripts (check-vault, build-index, synthesis-inputs) and the reminders import it directly,
 * so a vault is judged by the same code on the phone, in a check and in the reminders run.
 * Erasable TypeScript only (Node runs it as it is). Unit-tested in test/unit.mts and
 * test/properties.mts.
 *   2.1 graph/dates/options · 2.2 daily stream · 2.3 tasks · 2.4 name collisions ·
 *   2.5 shortcuts + all pages · 2.6 synthesis files */
/* ---- §2.0 what counts as a note ---- */
/** Top-level folders whose files are never notes. */
export const NOTE_SKIP_FOLDERS = ["Templates", "_attachments", "node_modules"];
const NOTE_SKIP_ROOT_FILES = ["CLAUDE.md", "README.md"];
/** Whether the vault-relative path (with / separators) is a note: a markdown file outside hidden
 * folders, the folders above and the two root files. Pages are the notes that aren't daily notes. */
export function isNotePath(p: string): boolean {
  if (!p.endsWith(".md")) return false;
  const parts = p.split("/");
  if (parts.some((s) => s.startsWith("."))) return false;
  return parts.length === 1 ? !NOTE_SKIP_ROOT_FILES.includes(p) : !NOTE_SKIP_FOLDERS.includes(parts[0]);
}

/* ---- §2.1 hierarchy graph, dates, options ---- */
/** anything with a name, for collision checks */
export type NameEntry = { path: string, name: string, aliases: string[] };
export type PageInfo = NameEntry & { type: string, parents: string[], starred?: boolean, mtime?: number, frontmatter?: Record<string, any> };
/** what the hierarchy graph needs of a page */
export type GraphNode = Pick<PageInfo, "path" | "name" | "type" | "parents" | "starred">;
/** sig changes when anything drawn changes */
export type Graph<T extends GraphNode = GraphNode> = { byPath: Map<string, T>, children: Map<string, string[]>, roots: string[], sig: string };
/** one dated frontmatter key, for Due soon */
export type DueEntry = { date: string, key: string, path: string, name: string, inDays: number };
/** a task's due date and time; text = the task without its due part */
export type TaskDue = { date: string, time: string, text: string };
/** frontmatter keys whose date value counts as a deadline (pks-due blocks) */
export const DATE_KEY = /(deadline|due|hearing)/i;
/* Backlinks panel (core + Roam Backlinks): a match whose text is a `parent:` property line is
 * hierarchy, not a mention — the breadcrumb/children UI already shows it. */
export function isParentMatch(text: string | null | undefined): boolean { return /^\s*parent(\.\d+)?:\s/.test(text || ""); }

/** frontmatter link value(s) (`[[A|alias]]`, `B`, a list) -> page names */
export function parseLinkValues(value: unknown): string[] {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (let v of list) {
    if (typeof v !== "string") continue;
    v = v.trim();
    if (!v) continue;
    const m = v.match(/^\[\[([^\]]+)\]\]$/);
    let inner = m ? m[1] : v;
    inner = inner.split("|")[0].split("#")[0].trim();
    if (inner) out.push(inner);
  }
  return out;
}

/* pages: [{path, name, type, parents:[path]}]  ->  {byPath, children: Map, roots: [path], sig}
 * sig changes exactly when something the Tree or breadcrumbs draw changes (pages, names,
 * parents, type ordering, stars), so views can skip redrawing when it is the same. */
export function buildGraph<T extends GraphNode>(pages: T[]): Graph<T> {
  const byPath = new Map(pages.map((p) => [p.path, p]));
  const children: Map<string, string[]> = new Map();
  const roots: string[] = [];
  for (const p of pages) {
    const valid = p.parents.filter((q) => q !== p.path && byPath.has(q));
    if (!valid.length) roots.push(p.path);
    for (const q of valid) {
      let kids = children.get(q);
      if (!kids) children.set(q, (kids = []));
      kids.push(p.path);
    }
  }
  const sortKey = (path: string) => {
    const p = byPath.get(path)!; // every path sorted here came from byPath
    return (p.type === "hub" ? "0" : "1") + p.name.toLowerCase();
  };
  for (const list of children.values()) list.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  roots.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const sig = JSON.stringify([...pages].sort((a, b) => (a.path < b.path ? -1 : 1)).map((p) => [p.path, p.parents, p.type, !!p.starred]));
  return { byPath, children, roots, sig };
}

/* first-parent chain from a root down to path (excluding path); cycle-safe */
export function ancestorChain(path: string, byPath: Graph["byPath"]): string[] {
  const chain: string[] = [];
  const seen = new Set([path]);
  let cur = byPath.get(path);
  while (cur) {
    const next = cur.parents.find((q) => byPath.has(q));
    if (!next || seen.has(next)) break;
    seen.add(next);
    chain.unshift(next);
    cur = byPath.get(next);
  }
  return chain;
}

export function descendants(path: string, children: Graph["children"]): Set<string> {
  const out = new Set<string>();
  const stack = [path];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const c of children.get(cur) || []) if (!out.has(c)) { out.add(c); stack.push(c); }
  }
  return out;
}

/** `key: value` lines of a pks-* block -> {key: value} (keys lowercased) */
export function parseOptions(source: string | null | undefined): Record<string, string> {
  const opts: Record<string, string> = {};
  for (const line of (source || "").split("\n")) {
    const m = line.match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (m) opts[m[1].toLowerCase()] = m[2];
  }
  return opts;
}

export function toISODate(v: unknown): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === "string") { const m = v.match(/^(\d{4}-\d{2}-\d{2})/); if (m) return m[1]; }
  return null;
}

export function todayISO(now?: Date): string {
  const d = now || new Date();
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

/** days from ISO date a to ISO date b */
export function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

/* entries: [{path, name, frontmatter}] -> [{date, key, path, name, inDays}] */
export function collectDue(entries: Pick<PageInfo, "path" | "name" | "frontmatter">[], today: string, days: number): DueEntry[] {
  const out: DueEntry[] = [];
  for (const e of entries) {
    const fm = e.frontmatter || {};
    if (String(fm.status || "").toLowerCase() === "done") continue;
    for (const k of Object.keys(fm)) {
      if (!DATE_KEY.test(k)) continue;
      const d = toISODate(fm[k]);
      if (!d) continue;
      const inDays = dayDiff(today, d);
      if (inDays >= -7 && inDays <= days) out.push({ date: d, key: k, path: e.path, name: e.name, inDays });
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  return out;
}

export function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
}

export function randomId() {
  return Math.random().toString(36).slice(2, 8);
}

/* ---- §2.2 daily stream ---- */
export function shortDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1] + " " + d;
}

/* "---\nfm\n---\nbody" -> {fm: "---\nfm\n---\n", body, offset: lines before body} */
export function splitFrontmatter(text: string | null | undefined): { fm: string, body: string, offset: number } {
  const m = (text || "").match(/^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/); // empty frontmatter too
  if (!m) return { fm: "", body: text || "", offset: 0 };
  return { fm: m[0], body: (text || "").slice(m[0].length), offset: m[0].split("\n").length - 1 };
}

/* core-Templates style: {{date}}, {{date:FMT}}, {{time}}, {{time:FMT}}, {{title}}; fmt(f) formats the note's date */
export function fillTemplate(tpl: string | null | undefined, title: string, fmt: (format: string) => string): string {
  return (tpl || "")
    .replace(/{{\s*date\s*(?::\s*([^}]+?))?\s*}}/gi, (_, f) => fmt(f || "YYYY-MM-DD"))
    .replace(/{{\s*time\s*(?::\s*([^}]+?))?\s*}}/gi, (_, f) => fmt(f || "HH:mm"))
    .replace(/{{\s*title\s*}}/gi, title);
}

/* ISO dates of existing daily notes, newest first, never after today; today always first */
export function streamDays(isoDates: (string | null)[], today: string): string[] {
  const set = new Set(isoDates.filter((d): d is string => !!d && d < today));
  return [today, ...[...set].sort().reverse()];
}

/* Roam keeps no empty days: a daily note is "untouched" while its text is still exactly what the
 * template made for that day (`filled`), ignoring trailing whitespace. Any typed character keeps it. */
export function isUntouchedDay(text: string, filled: string) {
  const norm = (s: string) => (s || "").replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
  return norm(text) === norm(filled);
}

/* where to drop the caret when a day opens for editing: end of the first section's text (Journal) */
export function caretOffset(body: string): number {
  const h = body.search(/^#{1,6} /m);
  if (h < 0) return body.replace(/\s+$/, "").length;
  const lineEnd = body.indexOf("\n", h);
  if (lineEnd < 0) return body.length;
  const next = body.slice(lineEnd + 1).search(/^#{1,6} /m);
  const end = next < 0 ? body.length : lineEnd + 1 + next;
  return lineEnd + 1 + body.slice(lineEnd + 1, end).replace(/\n\s*$/, "").length;
}

/* ---- §2.3 inline task edits ---- */
export const TASK_RE = /^(\s*[-*+]\s+\[(.)\]\s?)(.*)$/;
/* the editable text of a task line (everything after "- [ ] "), or null if it isn't a task */
export function taskText(line: string | null | undefined): string | null { const m = TASK_RE.exec(line || ""); return m ? m[3] : null; }
/* same line with new text; indentation, bullet and checkbox state kept; newlines folded to spaces */
export function setTaskText(line: string | null | undefined, text: string): string | null {
  const m = TASK_RE.exec(line || "");
  if (!m) return null;
  const clean = String(text).replace(/\s*\n\s*/g, " ").trim();
  return m[1].replace(/\s?$/, " ") + clean;
}
/* A task's due date: `due: YYYY-MM-DD` with an optional ` HH:MM` (America/Los_Angeles, default 09:00).
 * The reminders (reminders/reminders.mts) call this same function, so a task shown in the app alerts the same way. */
export const TASK_DUE_RE = /(?:^|\s)due:\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2}))?(?=\s|$)/i;
export function taskDue(text: string): TaskDue | null {
  const m = TASK_DUE_RE.exec(text || "");
  if (!m) return null;
  const [y, mo, d] = m[1].split("-").map(Number), dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null; // rejects 2026-02-31, and years before 100
  const h = m[2] == null ? 9 : Number(m[2]), mi = m[3] == null ? 0 : Number(m[3]);
  if (h > 23 || mi > 59) return null;
  const time = `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
  const rest = (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return { date: m[1], time, text: rest };
}
/* where the task now lives: the remembered line if unchanged, else the nearest identical line, else -1 */
export function findTaskLine(lines: string[], idx: number, original: string): number {
  if (lines[idx] === original) return idx;
  let best = -1;
  lines.forEach((l, i) => { if (l === original && (best < 0 || Math.abs(i - idx) < Math.abs(best - idx))) best = i; });
  return best;
}

/* ---- §2.4 name collisions ---- */
export const norm = (s: unknown) => String(s || "").trim().toLowerCase();

export function aliasList(v: unknown): string[] {
  if (v == null) return [];
  return (Array.isArray(v) ? v : [v]).filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim());
}

/* "Mercury (bank)" -> {base: "Mercury", qualifier: "bank"}; unqualified -> qualifier null */
export function splitQualified(name: string): { base: string, qualifier: string | null } {
  const m = String(name).match(/^(.*\S)\s+\(([^()]+)\)$/);
  return m ? { base: m[1], qualifier: m[2] } : { base: String(name), qualifier: null };
}

export function qualifiedName(base: string, qualifier: string | null | undefined): string {
  return qualifier && qualifier.trim() ? `${base} (${qualifier.trim()})` : base;
}

/* pages: [{path, name, aliases:[]}] -> pages whose name or an alias equals name (case-insensitive) */
export function findNameMatches<T extends NameEntry>(name: string, pages: T[], exceptPath?: string): (T & { via: string })[] {
  const k = norm(name);
  const out: (T & { via: string })[] = [];
  for (const p of pages) {
    if (p.path === exceptPath) continue;
    const via = norm(p.name) === k ? "name" : (p.aliases || []).some((a) => norm(a) === k) ? "alias" : null;
    if (via) out.push(Object.assign({}, p, { via }));
  }
  return out;
}

/* Two pages may share an alias only as Wikipedia-style siblings: "Mercury (bank)" and
   "Mercury (planet)" both with alias Mercury, and no page actually named Mercury.
   Returns [{key, names}] for every other shared name/alias. */
export function findCollisions(pages: Pick<NameEntry, "name" | "aliases">[]): { key: string, names: string[] }[] {
  const byKey: Map<string, Pick<NameEntry, "name" | "aliases">[]> = new Map();
  for (const p of pages) {
    const keys = new Set([norm(p.name), ...(p.aliases || []).map(norm)]);
    for (const k of keys) { let l = byKey.get(k); if (!l) byKey.set(k, (l = [])); l.push(p); }
  }
  const out: { key: string, names: string[] }[] = [];
  for (const [k, list] of byKey) {
    if (list.length < 2) continue;
    const siblings = list.every((p) => { const q = splitQualified(p.name); return q.qualifier && norm(q.base) === k; });
    if (!siblings) out.push({ key: k, names: list.map((p) => p.name) });
  }
  return out;
}

/* ---- §2.5 shortcuts + all pages ---- */
/* A page is a shortcut when its frontmatter says `starred: true`. Kept in the note itself so it
   syncs through git and survives renames (Obsidian moves frontmatter with the file). */
export function isStarred(fm: Record<string, any> | null | undefined): boolean {
  const v = fm && fm.starred;
  return v === true || (typeof v === "string" && /^(true|yes)$/i.test(v.trim()));
}

/* starred pages, A–Z */
export function shortcutList<T extends { name: string, starred?: boolean }>(pages: T[]): T[] {
  return pages.filter((p) => p.starred).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
}

/** one search over one string, Obsidian's SearchResult shape: higher score is better; matches are
 * [start, end) ranges to highlight */
export type TextMatch = { score: number, matches: [number, number][] };
/** query -> search of one string (Obsidian's prepareFuzzySearch has this shape) */
export type Matcher = (query: string) => (text: string) => TextMatch | null;
/** where a filtered page matched: its name, or the alias shown beside it */
export type PageHit = { text: string, alias: boolean, matches: [number, number][] };

/** every word of the query appears in the text (any case); used outside Obsidian (tests) */
export const wordMatcher: Matcher = (query) => {
  const words = norm(query).split(/\s+/).filter(Boolean);
  return (text) => {
    const t = text.toLowerCase(), matches: [number, number][] = [];
    for (const w of words) { const i = t.indexOf(w); if (i < 0) return null; matches.push([i, i + w.length]); }
    return { score: 0, matches: matches.sort((a, b) => a[0] - b[0]) };
  };
};

/* All pages: pages whose name or an alias matches the query (`match`: Obsidian's fuzzy search in the
   app), best match first, then newest edit; no query = every page, newest edit first. Each page
   comes with `hit`, what matched (the name wins a tie with an alias), for highlighting.
   pages: [{name, aliases, mtime, unfiled}] */
export function filterPages<T extends { name: string, aliases?: string[], mtime?: number, unfiled?: boolean }>(pages: T[], query: string, unfiledOnly?: boolean, match: Matcher = wordMatcher): (T & { hit: PageHit | null })[] {
  const q = query.trim();
  const search = q ? match(q) : null;
  const out: (T & { hit: PageHit | null, score: number })[] = [];
  for (const p of pages) {
    if (unfiledOnly && !p.unfiled) continue;
    if (!search) { out.push(Object.assign({}, p, { hit: null, score: 0 })); continue; }
    let best: (PageHit & { score: number }) | null = null;
    for (const [text, alias] of [[p.name, false], ...(p.aliases || []).map((a) => [a, true])] as [string, boolean][]) {
      const r = search(text);
      if (r && (!best || r.score > best.score)) best = { text, alias, matches: r.matches, score: r.score };
    }
    if (best) out.push(Object.assign({}, p, { hit: { text: best.text, alias: best.alias, matches: best.matches }, score: best.score }));
  }
  out.sort((a, b) => b.score - a.score || (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));
  return out.map(({ score: _, ...rest }) => rest as unknown as T & { hit: PageHit | null });
}

/* "just now", "5m ago", "3h ago", "yesterday", "4d ago", then a date */
export function relTime(ms: number, now?: number): string {
  const s = Math.max(0, ((now || Date.now()) - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const d = Math.floor(s / 86400);
  if (d === 1) return "yesterday";
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

/* ---- §2.6 synthesis files ----
   A page's synthesis is written by an agent (Claude) into `<synthesisFolder>/<page name>.md` and
   shown read-only at the bottom of the page (§7.14). Its frontmatter says when it was written
   (`updated`) and from which notes: `inputs`, a block list of `"<vault path>#<fingerprint>"`, the
   fingerprint covering only that note's bullets that link to the page (see synthesisFingerprint).
   The body is Markdown. These helpers are shared with pks-app's check-vault and
   synthesis-inputs scripts, so the panel, the check and the agent all agree on what changed. */
export type Synthesis = { updated: string, inputs: string[], hashes: Record<string, string>, body: string };
export function parseSynthesis(text: string): Synthesis {
  const { fm, body } = splitFrontmatter(text);
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");
  let updated = "";
  const inputs: string[] = [], hashes: Record<string, string> = {};
  let inList = false;
  for (const line of fm.split(/\r?\n/)) {
    const key = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (key) { inList = key[1] === "inputs"; if (key[1] === "updated") updated = unquote(key[2]); continue; }
    const item = inList ? /^\s*-\s+(.+)$/.exec(line) : null;
    if (!item) continue;
    const v = unquote(item[1]), h = /^(.*)#([0-9a-f]{8})$/.exec(v); // note names can't contain #
    const p = h ? h[1] : v;
    inputs.push(p);
    if (h) hashes[p] = h[2];
  }
  return { updated, inputs, hashes, body: body.trim() };
}

/** [[link]] targets in a note's body (not frontmatter, embeds or code) with the line index and the
 * `## ` heading each sits under ("" before any). */
export function bodyLinks(text: string): { target: string, heading: string, line: number }[] {
  const lines = splitFrontmatter(text).body.split(/\r?\n/);
  const out: { target: string, heading: string, line: number }[] = [];
  let heading = "", fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return; }
    if (fence) return;
    const h = /^##\s+(.*?)\s*$/.exec(l);
    if (h) { heading = h[1]; return; }
    for (const m of l.matchAll(/(!?)\[\[([^\]|#\n]+)/g)) if (!m[1]) out.push({ target: m[2].trim(), heading, line: i });
  });
  return out;
}

/** The parts of a note that link to `target`: each linking line, and for a list item its children
 * (the lines after it indented deeper, up to a blank line). */
export function linkingBlocks(text: string, target: string): string[] {
  const lines = splitFrontmatter(text).body.split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
  const hits = new Set(bodyLinks(text).filter((l) => l.target === target).map((l) => l.line));
  const indent = (l: string) => (/^\s*/.exec(l) || [""])[0].replace(/\t/g, "    ").length;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!hits.has(i)) continue;
    const block = [lines[i]];
    if (/^\s*([-*+]|\d+[.)])\s/.test(lines[i])) {
      const d = indent(lines[i]);
      while (i + 1 < lines.length && lines[i + 1].trim() && indent(lines[i + 1]) > d) block.push(lines[++i]);
    }
    out.push(block.join("\n"));
  }
  return out;
}

/** 8-hex FNV-1a hash of what a note says about `target` (its linkingBlocks): changes exactly when
 * those bullets change, not when the rest of the note does. */
export function synthesisFingerprint(text: string, target: string): string {
  let h = 0x811c9dc5;
  for (const ch of linkingBlocks(text, target).join("\n\n")) {
    const c = ch.codePointAt(0) || 0;
    for (const b of [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff]) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16).padStart(8, "0");
}

/* What changed since a synthesis was written: notes now linking to the page that it wasn't written
   from (added), notes it was written from that no longer link (removed), and listed notes whose
   linking bullets differ from their recorded fingerprint (changed; `fingerprintOf` gives a note's
   current one, or null when unknown). Any of them means it is out of date. */
export function synthesisDrift(syn: Pick<Synthesis, "inputs" | "hashes">, linking: string[], fingerprintOf: (path: string) => string | null = () => null): { added: string[], removed: string[], changed: string[] } {
  const had = new Set(syn.inputs), now = new Set(linking);
  const changed = syn.inputs.filter((p) => now.has(p) && syn.hashes[p] && (() => { const f = fingerprintOf(p); return f !== null && f !== syn.hashes[p]; })());
  return { added: linking.filter((p) => !had.has(p)), removed: syn.inputs.filter((p) => !now.has(p)), changed };
}

export type SynthNote = { path: string, name: string, text: string };
export type SynthOptions = { min: number, ignoreHeadings: string[] };
/** For each page name: the notes linking to it (`all`, sorted paths) and how many count toward
 * `min` (a note counts when it links outside the ignored headings, e.g. an agent's "Filed by Claude" log). */
export function synthesisLinkIndex(notes: SynthNote[], opts: SynthOptions): Map<string, { all: string[], counted: number }> {
  const idx = new Map<string, { all: string[], counted: number }>();
  for (const n of notes) {
    const seen = new Map<string, boolean>();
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

/** Problems, one line each: a page (or link-only idea) that `min` notes link to and has no synthesis,
 * a synthesis whose page is gone, and one that is out of date (synthesisDrift). `files` maps a
 * synthesis's page name to its file text. */
export function synthesisProblems(notes: SynthNote[], pages: Set<string>, files: Map<string, string>, opts: SynthOptions): string[] {
  const idx = synthesisLinkIndex(notes, opts), byPath = new Map(notes.map((n) => [n.path, n])), out: string[] = [];
  for (const [name, e] of [...idx].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (e.counted < opts.min || files.has(name)) continue;
    out.push(pages.has(name) ? `${name}: ${e.counted} notes link to it but it has no synthesis` : `${name}: ${e.counted} notes link to it; make its page and its synthesis`);
  }
  for (const [name, text] of [...files].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!pages.has(name)) { out.push(`${name}: synthesis for a page that doesn't exist`); continue; }
    const syn = parseSynthesis(text);
    const d = synthesisDrift(syn, idx.get(name)?.all || [], (p) => { const n = byPath.get(p); return n ? synthesisFingerprint(n.text, name) : null; });
    const missing = syn.inputs.filter((p) => !syn.hashes[p]);
    const parts = [...d.added.map((p) => "+ " + p), ...d.removed.map((p) => "− " + p), ...d.changed.map((p) => "~ " + p), ...missing.map((p) => "no fingerprint: " + p)];
    if (parts.length) out.push(`${name}: synthesis out of date (${parts.join(", ")})`);
  }
  return out;
}
