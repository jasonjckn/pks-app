/* PKS Hierarchy — virtual hierarchy for a flat vault, driven by `parent:` links.
 * TypeScript, bundled by esbuild into dist/main.js (`node scripts/build.mts`). Works in any vault laid out like template/. */
/*
 * Contents (search for the § number to jump):
 *   §1 Constants and settings
 *   §2 Pure helpers, unit-tested: 2.1 graph/dates/options · 2.2 daily stream · 2.3 task edits ·
 *      2.4 name collisions · 2.5 shortcuts + all pages · 2.6 synthesis files
 *   §3 Modals (page picker, text prompt, name-collision prompt)
 *   §4 Tree view: top area (pinned rows, Shortcuts), hierarchy rows, indent guides, long-press
 *   §5 Daily stream view
 *   §6 All pages view
 *   §7 Plugin: 7.1 setup/events/backlinks filter · 7.2 model · 7.3 refresh + live blocks ·
 *      7.4 daily notes · 7.5 shortcuts · 7.6 breadcrumbs · 7.7 tree actions + new pages ·
 *      7.8 name collisions · 7.9 moving pages · 7.10 new-page wizard · 7.11 block refs ·
 *      7.12 code blocks (pks-children, pks-due, pks-tasks) · 7.13 updates sooner (BRAT) ·
 *      7.14 synthesis panel
 *   §8 Exports
 * New code goes in the matching section; a new feature that fits none gets its own § here.
 */
import { App, Platform, Plugin, ItemView, Menu, Modal, FuzzySuggestModal, Notice, MarkdownView, MarkdownRenderer, MarkdownRenderChild, Component, TFile, setIcon, getLinkpath, prepareFuzzySearch, renderMatches, moment as obsidianMoment } from "obsidian";
import type { WorkspaceLeaf, TAbstractFile, MarkdownPostProcessorContext } from "obsidian";
/* obsidian.d.ts types `moment` as the module namespace, which TypeScript won't let you call; it is the moment() function. */
const moment = obsidianMoment as unknown as typeof import("moment");

/* ==================== §1 Constants and settings ==================== */
const VIEW_TYPE = "pks-tree";
const STREAM_TYPE = "pks-stream";
const ALL_TYPE = "pks-all-pages";
const STREAM_PAGE = 7;
/* Empty-day cleanup: first run a while after startup (the phone pulls on opening Obsidian, so a
 * day edited elsewhere arrives before we judge it), then hourly to catch midnight. */
const CLEAN_DELAY_MS = 2 * 60 * 1000;
const CLEAN_EVERY_MS = 60 * 60 * 1000;
/* Today's note is judged when the app is hidden instead (Plugin.onHide), so it never gets committed empty.
 * On return it is reopened only after the app has stayed visible this long, so a quick open-and-leave
 * doesn't recreate an empty file just in time for the next commit. */
const SHOW_DELAY_MS = 3000;
/** BRAT checks for plugin updates only once, 60 s after Obsidian starts (fixed in BRAT); we ask it sooner and on return to the app */
const UPDATE_CHECK_DELAY_MS = 10 * 1000;
const UPDATE_CHECK_EVERY_MS = 5 * 60 * 1000;
/* What counts as a note: any markdown file except these top-level folders and root files.
 * Pages = notes minus the daily-notes folder (read from .obsidian/daily-notes.json). */
const SKIP_FOLDERS = ["Templates", "_attachments", ".trash"];
const SKIP_ROOT_FILES = ["CLAUDE.md", "README.md"];
/** Fallback when .obsidian/daily-notes.json is missing or incomplete. */
const DAILY_DEFAULTS = { folder: "Daily", format: "YYYY-MM-DD", template: "Templates/Daily" };
const DEFAULTS = {
  pagesFolder: "Pages",
  rootName: "Home",
  types: ["note", "topic", "hub", "person", "company", "project", "place", "settlement", "document", "source"],
  expanded: [] as string[],
  /** hidden folder (Obsidian doesn't index dot folders) of synthesis files, one per page: `<folder>/<page name>.md` */
  synthesisFolder: ".synthesis",
};
/** DEFAULTS merged with the plugin's data.json */
type Settings = typeof DEFAULTS & { rootInit?: boolean };
const DATE_KEY = /(deadline|due|hearing)/i;

/* ==================== §2 Pure helpers (no Obsidian calls; unit-tested via _core) ==================== */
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
/* Backlinks panel (core + Roam Backlinks): a match whose text is a `parent:` property line is
 * hierarchy, not a mention — the breadcrumb/children UI already shows it. */
function isParentMatch(text: string | null | undefined): boolean { return /^\s*parent(\.\d+)?:\s/.test(text || ""); }

/** frontmatter link value(s) (`[[A|alias]]`, `B`, a list) -> page names */
function parseLinkValues(value: unknown): string[] {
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
function buildGraph<T extends GraphNode>(pages: T[]): Graph<T> {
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
function ancestorChain(path: string, byPath: Graph["byPath"]): string[] {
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

function descendants(path: string, children: Graph["children"]): Set<string> {
  const out = new Set<string>();
  const stack = [path];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const c of children.get(cur) || []) if (!out.has(c)) { out.add(c); stack.push(c); }
  }
  return out;
}

/** `key: value` lines of a pks-* block -> {key: value} (keys lowercased) */
function parseOptions(source: string | null | undefined): Record<string, string> {
  const opts: Record<string, string> = {};
  for (const line of (source || "").split("\n")) {
    const m = line.match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (m) opts[m[1].toLowerCase()] = m[2];
  }
  return opts;
}

function toISODate(v: unknown): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === "string") { const m = v.match(/^(\d{4}-\d{2}-\d{2})/); if (m) return m[1]; }
  return null;
}

function todayISO(now?: Date): string {
  const d = now || new Date();
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

/** days from ISO date a to ISO date b */
function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

/* entries: [{path, name, frontmatter}] -> [{date, key, path, name, inDays}] */
function collectDue(entries: Pick<PageInfo, "path" | "name" | "frontmatter">[], today: string, days: number): DueEntry[] {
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

function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
}

function randomId() {
  return Math.random().toString(36).slice(2, 8);
}

/* ---- §2.2 daily stream ---- */
function shortDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1] + " " + d;
}

const sleep = (ms: number) => new Promise<void>((done) => window.setTimeout(done, ms));

/* "---\nfm\n---\nbody" -> {fm: "---\nfm\n---\n", body, offset: lines before body} */
function splitFrontmatter(text: string | null | undefined): { fm: string, body: string, offset: number } {
  const m = (text || "").match(/^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/); // empty frontmatter too
  if (!m) return { fm: "", body: text || "", offset: 0 };
  return { fm: m[0], body: (text || "").slice(m[0].length), offset: m[0].split("\n").length - 1 };
}

/* core-Templates style: {{date}}, {{date:FMT}}, {{time}}, {{time:FMT}}, {{title}}; fmt(f) formats the note's date */
function fillTemplate(tpl: string | null | undefined, title: string, fmt: (format: string) => string): string {
  return (tpl || "")
    .replace(/{{\s*date\s*(?::\s*([^}]+?))?\s*}}/gi, (_, f) => fmt(f || "YYYY-MM-DD"))
    .replace(/{{\s*time\s*(?::\s*([^}]+?))?\s*}}/gi, (_, f) => fmt(f || "HH:mm"))
    .replace(/{{\s*title\s*}}/gi, title);
}

/* ISO dates of existing daily notes, newest first, never after today; today always first */
function streamDays(isoDates: (string | null)[], today: string): string[] {
  const set = new Set(isoDates.filter((d): d is string => !!d && d < today));
  return [today, ...[...set].sort().reverse()];
}

/* Roam keeps no empty days: a daily note is "untouched" while its text is still exactly what the
 * template made for that day (`filled`), ignoring trailing whitespace. Any typed character keeps it. */
function isUntouchedDay(text: string, filled: string) {
  const norm = (s: string) => (s || "").replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
  return norm(text) === norm(filled);
}

/* where to drop the caret when a day opens for editing: end of the first section's text (Journal) */
function caretOffset(body: string): number {
  const h = body.search(/^#{1,6} /m);
  if (h < 0) return body.replace(/\s+$/, "").length;
  const lineEnd = body.indexOf("\n", h);
  if (lineEnd < 0) return body.length;
  const next = body.slice(lineEnd + 1).search(/^#{1,6} /m);
  const end = next < 0 ? body.length : lineEnd + 1 + next;
  return lineEnd + 1 + body.slice(lineEnd + 1, end).replace(/\n\s*$/, "").length;
}

/* ---- §2.3 inline task edits ---- */
const TASK_RE = /^(\s*[-*+]\s+\[(.)\]\s?)(.*)$/;
/* the editable text of a task line (everything after "- [ ] "), or null if it isn't a task */
function taskText(line: string | null | undefined): string | null { const m = TASK_RE.exec(line || ""); return m ? m[3] : null; }
/* same line with new text; indentation, bullet and checkbox state kept; newlines folded to spaces */
function setTaskText(line: string | null | undefined, text: string): string | null {
  const m = TASK_RE.exec(line || "");
  if (!m) return null;
  const clean = String(text).replace(/\s*\n\s*/g, " ").trim();
  return m[1].replace(/\s?$/, " ") + clean;
}
/* A task's due date: `due: YYYY-MM-DD` with an optional ` HH:MM` (America/Los_Angeles, default 09:00).
 * The same syntax a vault's reminders script parses, so a task shown here alerts the same way.
*/
const TASK_DUE_RE = /(?:^|\s)due:\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2}))?(?=\s|$)/i;
function taskDue(text: string): TaskDue | null {
  const m = TASK_DUE_RE.exec(text || "");
  if (!m) return null;
  const [y, mo, d] = m[1].split("-").map(Number), dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null; // rejects 2026-02-31
  const h = m[2] == null ? 9 : Number(m[2]), mi = m[3] == null ? 0 : Number(m[3]);
  if (h > 23 || mi > 59) return null;
  const time = `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
  const rest = (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return { date: m[1], time, text: rest };
}
/* where the task now lives: the remembered line if unchanged, else the nearest identical line, else -1 */
function findTaskLine(lines: string[], idx: number, original: string): number {
  if (lines[idx] === original) return idx;
  let best = -1;
  lines.forEach((l, i) => { if (l === original && (best < 0 || Math.abs(i - idx) < Math.abs(best - idx))) best = i; });
  return best;
}

/* ---- §2.4 name collisions ---- */
const norm = (s: unknown) => String(s || "").trim().toLowerCase();

function aliasList(v: unknown): string[] {
  if (v == null) return [];
  return (Array.isArray(v) ? v : [v]).filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim());
}

/* "Mercury (bank)" -> {base: "Mercury", qualifier: "bank"}; unqualified -> qualifier null */
function splitQualified(name: string): { base: string, qualifier: string | null } {
  const m = String(name).match(/^(.*\S)\s+\(([^()]+)\)$/);
  return m ? { base: m[1], qualifier: m[2] } : { base: String(name), qualifier: null };
}

function qualifiedName(base: string, qualifier: string | null | undefined): string {
  return qualifier && qualifier.trim() ? `${base} (${qualifier.trim()})` : base;
}

/* pages: [{path, name, aliases:[]}] -> pages whose name or an alias equals name (case-insensitive) */
function findNameMatches<T extends NameEntry>(name: string, pages: T[], exceptPath?: string): (T & { via: string })[] {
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
function findCollisions(pages: Pick<NameEntry, "name" | "aliases">[]): { key: string, names: string[] }[] {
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
function isStarred(fm: Record<string, any> | null | undefined): boolean {
  const v = fm && fm.starred;
  return v === true || (typeof v === "string" && /^(true|yes)$/i.test(v.trim()));
}

/* starred pages, A–Z */
function shortcutList<T extends { name: string, starred?: boolean }>(pages: T[]): T[] {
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
const wordMatcher: Matcher = (query) => {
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
function filterPages<T extends { name: string, aliases?: string[], mtime?: number, unfiled?: boolean }>(pages: T[], query: string, unfiledOnly?: boolean, match: Matcher = wordMatcher): (T & { hit: PageHit | null })[] {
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
function relTime(ms: number, now?: number): string {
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
function parseSynthesis(text: string): Synthesis {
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
function bodyLinks(text: string): { target: string, heading: string, line: number }[] {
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
function linkingBlocks(text: string, target: string): string[] {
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
function synthesisFingerprint(text: string, target: string): string {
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
function synthesisDrift(syn: Pick<Synthesis, "inputs" | "hashes">, linking: string[], fingerprintOf: (path: string) => string | null = () => null): { added: string[], removed: string[], changed: string[] } {
  const had = new Set(syn.inputs), now = new Set(linking);
  const changed = syn.inputs.filter((p) => now.has(p) && syn.hashes[p] && (() => { const f = fingerprintOf(p); return f !== null && f !== syn.hashes[p]; })());
  return { added: linking.filter((p) => !had.has(p)), removed: syn.inputs.filter((p) => !now.has(p)), changed };
}

export type SynthNote = { path: string, name: string, text: string };
export type SynthOptions = { min: number, ignoreHeadings: string[] };
/** For each page name: the notes linking to it (`all`, sorted paths) and how many count toward
 * `min` (a note counts when it links outside the ignored headings, e.g. an agent's "Filed by Claude" log). */
function synthesisLinkIndex(notes: SynthNote[], opts: SynthOptions): Map<string, { all: string[], counted: number }> {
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
function synthesisProblems(notes: SynthNote[], pages: Set<string>, files: Map<string, string>, opts: SynthOptions): string[] {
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

/* ==================== §3 Modals ==================== */
/** a picker row; `file` is the value picked (a page path, or a type name in the wizard) */
type PickItem = { label: string, file: string | null };
class PagePicker extends FuzzySuggestModal<PickItem> {
  items: PickItem[];
  onPick: (item: PickItem) => void;
  constructor(app: App, items: PickItem[], placeholder: string, onPick: (item: PickItem) => void) {
    super(app);
    this.items = items;
    this.onPick = onPick;
    this.setPlaceholder(placeholder);
  }
  getItems() { return this.items; }
  getItemText(item: PickItem) { return item.label; }
  onChooseItem(item: PickItem) { this.onPick(item); }
}

class TextPrompt extends Modal {
  title: string;
  placeholder: string;
  onSubmit: (value: string) => void;
  constructor(app: App, title: string, placeholder: string, onSubmit: (value: string) => void) {
    super(app);
    this.title = title; this.placeholder = placeholder; this.onSubmit = onSubmit;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: this.title });
    const input = contentEl.createEl("input", { type: "text", cls: "pks-prompt-input", attr: { placeholder: this.placeholder } });
    const row = contentEl.createDiv({ cls: "pks-prompt-buttons" });
    const ok = row.createEl("button", { text: "Create", cls: "mod-cta" });
    const submit = () => {
      const v = input.value.trim();
      if (!v) return;
      this.close();
      this.onSubmit(v);
    };
    ok.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
    setTimeout(() => input.focus(), 50);
  }
  onClose() { this.contentEl.empty(); }
}

/* Asked whenever a new page's name is already a page name or alias.
   opts: {name, matches:[page+via], parentPath, newType, describe(page), validate(newName, renames) -> error|null,
          onSame(matchPath, addParent), onDifferent(newName, renames:[{path, newName}])} */
type CollisionOpts = {
  name: string, matches: (PageInfo & { via: string })[], parentPath: string | null, parentName: string | null | undefined, newType: string,
  describe: (page: NameEntry) => string, validate: (newName: string, renames: Rename[]) => string | null,
  onSame: (matchPath: string, addParent: boolean) => any, onDifferent: (newName: string, renames: Rename[]) => any,
};
type Rename = { path: string, newName: string };
class CollisionModal extends Modal {
  opts: CollisionOpts;
  constructor(app: App, opts: CollisionOpts) { super(app); this.opts = opts; }
  onOpen() {
    const o = this.opts;
    const { contentEl } = this;
    contentEl.addClass("pks-collision");
    const named = o.matches.length > 1 || o.matches.some((m) => norm(m.name) !== norm(o.name));
    const what = o.matches.map((m) => (named ? `${m.name} ` : "") + `(${o.describe(m)})`).join(" and ");
    contentEl.createEl("p", { cls: "pks-collision-q", text: `“${o.name}” already exists ${named ? "as " : ""}${what}. Same thing, or something different?` });

    const same = contentEl.createDiv({ cls: "pks-collision-same" });
    let addParent: HTMLInputElement | null = null;
    const parentPath = o.parentPath;
    const parentName = parentPath ? o.parentName : null;
    const notUnder = (m: PageInfo) => !!parentPath && !m.parents.includes(parentPath);
    if (parentName && o.matches.some(notUnder)) {
      const lab = same.createEl("label", { cls: "pks-check" });
      addParent = lab.createEl("input", { type: "checkbox" });
      addParent.checked = true;
      lab.appendText(` Also put it under ${parentName} (Add another parent)`);
    }
    const sameRow = same.createDiv({ cls: "pks-prompt-buttons" });
    for (const m of o.matches) {
      const b = sameRow.createEl("button", { cls: "pks-same", text: o.matches.length > 1 ? `Same as ${m.name}` : "Same thing – open it" });
      b.addEventListener("click", () => { this.close(); o.onSame(m.path, !!(addParent && addParent.checked && notUnder(m))); });
    }
    const diffBtn = sameRow.createEl("button", { cls: "pks-different mod-cta", text: "Something different" });

    const diff = contentEl.createDiv({ cls: "pks-collision-diff" });
    diff.hide();
    diffBtn.addEventListener("click", () => { same.hide(); diff.show(); setTimeout(() => { input.focus(); input.select(); }, 30); });
    diff.createEl("div", { cls: "pks-field-label", text: "Name for the new page" });
    const input = diff.createEl("input", { type: "text", cls: "pks-prompt-input pks-new-name" });
    input.value = qualifiedName(splitQualified(o.name).base, o.newType);
    const renames: { path: string, cb: HTMLInputElement, input: HTMLInputElement }[] = [];
    for (const m of o.matches) {
      if (m.via !== "name" || splitQualified(m.name).qualifier) continue;
      const lab = diff.createEl("label", { cls: "pks-check" });
      const cb = lab.createEl("input", { type: "checkbox" });
      cb.checked = true;
      lab.appendText(` Also rename the existing “${m.name}” (links update) to:`);
      const rin = diff.createEl("input", { type: "text", cls: "pks-prompt-input pks-rename" });
      rin.value = qualifiedName(m.name, m.type || "note");
      renames.push({ path: m.path, cb, input: rin });
    }
    diff.createDiv({ cls: "pks-hint", text: "Qualify both, Wikipedia-style: Mercury (bank) / Mercury (planet). People: a surname or context, e.g. Alex (climbing)." });
    const err = diff.createDiv({ cls: "pks-error" });
    const row = diff.createDiv({ cls: "pks-prompt-buttons" });
    const back = row.createEl("button", { text: "Back" });
    back.addEventListener("click", () => { diff.hide(); same.show(); });
    const ok = row.createEl("button", { text: "Create", cls: "mod-cta pks-create" });
    const current = () => ({
      newName: sanitizeName(input.value),
      list: renames.filter((r) => r.cb.checked).map((r) => ({ path: r.path, newName: sanitizeName(r.input.value) })),
    });
    const check = () => { const c = current(); const e = o.validate(c.newName, c.list); err.setText(e || ""); ok.disabled = !!e; return !e; };
    [input, ...renames.map((r) => r.input)].forEach((i) => i.addEventListener("input", check));
    renames.forEach((r) => r.cb.addEventListener("change", () => { r.input.disabled = !r.cb.checked; check(); }));
    ok.addEventListener("click", () => { if (!check()) return; const c = current(); this.close(); o.onDifferent(c.newName, c.list); });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); ok.click(); } });
    check();
  }
  onClose() { this.contentEl.empty(); }
}

/* ==================== §4 Tree view (sidebar) ==================== */
/* Indent guides: one thin vertical line per ancestor level on every row, so a page's level reads
   at a glance even when it follows a deeper expanded branch. The innermost guide, from the open
   page's parent down to it, is drawn in the accent color ("is-path"); outer levels stay grey. Works on the flat list of
   rows (data-depth), so it doesn't care how the rows were produced (multiple parents, Unfiled). */
function drawGuides(list: HTMLElement) {
  const rows = Array.from(list.querySelectorAll<HTMLElement>(":scope > .pks-row"));
  const depth = rows.map((r) => Number(r.dataset.depth) || 0);
  const ancestorAt = (i: number, L: number) => { for (let j = i - 1; j >= 0; j--) if (depth[j] === L) return j; return -1; };
  const active = rows.findIndex((r) => r.classList.contains("is-active"));
  // pathAnc[L] = row index of the open page's ancestor at level L
  const pathAnc: number[] = [];
  if (active >= 0) for (let L = depth[active] - 1, j = active; L >= 0; L--) { j = ancestorAt(j, L); pathAnc[L] = j; }
  rows.forEach((row, i) => {
    for (let L = 0; L < depth[i]; L++) {
      const g = document.createElement("span");
      g.className = "pks-guide";
      g.style.left = `${16 + 16 * L}px`;
      if (active >= 0 && i <= active && L === depth[active] - 1 && pathAnc[L] !== undefined && pathAnc[L] >= 0 && ancestorAt(i, L) === pathAnc[L]) g.classList.add("is-path");
      row.prepend(g);
    }
  });
}

class TreeView extends ItemView {
  plugin: PksHierarchy;
  _sig: string | null = null;
  constructor(leaf: WorkspaceLeaf, plugin: PksHierarchy) { super(leaf); this.plugin = plugin; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "Tree"; }
  getIcon() { return "network"; }
  async onOpen() { this.render(); }

  /* What the Tree shows depends only on this; refresh() skips the redraw when it is unchanged. */
  signature(g: ReturnType<typeof buildGraph>) {
    const p = this.plugin;
    const ws = p.app.workspace;
    const main = ws.getMostRecentLeaf ? ws.getMostRecentLeaf(ws.rootSplit) : ws.activeLeaf;
    const active = ws.getActiveFile();
    return JSON.stringify([g.sig, active ? active.path : null, main && main.view ? main.view.getViewType() : "", [...p.expanded].sort(), todayISO()]);
  }

  refresh(g: ReturnType<typeof buildGraph>) { if (this.signature(g) !== this._sig) this.render(g); }

  render(graph?: ReturnType<typeof buildGraph>) {
    const p = this.plugin;
    const el = this.contentEl;
    const scroll = el.scrollTop;
    el.empty();
    requestAnimationFrame(() => { el.scrollTop = scroll; });
    el.addClass("pks-tree");
    const g = graph || p.graph();
    const active = p.app.workspace.getActiveFile();
    const activePath = active ? active.path : null;
    if (activePath && g.byPath.has(activePath)) {
      for (const a of ancestorChain(activePath, g.byPath)) p.expanded.add(a);
    }

    const bar = el.createDiv({ cls: "pks-tree-toolbar" });
    this.toolButton(bar, "plus", "New page under the open page", () => {
      const parent = activePath && g.byPath.has(activePath) ? activePath : p.rootPath(g);
      p.promptNewChild(parent);
    });
    this.toolButton(bar, "locate", "Reveal open page", () => this.render());
    this.toolButton(bar, "chevrons-up-down", "Expand all", () => { p.setBranch(null, true); });
    this.toolButton(bar, "chevrons-down-up", "Collapse all", () => { p.setBranch(null, false); });
    // which plugin build the phone is running (a pulled update only loads on the next launch)
    bar.createSpan({ cls: "pks-version", text: "v" + p.manifest.version, attr: { "aria-label": "PKS Hierarchy version" } });

    this.renderPinned(el, activePath);
    this.renderShortcuts(el, g, activePath);

    const list = el.createDiv({ cls: "pks-tree-list" });
    const rootPath = p.rootPath(g);
    if (rootPath && !p.settings.rootInit) { p.settings.rootInit = true; p.expanded.add(rootPath); p.saveExpanded(); }
    const unfiled = g.roots.filter((r) => r !== rootPath);
    if (rootPath) this.renderNode(list, rootPath, g, 0, new Set(), activePath);
    if (unfiled.length) {
      const key = "__unfiled__";
      const open = p.expanded.has(key);
      const row = list.createDiv({ cls: "pks-row pks-group" });
      row.dataset.depth = "0";
      const chev = row.createSpan({ cls: "pks-chev" });
      setIcon(chev, open ? "chevron-down" : "chevron-right");
      row.createSpan({ cls: "pks-name", text: `Unfiled (${unfiled.length})` });
      row.addEventListener("click", () => { open ? p.expanded.delete(key) : p.expanded.add(key); p.saveExpanded(); this.render(); });
      if (open) for (const r of unfiled) this.renderNode(list, r, g, 1, new Set(), activePath);
    }
    if (!rootPath && !unfiled.length) list.createDiv({ cls: "pks-empty", text: "No pages yet." });
    drawGuides(list);
    this._sig = this.signature(g);
  }

  /* Pinned rows above Home, outside the parent hierarchy (like Roam's fixed sidebar links):
     Today opens today's note in the editor, Daily stream and All pages open their main-area views.
     Each is highlighted while its target is open. */
  renderPinned(el: HTMLElement, activePath: string | null) {
    const p = this.plugin;
    const ws = p.app.workspace;
    const main = ws.getMostRecentLeaf ? ws.getMostRecentLeaf(ws.rootSplit) : ws.activeLeaf;
    const mainType = main && main.view ? main.view.getViewType() : "";
    const today = todayISO();
    const onToday = mainType !== STREAM_TYPE && !!activePath && activePath === p.dailyPath(today, p._dailyCfg || DAILY_DEFAULTS);
    const box = el.createDiv({ cls: "pks-pinned" });
    const t = this.pinnedRow(box, { cls: "pks-pin pks-today-row", icon: "calendar-check", text: "Today", label: "Open today's daily note", active: onToday, onClick: () => p.openToday() });
    t.createSpan({ cls: "pks-pin-meta", text: shortDay(today) });
    this.pinnedRow(box, { cls: "pks-pin pks-stream-row", icon: "calendar-days", text: "Daily stream", label: "Open the daily stream (all days, newest first)", active: mainType === STREAM_TYPE, onClick: () => p.openStream() });
    this.pinnedRow(box, { cls: "pks-pin pks-all-pages-link", icon: "list", text: "All pages", label: "Open All pages (every page, newest edit first)", active: mainType === ALL_TYPE, onClick: () => p.openAllPages() });
  }

  /* Shortcuts: pages with `starred: true`, A–Z, each with a filled star that un-stars it. */
  renderShortcuts(el: HTMLElement, g: ReturnType<typeof buildGraph>, activePath: string | null) {
    const p = this.plugin;
    const sc = el.createDiv({ cls: "pks-shortcuts" });
    const head = sc.createDiv({ cls: "pks-section-head" });
    setIcon(head.createSpan({ cls: "pks-section-icon" }), "star");
    head.createSpan({ text: "Shortcuts" });
    const stars = shortcutList([...g.byPath.values()]);
    if (!stars.length) sc.createDiv({ cls: "pks-shortcut-hint", text: "Tap the ☆ on a page to pin it here." });
    for (const s of stars) {
      const row = this.pinnedRow(sc, { cls: "pks-shortcut", text: s.name, active: s.path === activePath, onClick: () => p.openPath(s.path) });
      row.dataset.path = s.path;
      this.starButton(row, s.path, true);
      const showMenu = (pos) => p.nodeMenu(s.path, pos);
      row.addEventListener("contextmenu", (e) => { e.preventDefault(); showMenu({ x: e.clientX, y: e.clientY }); });
      attachLongPress(row, showMenu);
    }
  }

  /** One row of the top area (pinned rows and Shortcuts), outside the hierarchy's indent guides. */
  pinnedRow(parent: HTMLElement, o: { cls: string, text: string, icon?: string, label?: string, active?: boolean, onClick: () => void }) {
    const row = parent.createDiv({ cls: `pks-row pks-pin-row ${o.cls}` + (o.active ? " is-active" : "") });
    if (o.label) row.setAttribute("aria-label", o.label);
    row.dataset.depth = "0";
    const ic = row.createSpan({ cls: "pks-pin-icon" });
    if (o.icon) setIcon(ic, o.icon);
    row.createSpan({ cls: "pks-name", text: o.text });
    row.addEventListener("click", o.onClick);
    return row;
  }

  starButton(row, path, starred) { return this.plugin.starButton(row, path, starred, "pks-row-star"); }

  toolButton(parent, icon, label, fn) {
    const b = parent.createEl("button", { cls: "clickable-icon pks-tool", attr: { "aria-label": label } });
    setIcon(b, icon);
    b.addEventListener("click", fn);
  }

  renderNode(container, path, g, depth, seen, activePath) {
    if (seen.has(path)) return;
    const seen2 = new Set(seen); seen2.add(path);
    const p = this.plugin;
    const page = g.byPath.get(path);
    const kids = g.children.get(path) || [];
    const open = p.expanded.has(path);
    const row = container.createDiv({ cls: "pks-row" + (path === activePath ? " is-active" : "") });
    row.style.paddingLeft = `${4 + depth * 16}px`;
    row.dataset.depth = String(depth);
    const chev = row.createSpan({ cls: "pks-chev" });
    if (kids.length) {
      setIcon(chev, open ? "chevron-down" : "chevron-right");
      chev.addEventListener("click", (e) => { e.stopPropagation(); open ? p.expanded.delete(path) : p.expanded.add(path); p.saveExpanded(); this.render(); });
    }
    row.createSpan({ cls: "pks-name", text: page.name });
    const add = row.createSpan({ cls: "pks-add clickable-icon", attr: { "aria-label": "New child page" } });
    setIcon(add, "plus");
    add.addEventListener("click", (e) => { e.stopPropagation(); p.promptNewChild(path); });
    row.addEventListener("click", () => p.openPath(path));
    const showMenu = (pos) => p.nodeMenu(path, pos);
    row.addEventListener("contextmenu", (e) => { e.preventDefault(); showMenu({ x: e.clientX, y: e.clientY }); });
    attachLongPress(row, showMenu);
    if (open) for (const k of kids) this.renderNode(container, k, g, depth + 1, seen2, activePath);
  }
}

function attachLongPress(el: HTMLElement, fn: (at: { x: number, y: number }) => void) {
  let timer: number | null = null, start: { x: number, y: number } | null = null;
  el.addEventListener("touchstart", (e) => {
    const t = e.touches[0]; start = { x: t.clientX, y: t.clientY };
    const at = start;
    timer = window.setTimeout(() => { timer = null; fn(at); }, 550);
  }, { passive: true });
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  el.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (start && Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) cancel();
  }, { passive: true });
  el.addEventListener("touchend", cancel);
  el.addEventListener("touchcancel", cancel);
}

/* ==================== §5 Daily stream view (Roam's Daily Notes page) ==================== */
/* One scrolling main-area view, newest day first. Each day renders with MarkdownRenderer (so
   pks-tasks / pks-due work); tapping a day swaps it for a plain textarea with that day's markdown
   (Roam-style: raw text while you edit, rendered when you leave). Public API only. */
/** one day in the stream: its rendered element and, while tapped, its editor */
type StreamDay = {
  iso: string, path: string, el: HTMLElement, titleEl: HTMLElement, bodyEl: HTMLElement,
  comp?: Component | null, text?: string | null, editing?: boolean, ta?: HTMLTextAreaElement | null,
  fm?: string, offset?: number, saved?: string | null, saving?: Promise<void> | null,
  timer?: number | null, rt?: number,
};
class StreamView extends ItemView {
  plugin: PksHierarchy;
  count: number;
  days: Map<string, StreamDay>;
  all: string[];
  pendingScroll: number | null;
  today = "";
  cfg: DailyConfig = { ...DAILY_DEFAULTS };
  template = "";
  listEl!: HTMLElement;
  moreEl!: HTMLElement;
  _building = false;
  _again = false;
  _rt: number | null = null;
  constructor(leaf: WorkspaceLeaf, plugin: PksHierarchy) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true; // so opening a note from here records history and Back returns here
    this.count = STREAM_PAGE + 1;
    this.days = new Map();
    this.all = [];
    this.pendingScroll = null;
  }
  getViewType() { return STREAM_TYPE; }
  getDisplayText() { return "Daily stream"; }
  getIcon() { return "calendar-days"; }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("pks-stream");
    this.listEl = this.contentEl.createDiv({ cls: "pks-stream-list" });
    this.moreEl = this.contentEl.createDiv({ cls: "pks-stream-more" });
    this.registerDomEvent(this.contentEl, "scroll", () => this.maybeLoadMore());
    this.registerDomEvent(this.listEl, "click", (e) => this.onClick(e));
    const v = this.app.vault;
    this.registerEvent(v.on("modify", (f) => this.onModify(f)));
    const rebuild = (f) => { if (this.isDailyPath(f && f.path)) this.scheduleRebuild(); };
    this.registerEvent(v.on("create", rebuild));
    this.registerEvent(v.on("delete", rebuild));
    this.registerEvent(v.on("rename", (f, old) => { if (this.isDailyPath(f.path) || this.isDailyPath(old)) this.scheduleRebuild(); }));
    this.registerInterval(window.setInterval(() => { if (this.today && todayISO() !== this.today) this.scheduleRebuild(); }, 60000));
    await this.rebuild();
  }

  async onClose() {
    for (const d of this.days.values()) if (d.editing) await this.save(d);
  }

  getState() { return { count: this.count, scroll: this.contentEl.scrollTop }; }
  async setState(state, result) {
    if (state && state.count > this.count) this.count = state.count;
    if (state && typeof state.scroll === "number") this.pendingScroll = state.scroll;
    await super.setState(state, result);
    await this.rebuild();
  }
  getEphemeralState() { return { scroll: this.contentEl.scrollTop }; }
  setEphemeralState(s) { if (s && typeof s.scroll === "number") { this.pendingScroll = s.scroll; this.applyScroll(); } }

  isDailyPath(p) { return !!p && !!this.cfg && p.startsWith(this.cfg.folder + "/") && p.endsWith(".md"); }

  scheduleRebuild() {
    if (this._rt) clearTimeout(this._rt);
    this._rt = window.setTimeout(() => { this._rt = null; this.rebuild(); }, 200);
  }

  async rebuild() {
    if (this._building) { this._again = true; return; }
    this._building = true;
    try { do { this._again = false; await this.build(); } while (this._again); }
    finally { this._building = false; }
    this.applyScroll();
    this.maybeLoadMore();
  }

  async build() {
    const p = this.plugin;
    this.cfg = await p.dailyConfig();
    this.template = await p.templateText(this.cfg);
    this.today = todayISO();
    const found = p.dailyNotes(this.cfg); // iso -> path
    this.all = streamDays([...found.keys()], this.today);
    const want = this.all.slice(0, this.count);
    const keep = new Set(want);
    for (const [iso, d] of this.days) {
      if (keep.has(iso)) continue;
      if (d.editing) await this.save(d);
      if (d.comp) this.removeChild(d.comp);
      d.el.remove();
      this.days.delete(iso);
    }
    let prev: StreamDay | null = null;
    for (const iso of want) {
      let d = this.days.get(iso);
      const path = found.get(iso) || p.dailyPath(iso, this.cfg);
      if (!d) {
        d = this.makeDay(iso, path);
        this.days.set(iso, d);
        await this.renderDay(d);
      } else if (d.path !== path) { d.path = path; await this.renderDay(d); }
      if (prev ? prev.el.nextElementSibling !== d.el : this.listEl.firstElementChild !== d.el) {
        if (prev) prev.el.after(d.el); else this.listEl.prepend(d.el);
      }
      prev = d;
    }
    this.moreEl.setText(this.all.length > want.length ? "Loading older days…" : "No older daily notes.");
  }

  makeDay(iso: string, path: string): StreamDay {
    const m = moment(iso, "YYYY-MM-DD");
    const el = createDiv({ cls: "pks-day", attr: { "data-date": iso } });
    if (iso === this.today) el.addClass("is-today");
    const head = el.createDiv({ cls: "pks-day-head" });
    const titleEl = head.createEl("a", { cls: "pks-day-title", text: m.format("dddd, MMM D, YYYY"), attr: { "aria-label": "Open this day's note" } });
    if (iso === this.today) head.createSpan({ cls: "pks-day-badge", text: "Today" });
    const bodyEl = el.createDiv({ cls: "pks-day-body" });
    return { iso, path, el, titleEl, bodyEl };
  }

  async renderDay(d) {
    if (d.editing) return;
    const file = this.plugin.fileAt(d.path);
    d.text = file ? await this.app.vault.cachedRead(file) : null;
    if (d.comp) this.removeChild(d.comp);
    d.comp = this.addChild(new Component());
    d.bodyEl.empty();
    const { body, offset } = splitFrontmatter(d.text || "");
    d.offset = offset;
    if (!body.trim()) {
      d.bodyEl.createDiv({ cls: "pks-day-empty", text: file ? "Empty. Tap to write." : "Nothing yet today. Tap to start writing." });
      return;
    }
    const target = d.bodyEl.createDiv({ cls: "markdown-rendered pks-day-md" });
    if (MarkdownRenderer.render) await MarkdownRenderer.render(this.app, body, target, d.path, d.comp);
    else await MarkdownRenderer.renderMarkdown(body, target, d.path, d.comp);
  }

  onModify(f) {
    for (const d of this.days.values()) {
      if (d.path !== f.path) continue;
      if (d.editing || d.saving) return; // our own save, or an outside change while typing: keep the text box
      clearTimeout(d.rt);
      d.rt = window.setTimeout(() => this.renderDay(d), 150);
    }
  }

  onClick(e) {
    const t = e.target;
    const dayEl = t.closest(".pks-day");
    const d = dayEl && this.days.get(dayEl.dataset.date);
    if (!d) return;
    if (t.closest(".pks-day-title")) { e.preventDefault(); this.openDay(d); return; }
    if (d.editing) return;
    if (t.closest(".pks-block")) return; // pks-tasks / pks-due / pks-children handle their own taps
    const cb = t.closest("input.task-list-item-checkbox");
    if (cb) { this.toggleTask(d, cb); return; }
    const a = t.closest("a");
    if (a) {
      if (a.hasClass("internal-link")) {
        e.preventDefault();
        this.app.workspace.openLinkText(a.getAttribute("data-href") || a.getAttribute("href"), d.path, e.ctrlKey || e.metaKey);
      } else if (a.hasClass("tag")) {
        e.preventDefault();
        const search = (this.app as any).internalPlugins?.getPluginById?.("global-search")?.instance;
        if (search) search.openGlobalSearch("tag:" + a.getText());
      }
      return;
    }
    if (t.closest("input, button, img, video, audio, iframe, .internal-embed, .copy-code-button")) return;
    if (window.getSelection && String(window.getSelection()).length) return; // selecting text, not tapping
    this.startEdit(d);
  }

  /* MarkdownRenderer doesn't tag list items with source lines, so match the nth rendered
     checkbox (outside pks blocks) to the nth task in the file's metadata. */
  async toggleTask(d, cb) {
    const file = this.plugin.fileAt(d.path);
    if (!file) return;
    const boxes = [...d.bodyEl.querySelectorAll("input.task-list-item-checkbox")].filter((b) => !b.closest(".pks-block"));
    const i = boxes.indexOf(cb);
    const tasks = ((this.app.metadataCache.getFileCache(file) || {}).listItems || [])
      .filter((li) => li.task !== undefined).map((li) => li.position.start.line).sort((a, b) => a - b);
    const line = tasks[i];
    if (i < 0 || line === undefined) return;
    const checked = cb.checked;
    await this.app.vault.process(file, (data) => {
      const ls = data.split("\n");
      if (ls[line] !== undefined) ls[line] = ls[line].replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[.\]/, `$1[${checked ? "x" : " "}]`);
      return ls.join("\n");
    });
  }

  /* Must stay synchronous up to focus(): iOS only raises the keyboard for focus() inside the tap. */
  startEdit(d) {
    if (d.editing) return;
    for (const o of this.days.values()) if (o.editing && o !== d) this.stopEdit(o);
    const src = d.text != null ? d.text : this.plugin.newDayText(d.iso, this.template);
    const { fm, body } = splitFrontmatter(src);
    d.editing = true;
    d.fm = fm;
    d.saved = d.text != null ? body : null; // null: file not created yet, first save creates it
    if (d.comp) { this.removeChild(d.comp); d.comp = null; }
    d.el.addClass("is-editing");
    d.bodyEl.empty();
    const ta = d.bodyEl.createEl("textarea", { cls: "pks-day-editor", attr: { spellcheck: "true", autocapitalize: "sentences" } });
    ta.value = body;
    d.ta = ta;
    const fit = () => {
      const st = this.contentEl.scrollTop;
      ta.style.height = "auto";
      ta.style.height = ta.scrollHeight + 2 + "px";
      this.contentEl.scrollTop = st;
    };
    ta.addEventListener("input", () => { fit(); this.queueSave(d); });
    ta.addEventListener("blur", () => this.stopEdit(d));
    fit();
    const pos = caretOffset(body);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
  }

  queueSave(d) {
    clearTimeout(d.timer);
    d.timer = window.setTimeout(() => this.save(d), 400);
  }

  async save(d) {
    clearTimeout(d.timer);
    d.timer = null;
    if (!d.ta) return;
    const body = d.ta.value;
    if (body === d.saved) return;
    const run = async () => {
      const v = this.app.vault;
      let file = this.plugin.fileAt(d.path);
      if (!file) {
        const folder = d.path.split("/").slice(0, -1).join("/");
        if (folder && !v.getAbstractFileByPath(folder)) await v.createFolder(folder);
        d.text = d.fm + body;
        file = await v.create(d.path, d.text);
      } else {
        await v.process(file, (data) => (d.text = splitFrontmatter(data).fm + body));
      }
      d.saved = body;
    };
    d.saving = (d.saving || Promise.resolve()).then(run, run);
    const mine = d.saving;
    try { await mine; } catch (err) { new Notice("Daily stream: could not save — " + (err instanceof Error ? err.message : String(err))); }
    if (d.saving === mine) d.saving = null;
  }

  async stopEdit(d) {
    if (!d.editing) return;
    await this.save(d);
    d.editing = false;
    d.ta = null;
    d.el.removeClass("is-editing");
    await this.renderDay(d);
  }

  async openDay(d) {
    if (d.editing) await this.stopEdit(d);
    let file = this.plugin.fileAt(d.path);
    if (!file) file = await this.plugin.createDaily(d.iso);
    if (file) await this.leaf.openFile(file); // same tab: Back returns to the stream
  }

  maybeLoadMore() {
    if (this._building || this.count >= this.all.length) return;
    const el = this.contentEl;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 800) return;
    this.count += STREAM_PAGE;
    this.rebuild();
  }

  applyScroll() {
    if (this.pendingScroll == null) return;
    const y = this.pendingScroll;
    const go = () => { this.contentEl.scrollTop = y; };
    go();
    requestAnimationFrame(go);
    setTimeout(() => { go(); this.pendingScroll = null; }, 300);
  }
}

/* ==================== §6 All pages view (Roam's All Pages) ==================== */
/* Flat list of every page, newest edit first, with a filter box and an "Unfiled" chip so pages
   without a parent (which the Tree only shows under Unfiled) are easy to find and file. */
type ListedPage = PageInfo & { unfiled: boolean, hit: PageHit | null };
class AllPagesView extends ItemView {
  plugin: PksHierarchy;
  query: string;
  unfiledOnly: boolean;
  shown: ListedPage[] = [];
  input!: HTMLInputElement;
  chips!: HTMLElement;
  countEl!: HTMLElement;
  listEl!: HTMLElement;
  constructor(leaf: WorkspaceLeaf, plugin: PksHierarchy) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true; // opening a page from here records history, so Back returns here
    this.query = "";
    this.unfiledOnly = false;
  }
  getViewType() { return ALL_TYPE; }
  getDisplayText() { return "All pages"; }
  getIcon() { return "list"; }

  async onOpen() {
    const el = this.contentEl;
    el.empty();
    el.addClass("pks-all");
    const wrap = el.createDiv({ cls: "pks-all-wrap" });
    const head = wrap.createDiv({ cls: "pks-all-head" });
    head.createEl("h2", { cls: "pks-all-title", text: "All pages" });
    this.countEl = head.createSpan({ cls: "pks-all-count" });
    this.input = wrap.createEl("input", { cls: "pks-all-filter", attr: { type: "search", placeholder: "Filter by name or alias", enterkeyhint: "search", autocapitalize: "off", autocorrect: "off", spellcheck: "false" } });
    this.input.value = this.query;
    this.registerDomEvent(this.input, "input", () => { this.query = this.input.value; this.renderList(); });
    this.registerDomEvent(this.input, "keydown", (e) => {
      if (e.key === "Enter") { const first = this.shown && this.shown[0]; if (first) this.plugin.openPath(first.path); }
    });
    this.chips = wrap.createDiv({ cls: "pks-all-chips" });
    this.listEl = wrap.createDiv({ cls: "pks-all-list" });
    this.registerInterval(window.setInterval(() => this.renderList(), 60000)); // keep "5m ago" fresh
    this.renderList();
  }

  getState() { return { query: this.query, unfiledOnly: this.unfiledOnly }; }
  async setState(state, result) {
    if (state) { this.query = state.query || ""; this.unfiledOnly = !!state.unfiledOnly; }
    if (this.input) this.input.value = this.query;
    await super.setState(state, result);
    this.renderList();
  }
  getEphemeralState() { return { scroll: this.contentEl.scrollTop }; }
  setEphemeralState(s) { if (s && typeof s.scroll === "number") { const y = s.scroll; requestAnimationFrame(() => { this.contentEl.scrollTop = y; }); } }

  renderList() {
    if (!this.listEl) return;
    const p = this.plugin;
    const g = p.graph();
    const root = p.rootPath(g);
    const pages = [...g.byPath.values()].map((pg) => Object.assign({}, pg, { unfiled: g.roots.includes(pg.path) && pg.path !== root }));
    const unfiledCount = pages.filter((x) => x.unfiled).length;
    if (!unfiledCount) this.unfiledOnly = false;

    this.chips.empty();
    const chip = (text, on, fn, cls) => {
      const c = this.chips.createSpan({ cls: "pks-chip pks-filter-chip " + (cls || "") + (on ? " is-on" : ""), text });
      c.addEventListener("click", fn);
    };
    chip(`All ${pages.length}`, !this.unfiledOnly, () => { this.unfiledOnly = false; this.renderList(); }, "pks-chip-all");
    if (unfiledCount) chip(`Unfiled ${unfiledCount}`, this.unfiledOnly, () => { this.unfiledOnly = true; this.renderList(); }, "pks-chip-unfiled");

    const shown = filterPages(pages, this.query, this.unfiledOnly, prepareFuzzySearch);
    this.shown = shown;
    this.countEl.setText(shown.length === pages.length ? `${pages.length}` : `${shown.length} of ${pages.length}`);
    this.listEl.empty();
    const active = p.app.workspace.getActiveFile();
    const now = Date.now();
    for (const pg of shown) {
      const row = this.listEl.createDiv({ cls: "pks-all-row" + (active && active.path === pg.path ? " is-active" : "") });
      row.dataset.path = pg.path;
      const main = row.createDiv({ cls: "pks-all-main" });
      const nameEl = main.createDiv({ cls: "pks-all-name" });
      renderMatches(nameEl, pg.name, pg.hit && !pg.hit.alias ? pg.hit.matches : null);
      const meta = main.createDiv({ cls: "pks-all-meta" });
      if (pg.hit && pg.hit.alias) { // matched by an alias: show it, highlighted
        renderMatches(meta.createSpan({ cls: "pks-all-alias" }), pg.hit.text, pg.hit.matches);
        meta.createSpan({ cls: "pks-sep", text: "·" });
      }
      if (pg.unfiled) meta.createSpan({ cls: "pks-all-unfiled", text: "Unfiled" });
      else {
        const chain = ancestorChain(pg.path, g.byPath).map((a) => g.byPath.get(a)!.name); // ancestorChain only returns paths in byPath
        if (chain.length) meta.createSpan({ cls: "pks-all-where", text: chain.slice(-2).join(" › ") });
      }
      if (meta.childElementCount) meta.createSpan({ cls: "pks-sep", text: "·" });
      meta.createSpan({ cls: "pks-all-time", text: relTime(pg.mtime, now) });
      p.starButton(row, pg.path, pg.starred, "pks-all-star");
      row.addEventListener("click", () => p.openPath(pg.path));
      const showMenu = (pos) => p.nodeMenu(pg.path, pos);
      row.addEventListener("contextmenu", (e) => { e.preventDefault(); showMenu({ x: e.clientX, y: e.clientY }); });
      attachLongPress(row, showMenu);
    }
    if (!shown.length) this.listEl.createDiv({ cls: "pks-empty pks-all-none", text: this.query ? `No page matches “${this.query}”.` : "No pages." });
  }
}


/* ==================== §7 Plugin ==================== */
type DailyConfig = typeof DAILY_DEFAULTS;
class PksHierarchy extends Plugin {
  declare settings: Settings;
  expanded = new Set<string>();
  creating = new Set<string>();
  ready = false;
  /** tabs to reopen today's note in after onHide deleted it */
  reopenToday: WorkspaceLeaf[] | null = null;
  /** pending onShow, see onVisibility */
  showTimer = 0;
  /** tail of the hide/show queue, see dayOp */
  dayOps: Promise<any> | null = null;
  /** see refreshTodayState */
  todayState: { iso: string, path: string, filled: string, untouched: boolean, exists: boolean } | null = null;
  todayGen = 0;
  /** the generation todayState was last written by; behind todayGen while a refresh is in flight */
  todaySettled = 0;
  /** when checkUpdates last asked BRAT (ms) */
  lastUpdateCheck = 0;
  /** live pks-* blocks, see registerBlock */
  blocks = new Set<{ el: HTMLElement, draw: () => any }>();
  _t: number | null = null;
  _dataDirty = false;
  _dailyCfg: DailyConfig | null = null;
  /** the rendering component of each synthesis panel, unloaded when the panel redraws */
  synthComps = new WeakMap<HTMLElement, Component>();
  /** pages whose synthesis panel is folded (this session only) */
  synthFolded = new Set<string>();
  /* ---- §7.1 setup, commands, events, backlinks parent: filter ---- */
  async onload() {
        const data: Settings = Object.assign({}, DEFAULTS, (await this.loadData()) || {});
    this.settings = data;
    this.expanded = new Set(data.expanded || []);
    this.creating = new Set();
    this.ready = false;
    this.reopenToday = null;
    this.showTimer = 0;
    this.dayOps = null;
    this.todayState = null;
    this.todayGen = 0;

    this.registerView(VIEW_TYPE, (leaf) => new TreeView(leaf, this));
    this.registerView(STREAM_TYPE, (leaf) => new StreamView(leaf, this));
    this.registerView(ALL_TYPE, (leaf) => new AllPagesView(leaf, this));
    this.addRibbonIcon("calendar-days", "Open daily stream", () => this.openStream());

    this.addCommand({ id: "open-tree", name: "Open tree", callback: () => this.activateTree(true) });
    this.addCommand({ id: "open-today", name: "Open today's daily note", callback: () => this.openToday() });
    this.addCommand({ id: "open-daily-stream", name: "Open daily stream", callback: () => this.openStream() });
    this.addCommand({ id: "open-all-pages", name: "Open all pages", callback: () => this.openAllPages() });
    this.addCommand({ id: "toggle-shortcut", name: "Star / unstar current page (Shortcuts)", checkCallback: (c) => this.withCurrent(c, (f) => this.toggleStar(f.path)) });
    this.addCommand({ id: "new-child", name: "New child of current page", checkCallback: (c) => this.withCurrent(c, (f) => this.promptNewChild(f.path)) });
    this.addCommand({ id: "move-to", name: "Move current page to… (set parent)", checkCallback: (c) => this.withCurrent(c, (f) => this.promptMove(f.path, false)) });
    this.addCommand({ id: "add-parent", name: "Add another parent to current page", checkCallback: (c) => this.withCurrent(c, (f) => this.promptMove(f.path, true)) });
    this.addCommand({ id: "copy-block-ref", name: "Copy block reference", editorCallback: (editor, view) => this.copyBlockRef(editor, view) });

    this.blocks = new Set();
    this.registerBlock("pks-children", (src, el, ctx) => this.renderChildren(src, el, ctx));
    this.registerBlock("pks-due", (src, el, ctx) => this.renderDue(src, el, ctx));
    this.registerBlock("pks-tasks", (src, el, ctx) => this.renderTasks(src, el, ctx));

    const dataChanged = () => this.scheduleRefresh(true);
    const refresh = () => this.scheduleRefresh();
    this.registerEvent(this.app.metadataCache.on("changed", dataChanged));
    this.registerEvent(this.app.metadataCache.on("resolved", dataChanged));
    this.registerEvent(this.app.vault.on("delete", dataChanged));
    this.registerEvent(this.app.vault.on("rename", dataChanged));
    this.registerEvent(this.app.vault.on("rename", (f, old) => { this.moveSynthesis(f, old).catch((e) => console.error("pks-hierarchy: moving synthesis", e)); }));
    this.registerEvent(this.app.workspace.on("file-open", refresh));
    this.registerEvent(this.app.workspace.on("layout-change", refresh));
    this.registerEvent(this.app.workspace.on("active-leaf-change", refresh));

    this.watchBacklinks();
    this.app.workspace.onLayoutReady(() => {
      this.ready = true;
      this.dailyConfig().then(() => this.scheduleRefresh());
      this.registerEvent(this.app.vault.on("create", (f) => this.onCreate(f)));
      if (!this.app.workspace.getLeavesOfType(VIEW_TYPE).length) this.activateTree(false);
      this.scheduleRefresh();
      const clean = () => this.cleanEmptyDays().catch((e) => console.error("pks-hierarchy: empty-day cleanup", e));
      this.registerInterval(window.setTimeout(clean, CLEAN_DELAY_MS)); // clearInterval on unload also clears a timeout
      this.registerInterval(window.setInterval(clean, CLEAN_EVERY_MS));
      this.registerDomEvent(document, "visibilitychange", () => this.onVisibility());
      for (const ev of ["create", "modify", "delete", "rename"]) this.registerEvent(this.app.vault.on((ev as any), (f) => this.onDayFileEvent(f)));
      this.registerInterval(window.setInterval(() => this.refreshTodayState().catch(() => {}), 60000)); // midnight
      this.refreshTodayState().catch(() => {});
      this.registerInterval(window.setTimeout(() => this.checkUpdates(), UPDATE_CHECK_DELAY_MS));
    });
  }

  /* Hide `parent:` property matches in the backlinks panels (bottom of notes and sidebar), and
   * any note group or section header left with nothing visible. Roam Backlinks draws inside the
   * core panel, so this works for both. */
  watchBacklinks() {
    let queued = false;
    const sweep = () => {
      queued = false;
      document.querySelectorAll<HTMLElement>(".pks-synthesis").forEach((b) => placeSynthesis(b));
      for (const box of document.querySelectorAll(".embedded-backlinks, .backlink-pane")) {
        for (const m of box.querySelectorAll(".search-result-file-match")) {
          const hide = isParentMatch(m.textContent);
          if (hide !== m.hasClass("pks-hidden")) m.toggleClass("pks-hidden", hide);
        }
        const results = Array.from(box.querySelectorAll(".search-result"));
        for (const r of results) {
          const ms = r.querySelectorAll(".search-result-file-match");
          const empty = ms.length > 0 && Array.from(ms).every((m) => m.hasClass("pks-hidden"));
          if (empty !== r.hasClass("pks-empty-result")) r.toggleClass("pks-empty-result", empty);
        }
        // a section header ("Pages · 1") lives in its first result; hide it when the whole section is hidden
        results.forEach((r, i) => {
          const heads = r.querySelector(".bd-heads");
          if (!heads) return;
          let all = true;
          for (let j = i; j < results.length && (j === i || !results[j].querySelector(".bd-heads")); j++) if (!results[j].hasClass("pks-empty-result")) { all = false; break; }
          if (all !== heads.hasClass("pks-hidden")) heads.toggleClass("pks-hidden", all);
        });
      }
    };
    const obs = new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(sweep); } });
    obs.observe(document.body, { childList: true, subtree: true });
    this.register(() => obs.disconnect());
  }

  onunload() {
    window.clearTimeout(this.showTimer);
    document.querySelectorAll(".pks-crumbs, .pks-synthesis").forEach((e) => e.remove());
  }

  /* ---- §7.2 model: which files are notes/pages, page info, graph ---- */
  /* The one rule for which files the plugin looks at. Notes: every markdown file outside
     SKIP_FOLDERS / SKIP_ROOT_FILES (pks-tasks scans these). Pages: notes that aren't daily notes
     (Tree, breadcrumbs, All pages, pks-children, pks-due, the wizard). */
  isNote(file: any): file is TFile {
    if (!(file instanceof TFile) || file.extension !== "md") return false;
    if (!file.path.includes("/")) return !SKIP_ROOT_FILES.includes(file.path);
    return !SKIP_FOLDERS.includes(file.path.split("/")[0]);
  }
  isDaily(file: TFile) { const d = this.dailyFolder(); return d ? file.path.startsWith(d + "/") : false; }
  isPage(file: any): file is TFile { return this.isNote(file) && !this.isDaily(file); }
  notes() { return this.app.vault.getMarkdownFiles().filter((f) => this.isNote(f)); }

  pageInfo(file) {
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
    const parents: string[] = [];
    for (const name of parseLinkValues(fm.parent)) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(name, file.path);
      if (dest) parents.push(dest.path);
    }
    return { path: file.path, name: file.basename, type: fm.type || "", parents, aliases: aliasList(fm.aliases != null ? fm.aliases : fm.alias), starred: isStarred(fm), mtime: file.stat.mtime, frontmatter: fm };
  }

  pages() { return this.app.vault.getMarkdownFiles().filter((f) => this.isPage(f)).map((f) => this.pageInfo(f)); }
  graph() { return buildGraph(this.pages()); }

  rootPath(g) {
    for (const r of g.roots) if (g.byPath.get(r).name === this.settings.rootName) return r;
    return null;
  }

  fileAt(path) { const f = this.app.vault.getAbstractFileByPath(path); return f instanceof TFile ? f : null; }
  linkTo(path, from) { const f = this.fileAt(path); return f ? this.app.metadataCache.fileToLinktext(f, from || "", true) : path; }

  /* ---- §7.3 refresh + live pks-* blocks ----
     Two kinds of events: vault content changed (data = true: notes edited, created, renamed,
     deleted) or only which note/view is open. Both are debounced together. The Tree and the
     breadcrumb bars redraw only when what they show changed (graph sig + open page + expanded
     state); All pages and the pks-* blocks redraw only on content changes. */
  /** true when vault content changed, not just which note is open */
  scheduleRefresh(data?: boolean) {
    if (data) this._dataDirty = true;
    if (this._t) clearTimeout(this._t);
    this._t = window.setTimeout(() => {
      this._t = null;
      const changed = !!this._dataDirty;
      this._dataDirty = false;
      this.refreshAll(changed);
    }, 250);
  }

  refreshAll(dataChanged?: boolean) {
    const g = this.graph();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view instanceof TreeView) leaf.view.refresh(g);
    if (dataChanged) {
      for (const leaf of this.app.workspace.getLeavesOfType(ALL_TYPE)) if (leaf.view instanceof AllPagesView) leaf.view.renderList();
      this.refreshBlocks();
    }
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!(leaf.view instanceof MarkdownView)) return;
      this.renderCrumbs(leaf.view, g);
      this.renderSynthesis(leaf.view).catch((e) => console.error("pks-hierarchy: synthesis panel", e));
    });
  }

  /* pks-* code blocks draw once when their note renders; Obsidian redraws them only when that
     note itself changes. Keep every live block here and redraw it when any note changes, so
     Children / Due soon / Tasks never go stale. A block leaves the set when its note unloads it. */
  registerBlock(lang: string, draw: (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => any) {
    this.registerMarkdownCodeBlockProcessor(lang, (source, el, ctx) => {
      const entry = { el, draw: () => { el.empty(); return draw(source, el, ctx); } };
      const child = new MarkdownRenderChild(el);
      child.onunload = () => { this.blocks.delete(entry); };
      ctx.addChild(child);
      this.blocks.add(entry);
      return entry.draw();
    });
  }

  refreshBlocks() {
    for (const b of this.blocks) {
      if (!b.el.isConnected) continue; // off-screen render or about to unload
      if (b.el.querySelector(".is-editing")) continue; // don't wipe a task being edited in place
      b.draw();
    }
  }

  saveExpanded() {
    this.settings.expanded = [...this.expanded];
    this.saveData({ expanded: this.settings.expanded, rootInit: !!this.settings.rootInit });
  }

  async activateTree(reveal) {
    let leaf: WorkspaceLeaf | null = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeftLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE, active: !!reveal });
    }
    if (reveal) this.app.workspace.revealLeaf(leaf);
  }

  /* ---- §7.4 daily notes, Today, stream, All pages ---- */
  dailyFolder() { return (this._dailyCfg || DAILY_DEFAULTS).folder; }
  async dailyConfig() {
    const cfg = { ...DAILY_DEFAULTS };
    try {
      const raw = JSON.parse(await this.app.vault.adapter.read(`${this.app.vault.configDir}/daily-notes.json`));
      for (const k of Object.keys(cfg)) if (typeof raw[k] === "string" && raw[k].trim()) cfg[k] = raw[k].trim();
    } catch (e) { /* defaults */ }
    cfg.folder = cfg.folder.replace(/^\/+|\/+$/g, "");
    this._dailyCfg = cfg;
    return cfg;
  }

  dailyPath(iso, cfg) {
    const name = moment(iso, "YYYY-MM-DD").format(cfg.format);
    return `${cfg.folder ? cfg.folder + "/" : ""}${name}.md`;
  }

  /* iso -> path for every existing daily note */
  dailyNotes(cfg) {
    const out = new Map();
    const pre = cfg.folder ? cfg.folder + "/" : "";
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.path.startsWith(pre)) continue;
      const m = moment(f.path.slice(pre.length, -3), cfg.format, true);
      if (m.isValid()) out.set(m.format("YYYY-MM-DD"), f.path);
    }
    return out;
  }

  async templateText(cfg) {
    if (!cfg.template) return "";
    const path = cfg.template.endsWith(".md") ? cfg.template : cfg.template + ".md";
    const f = this.fileAt(path);
    return f ? await this.app.vault.cachedRead(f) : "";
  }

  newDayText(iso, template) {
    const now = moment();
    const day = moment(iso + "T" + now.format("HH:mm:ss"));
    const title = day.format((this._dailyCfg || DAILY_DEFAULTS).format);
    return fillTemplate(template, title, (f) => day.format(f));
  }

  async createDaily(iso) {
    const cfg = await this.dailyConfig();
    const path = this.dailyPath(iso, cfg);
    const existing = this.fileAt(path);
    if (existing) return existing;
    const folder = path.split("/").slice(0, -1).join("/");
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const text = this.newDayText(iso, await this.templateText(cfg));
    const file = await this.app.vault.create(path, text);
    this.setTodayCreated(iso, path, text);
    return file;
  }

  /* Delete daily notes nobody wrote in (isUntouchedDay), like Roam, which never keeps an empty day.
   * Past days go unless open in a tab. Today goes only with `withToday` (the app is leaving, so the
   * phone is about to commit): then even an open today goes, and onShow brings it back. */
  /** returns the paths deleted */
  async cleanEmptyDays(opts: { withToday?: boolean } = {}): Promise<string[]> {
    const cfg = await this.dailyConfig();
    const template = await this.templateText(cfg);
    const today = todayISO();
    const open = new Set(this.app.workspace.getLeavesOfType("markdown").map((l) => (l.view as MarkdownView).file?.path));
    const removed: string[] = [];
    for (const [iso, path] of this.dailyNotes(cfg)) {
      if (iso > today || (iso === today ? !opts.withToday : open.has(path))) continue;
      const file = this.fileAt(path);
      if (!file || !isUntouchedDay(await this.app.vault.read(file), this.newDayText(iso, template))) continue;
      await this.app.vault.delete(file);
      removed.push(path);
    }
    return removed;
  }

  /* Hide/show handlers run one at a time, in order: a hide that comes while a reopen is still
   * creating today's file waits for it, then deletes it again. */
  onVisibility() {
    window.clearTimeout(this.showTimer);
    if (document.visibilityState === "hidden") {
      this.hideToday(); // synchronous: before iOS can freeze the app
      this.dayOp(() => this.onHide());
    } else {
      this.showTimer = window.setTimeout(() => this.dayOp(() => this.onShow()), SHOW_DELAY_MS);
      this.checkUpdates(); // iOS mostly resumes Obsidian rather than restarting it, so BRAT's startup check rarely runs
    }
  }

  /* Whether today's note is untouched, kept current from vault events so hideToday can decide
   * without awaiting anything. A generation number drops results of reads that a newer one replaced. */
  async refreshTodayState() {
    const gen = (this.todayGen = (this.todayGen || 0) + 1);
    const cfg = await this.dailyConfig();
    const iso = todayISO();
    const path = this.dailyPath(iso, cfg);
    const filled = this.newDayText(iso, await this.templateText(cfg));
    const file = this.fileAt(path);
    const untouched = !!file && isUntouchedDay(await this.app.vault.read(file), filled);
    if (gen === this.todayGen) { this.todayState = { iso, path, filled, untouched, exists: !!file }; this.todaySettled = gen; }
  }

  /* createDaily knows what it just wrote, so it records today's state at once: a hide that comes
   * before the refresh from the create event lands can still delete the new, untouched note. */
  setTodayCreated(iso: string, path: string, filled: string) {
    if (iso !== todayISO()) return;
    const gen = (this.todayGen = (this.todayGen || 0) + 1);
    this.todayState = { iso, path, filled, untouched: true, exists: true };
    this.todaySettled = gen;
  }

  onDayFileEvent(f: TAbstractFile) {
    const s = this.todayState;
    const tpl = (this._dailyCfg || DAILY_DEFAULTS).template;
    if (!s || f.path === s.path || f.path === (tpl.endsWith(".md") ? tpl : tpl + ".md")) this.refreshTodayState().catch(() => {});
  }

  /* The fast path of onHide. iOS can freeze Obsidian moments after it is hidden, and the phone's
   * Shortcut commits right then, so the delete is started with no await before it. Open editors
   * are checked through getViewData (it includes typing not yet saved); a day being edited in
   * the stream is left to onHide. Returns true when it started a delete. */
  hideToday() {
    const s = this.todayState;
    if (!s || s.iso !== todayISO()) return false;
    const file = this.fileAt(s.path);
    if (!file) return false;
    const ws = this.app.workspace;
    const leaves = ws.getLeavesOfType("markdown").filter((l) => (l.view as MarkdownView).file?.path === s.path);
    // A note created since the last settled read (another plugin or a URL opened it just now, and
    // the refresh from its create event hasn't landed) has no state yet: its open editor is all
    // there is to judge by, so it needs one. Without this, a note opened moments before leaving
    // was committed as an empty template, and collided with the same day made on another device.
    const fresh = !s.exists && this.todaySettled !== this.todayGen;
    if (fresh ? !leaves.length : !s.untouched) return false;
    if (leaves.some((l) => !isUntouchedDay((l.view as MarkdownView).getViewData(), s.filled))) return false;
    if (ws.getLeavesOfType(STREAM_TYPE).some((l) => (l.view as any).days?.get(s.iso)?.editing)) return false;
    this.todayState = { ...s, untouched: false };
    if (leaves.length) this.reopenToday = leaves;
    this.app.vault.delete(file).catch((e) => console.error("pks-hierarchy: empty-day cleanup", e));
    return true;
  }

  dayOp(fn: () => Promise<any>): Promise<any> {
    const run = (this.dayOps || Promise.resolve()).then(fn).catch((e) => console.error("pks-hierarchy: empty-day cleanup", e));
    this.dayOps = run;
    return run;
  }

  /* Leaving the app (the phone's Shortcut commits right after): drop untouched days, today too, so
   * an empty day never reaches git. Remember the tabs that showed today to reopen it on return. */
  async onHide() {
    const todayPath = this.dailyPath(todayISO(), await this.dailyConfig());
    const leaves = this.app.workspace.getLeavesOfType("markdown").filter((l) => (l.view as MarkdownView).file?.path === todayPath);
    const removed = await this.cleanEmptyDays({ withToday: true });
    if (removed.includes(todayPath) && leaves.length) this.reopenToday = leaves;
  }

  async onShow() {
    const leaves = this.reopenToday;
    this.reopenToday = null;
    if (!leaves) return;
    const file = await this.createDaily(todayISO());
    const live = new Set(this.app.workspace.getLeavesOfType("empty").concat(this.app.workspace.getLeavesOfType("markdown")));
    const spots = leaves.filter((l) => live.has(l) && !(l.view as MarkdownView).file);
    for (const l of spots.length ? spots : [this.app.workspace.getLeaf(false)]) await l.openFile(file);
  }

  /* today's note in the main area (created from the template if missing) */
  async openToday() {
    const file = await this.createDaily(todayISO());
    if (!file) return;
    const ws = this.app.workspace;
    const leaf = ws.getLeaf(false);
    await leaf.openFile(file);
    ws.setActiveLeaf(leaf, { focus: true });
    if (Platform.isMobile) ws.leftSplit.collapse();
    this.scheduleRefresh();
  }

  /* main area, never the sidebar; reuse an open stream tab */
  async openStream() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(STREAM_TYPE).find((l) => l.getRoot() === ws.rootSplit);
    if (!leaf) {
      leaf = ws.getLeaf(false);
      await leaf.setViewState({ type: STREAM_TYPE, active: true });
    }
    ws.setActiveLeaf(leaf, { focus: true });
    ws.revealLeaf(leaf);
    if (Platform.isMobile) ws.leftSplit.collapse();
    return leaf;
  }

  /* main area, reuse an open All pages tab */
  async openAllPages() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(ALL_TYPE).find((l) => l.getRoot() === ws.rootSplit);
    if (!leaf) {
      leaf = ws.getLeaf(false);
      await leaf.setViewState({ type: ALL_TYPE, active: true });
    }
    ws.setActiveLeaf(leaf, { focus: false });
    ws.revealLeaf(leaf);
    if (Platform.isMobile) ws.leftSplit.collapse();
    return leaf;
  }

  /* ---- §7.5 shortcuts (starred pages) ---- */
  async toggleStar(path: string, want?: boolean) {
    const f = this.fileAt(path);
    if (!f) return;
    await this.app.fileManager.processFrontMatter(f, (fm) => {
      const on = want == null ? !isStarred(fm) : want;
      if (on) fm.starred = true; else delete fm.starred;
    });
  }

  /* One-tap star toggle: outline when off, filled yellow when on. Flips at once (the note is
     rewritten in the background and the Tree's Shortcuts follow on the next refresh). */
  starButton(parent, path, starred, cls) {
    const b = parent.createSpan({ cls: "pks-star clickable-icon " + (cls || "") + (starred ? " is-starred" : ""), attr: { role: "button", "aria-label": starred ? "Remove from Shortcuts" : "Add to Shortcuts", "aria-pressed": String(!!starred) } });
    setIcon(b, "star");
    b.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      const on = !b.classList.contains("is-starred");
      b.classList.toggle("is-starred", on);
      b.setAttribute("aria-pressed", String(on));
      b.setAttribute("aria-label", on ? "Remove from Shortcuts" : "Add to Shortcuts");
      this.toggleStar(path, on);
    });
    b.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true }); // no long-press menu from the star
    return b;
  }

  withCurrent(checking: boolean, fn: (file: TFile) => void) {
    const f = this.app.workspace.getActiveFile();
    if (!f || !this.isPage(f)) return false;
    if (!checking) fn(f);
    return true;
  }

  openPath(path: string, newLeaf?: boolean) {
    const f = this.fileAt(path);
    if (f) this.app.workspace.getLeaf(!!newLeaf).openFile(f);
  }

  /* ---- §7.6 breadcrumbs bar ---- */
  /* Put the bar inside the scrolling document, just under the inline title,
     in both the editor (.cm-sizer) and reading view (.markdown-preview-sizer). */
  renderCrumbs(view, g) {
    const host = view.contentEl;
    if (!host) return;
    const file = view.file;
    const sizers = host.querySelectorAll(".cm-sizer, .markdown-preview-sizer");
    if (!file || !g.byPath.has(file.path)) { host.querySelectorAll(".pks-crumbs").forEach((b) => b.remove()); return; }
    sizers.forEach((sizer) => {
      let bar = sizer.querySelector(":scope > .pks-crumbs");
      if (!bar) {
        bar = document.createElement("div");
        bar.className = "pks-crumbs";
        const title = sizer.querySelector(".inline-title");
        let anchor = title;
        while (anchor && anchor.parentElement !== sizer) anchor = anchor.parentElement;
        if (anchor) anchor.after(bar); else sizer.prepend(bar);
      }
      const sig = g.sig + "|" + file.path;
      if (bar.dataset.sig === sig) return; // nothing it shows has changed
      bar.dataset.sig = sig;
      this.fillCrumbs(bar, file, g);
    });
  }

  fillCrumbs(outer, file, g) {
    outer.empty();
    const page = g.byPath.get(file.path);
    const bar = outer.createDiv({ cls: "pks-crumbs-main" });
    this.starButton(outer, file.path, page.starred, "pks-page-star");
    const line = bar.createDiv({ cls: "pks-crumb-line" });
    const chain = ancestorChain(file.path, g.byPath);
    if (!chain.length && page.name !== this.settings.rootName) {
      const b = line.createSpan({ cls: "pks-chip pks-warn", text: "Unfiled · set parent" });
      b.addEventListener("click", () => this.promptMove(file.path, false));
    }
    // Ancestors only: the page's own name is already the title right above the bar.
    chain.forEach((a, i) => {
      if (i) line.createSpan({ cls: "pks-sep", text: "›" });
      const s = line.createSpan({ cls: "pks-crumb", text: g.byPath.get(a).name });
      s.addEventListener("click", () => this.openPath(a));
    });
    if (!line.childElementCount) line.remove(); // Home: child chips only
    const others = page.parents.filter((q) => g.byPath.has(q)).slice(1);
    if (others.length) {
      const also = bar.createDiv({ cls: "pks-also", text: "also in: " });
      others.forEach((q, i) => {
        const s = also.createSpan({ cls: "pks-crumb", text: g.byPath.get(q).name });
        s.addEventListener("click", () => this.openPath(q));
        if (i < others.length - 1) also.appendText(", ");
      });
    }
    const kids = g.children.get(file.path) || [];
    const row = bar.createDiv({ cls: "pks-kids" });
    for (const k of kids.slice(0, 12)) {
      const c = row.createSpan({ cls: "pks-chip", text: g.byPath.get(k).name });
      c.addEventListener("click", () => this.openPath(k));
    }
    if (kids.length > 12) row.createSpan({ cls: "pks-chip pks-more", text: `+${kids.length - 12} more` });
    const add = row.createSpan({ cls: "pks-chip pks-addchip", text: "+ child" });
    add.addEventListener("click", () => this.promptNewChild(file.path));
  }

  /* ---- §7.7 tree actions and new pages ---- */
  nodeMenu(path, pos) {
    const file = this.fileAt(path);
    if (!file) return;
    const menu = new Menu();
    menu.addItem((i) => i.setTitle("New child page").setIcon("plus").onClick(() => this.promptNewChild(path)));
    menu.addItem((i) => i.setTitle("Expand branch").setIcon("chevrons-up-down").onClick(() => this.setBranch(path, true)));
    menu.addItem((i) => i.setTitle("Collapse branch").setIcon("chevrons-down-up").onClick(() => this.setBranch(path, false)));
    menu.addItem((i) => i.setTitle("Move to… (set parent)").setIcon("move").onClick(() => this.promptMove(path, false)));
    menu.addItem((i) => i.setTitle("Add another parent").setIcon("git-fork").onClick(() => this.promptMove(path, true)));
    const starred = isStarred((this.app.metadataCache.getFileCache(file) || {}).frontmatter);
    menu.addItem((i) => i.setTitle(starred ? "Remove from Shortcuts" : "Add to Shortcuts").setIcon("star").onClick(() => this.toggleStar(path, !starred)));
    menu.addItem((i) => i.setTitle("Open in new tab").setIcon("file-plus").onClick(() => this.openPath(path, true)));
    menu.addSeparator();
    this.app.workspace.trigger("file-menu", menu, file, "pks-tree");
    menu.showAtPosition(pos);
  }

  /* expand/collapse a page and everything below it; path null = whole tree */
  setBranch(path, open) {
    const g = this.graph();
    const targets = path ? [path, ...descendants(path, g.children)] : [...g.children.keys(), "__unfiled__"];
    for (const t of targets) open ? this.expanded.add(t) : this.expanded.delete(t);
    this.saveExpanded();
    this.refreshAll();
  }

  inferChildType(parentPath) {
    const g = this.graph();
    const counts: Record<string, number> = {};
    for (const k of g.children.get(parentPath) || []) {
      const t = g.byPath.get(k)?.type;
      if (t && t !== "hub") counts[t] = (counts[t] || 0) + 1;
    }
    let best = "note", n = 0;
    for (const [t, c] of Object.entries(counts)) if (c > n) { best = t; n = c; }
    return best;
  }

  promptNewChild(parentPath) {
    const parentName = parentPath ? this.fileAt(parentPath)?.basename : null;
    new TextPrompt(this.app, parentName ? `New page under ${parentName}` : "New page", "Page name", (name) => this.createChild(parentPath, name)).open();
  }

  async createChild(parentPath, rawName) {
    const name = sanitizeName(rawName);
    if (!name) return;
    const type = parentPath ? this.inferChildType(parentPath) : "note";
    const matches = findNameMatches(name, this.pages());
    if (!matches.length) return this.createPage(parentPath, name, type, []);
    this.askCollision({
      name, matches, parentPath, newType: type,
      onSame: (path, addParent) => this.useExisting(path, parentPath, addParent),
      onDifferent: async (newName, renames) => {
        await this.qualifyExisting(name, renames);
        await this.createPage(parentPath, newName, type, this.aliasFor(name, newName));
      },
    });
  }

  async createPage(parentPath, name, type, aliases) {
    const folder = this.settings.pagesFolder;
    const path = `${folder}/${name}.md`;
    if (this.fileAt(path)) { new Notice(`"${name}" already exists — opening it.`); this.openPath(path); return; }
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const lines = ["---"];
    lines.push(`type: ${type}`);
    if (parentPath) lines.push(`parent: "[[${this.linkTo(parentPath, path)}]]"`);
    lines.push(`created: ${todayISO()}`);
    if (aliases && aliases.length) lines.push(`aliases: [${aliases.join(", ")}]`);
    lines.push("---", "", "");
    this.creating.add(path);
    const file = await this.app.vault.create(path, lines.join("\n"));
    if (parentPath) { this.expanded.add(parentPath); this.saveExpanded(); }
    await this.app.workspace.getLeaf(false).openFile(file);
    setTimeout(() => this.creating.delete(path), 3000);
  }

  /* ---- §7.8 name collisions ---- */
  describePage(m) {
    const under = m.parents.map((q) => this.fileAt(q)?.basename).filter(Boolean);
    return `type: ${m.type || "none"}, ${under.length ? "under " + under.join(", ") : "unfiled"}`;
  }

  /* would the vault be collision-free after creating newName (and renaming)? exceptPath = the wizard's own empty page */
  collisionError(base, newName, renames, exceptPath) {
    if (!newName) return "Enter a name.";
    if (renames.some((r) => !r.newName)) return "Enter a name for the existing page.";
        const after: NameEntry[] = this.pages().filter((p) => p.path !== exceptPath).map((p) => {
      const r = renames.find((x) => x.path === p.path);
      return r ? Object.assign({}, p, { name: r.newName, aliases: [...p.aliases, base] }) : p;
    });
        const fresh: NameEntry = { path: "\u0000new", name: newName, aliases: [] };
    const taken = findNameMatches(newName, after).concat(renames.flatMap((r) => findNameMatches(r.newName, after.concat([fresh]), r.path)));
    if (taken.length) return `“${taken[0].name}” is taken — pick another qualifier (people: surname or context).`;
    const withAlias = findCollisions(after.concat([Object.assign({}, fresh, { aliases: [base] })]));
    if (withAlias.length && findCollisions(after.concat([fresh])).length) return `Still clashes with “${withAlias[0].names.join("”, “")}”.`;
    return null;
  }

  /* alias the new page with the plain name only if every holder of that name is a qualified sibling */
  aliasFor(base: string, newName: string) {
    if (norm(newName) === norm(base)) return [];
        const after: NameEntry[] = [...this.pages(), { path: "\u0000new", name: newName, aliases: [base] }];
    return findCollisions(after).some((c) => c.key === norm(base)) ? [] : [base];
  }

  askCollision({ name, matches, parentPath, newType, exceptPath, onSame, onDifferent }:
    Pick<CollisionOpts, "name" | "matches" | "parentPath" | "newType" | "onSame" | "onDifferent"> & { exceptPath?: string }) {
    const base = splitQualified(name).base;
    new CollisionModal(this.app, {
      name, matches, parentPath, newType,
      parentName: parentPath ? this.fileAt(parentPath)?.basename : null,
      describe: (m) => this.describePage(m),
      validate: (newName, renames) => this.collisionError(base, newName, renames, exceptPath),
      onSame, onDifferent,
    }).open();
  }

  async useExisting(path: string, parentPath: string | null, addParent: boolean) {
    if (addParent && parentPath) await this.setParent(path, parentPath, true);
    this.openPath(path);
  }

  /* rename existing pages to their qualified names (Obsidian rewrites links), alias them with the
     plain name, and keep the old link text visible: [[Mercury (bank)|Mercury]] */
  async qualifyExisting(base: string, renames: Rename[]) {
    for (const r of renames) {
      const file = this.fileAt(r.path);
      if (!file) continue;
      const dest = `${file.parent ? file.parent.path + "/" : ""}${r.newName}.md`.replace(/^\//, "");
      const linkers = await this.plainLinkers(file); // before the rename, while the links still read [[Old]]
      await this.app.fileManager.renameFile(file, dest);
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        const cur = aliasList(fm.aliases);
        if (!cur.some((a) => norm(a) === norm(base))) cur.push(base);
        fm.aliases = cur;
      });
      await this.showLinksAs(file, base, linkers);
    }
    return renames.length;
  }

  /* the notes whose body links to `file` as a plain [[Name]]: the links a rename turns into [[New Name]] */
  async plainLinkers(file: TFile): Promise<string[]> {
    const link = `[[${file.basename}]]`;
    const out: string[] = [];
    for (const [from, to] of Object.entries(this.app.metadataCache.resolvedLinks || {})) {
      const f = to[file.path] ? this.fileAt(from) : null;
      if (f && splitFrontmatter(await this.app.vault.cachedRead(f)).body.includes(link)) out.push(from);
    }
    return out;
  }

  /* after a rename, turn plain [[New Name]] links in bodies (not frontmatter) into [[New Name|display]].
     Obsidian rewrites links in the background after renameFile returns (seconds on a slow device), so
     each note is retried until its [[New Name]] shows up, for up to 10 s. */
  async showLinksAs(file: TFile, display: string, linkers: string[]) {
    const target = file.basename;
    const plain = `[[${target}]]`;
    const re = new RegExp(`\\[\\[${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\]`, "g");
    const pending = new Set(linkers);
    for (let tries = 0; pending.size && tries < 40; tries++) {
      if (tries) await sleep(250);
      for (const src of [...pending]) {
        const f = this.fileAt(src);
        if (!f) { pending.delete(src); continue; }
        await this.app.vault.process(f, (data) => {
          const { fm, body } = splitFrontmatter(data);
          if (!body.includes(plain)) return data;
          pending.delete(src);
          return fm + body.replace(re, `[[${target}|${display}]]`);
        });
      }
    }
  }

  /* ---- §7.9 moving pages (set / add parent) ---- */
  promptMove(path: string, addOnly: boolean) {
    const g = this.graph();
    const banned = descendants(path, g.children);
    banned.add(path);
    const items: PickItem[] = [];
    if (!addOnly) items.push({ label: "— No parent (unfiled) —", file: null });
    for (const p of g.byPath.values()) if (!banned.has(p.path)) items.push({ label: p.name, file: p.path });
    new PagePicker(this.app, items, addOnly ? "Add a parent…" : "Move under…", (item) => this.setParent(path, item.file, addOnly)).open();
  }

  async setParent(path: string, parentPath: string | null, addOnly: boolean) {
    const file = this.fileAt(path);
    if (!file) return;
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const link = parentPath ? `[[${this.linkTo(parentPath, path)}]]` : null;
      if (!link) { delete fm.parent; return; }
      if (addOnly) {
        const cur = fm.parent == null ? [] : Array.isArray(fm.parent) ? fm.parent : [fm.parent];
        if (!cur.includes(link)) cur.push(link);
        fm.parent = cur.length === 1 ? cur[0] : cur;
      } else fm.parent = link;
    });
    if (parentPath) { this.expanded.add(parentPath); this.saveExpanded(); }
    new Notice(parentPath ? `${file.basename} → ${this.fileAt(parentPath)?.basename}` : `${file.basename} is now unfiled`);
  }

  /* ---- §7.10 new-page wizard ---- */
  /* a page created empty (e.g. by tapping an unresolved [[link]]) */
  onCreate(file) {
    if (!this.ready || !(file instanceof TFile) || file.extension !== "md") return;
    if (this.creating.has(file.path) || !this.isPage(file)) return;
    setTimeout(async () => {
      if (this.creating.has(file.path)) return;
      const f = this.fileAt(file.path);
      if (!f) return;
      const text = await this.app.vault.read(f);
      if (text.trim()) return; // arrived with content (sync, Claude) — leave it alone
      if (this.app.workspace.getActiveFile()?.path !== f.path) return;
      this.runWizard(f);
    }, 500);
  }

  runWizard(file) {
    const g = this.graph();
    const items: PickItem[] = [{ label: "— Skip (leave unfiled) —", file: null }];
    for (const p of g.byPath.values()) if (p.path !== file.path) items.push({ label: p.name, file: p.path });
    new PagePicker(this.app, items, `Parent for "${file.basename}"…`, (item) => {
      const typeItems = this.settings.types.map((t) => ({ label: t, file: t }));
      const defaultType = item.file ? this.inferChildType(item.file) : "note";
      typeItems.sort((a, b) => (a.label === defaultType ? -1 : b.label === defaultType ? 1 : 0));
      new PagePicker(this.app, typeItems, `Type (default: ${defaultType})…`, (t) => this.finishWizard(file, item.file, t.file || defaultType)).open();
    }).open();
  }

  async finishWizard(file: TFile, parentPath: string | null, type: string) {
    const fill = async (f: TFile, aliases?: string[]) => {
      await this.app.fileManager.processFrontMatter(f, (fm) => {
        fm.type = type;
        if (parentPath) fm.parent = `[[${this.linkTo(parentPath, f.path)}]]`;
        fm.created = todayISO();
        if (aliases && aliases.length) fm.aliases = aliases;
      });
    };
    const name = file.basename;
    const matches = findNameMatches(name, this.pages(), file.path);
    if (!matches.length) return fill(file);
    this.askCollision({
      name, matches, parentPath, newType: type, exceptPath: file.path,
      onSame: async (path, addParent) => {
        // the empty page was a duplicate: point links at the existing page, then drop it
        const target = this.fileAt(path);
        if (!target) return;
        const sources = Object.entries(this.app.metadataCache.resolvedLinks || {}).filter(([, to]) => to[file.path]).map(([from]) => from);
        const re = new RegExp(`\\[\\[${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\|[^\\]]*)?\\]\\]`, "gi");
        for (const src of sources) {
          const f = this.fileAt(src);
          if (f && f.path !== file.path) await this.app.vault.process(f, (d) => d.replace(re, (_, disp) => `[[${target.basename}${disp || "|" + name}]]`));
        }
        await this.app.vault.delete(file);
        await this.useExisting(path, parentPath, addParent);
      },
      onDifferent: async (newName, renames) => {
        await this.qualifyExisting(name, renames);
        const dest = `${file.parent ? file.parent.path + "/" : ""}${newName}.md`.replace(/^\//, "");
        const linkers = norm(newName) !== norm(name) ? await this.plainLinkers(file) : [];
        if (norm(newName) !== norm(name)) {
          this.creating.add(dest);
          await this.app.fileManager.renameFile(file, dest);
          setTimeout(() => this.creating.delete(dest), 3000);
        }
        await fill(file, this.aliasFor(name, newName).filter((a) => a !== file.basename));
        if (linkers.length) await this.showLinksAs(file, name, linkers);
      },
    });
  }

  /* ---- §7.11 block references ---- */
  copyBlockRef(editor, view) {
    const file = view.file;
    if (!file) return;
    const lineNo = editor.getCursor().line;
    const text = editor.getLine(lineNo);
    if (!text.trim()) { new Notice("Put the cursor on a line with text."); return; }
    const m = text.match(/\s\^([A-Za-z0-9-]+)\s*$/);
    const id = m ? m[1] : randomId();
    if (!m) editor.setLine(lineNo, `${text.replace(/\s+$/, "")} ^${id}`);
    const link = `[[${this.app.metadataCache.fileToLinktext(file, "", true)}#^${id}]]`;
    navigator.clipboard.writeText(link).then(() => new Notice(`Copied ${link}`), () => new Notice(link));
  }

  /* ---- §7.12 code blocks: pks-children, pks-due, pks-tasks ---- */
  linkEl(parent, path, from) {
    const name = this.fileAt(path)?.basename || path;
    const a = parent.createEl("a", { cls: "internal-link", text: name, href: name });
    a.addEventListener("click", (e) => { e.preventDefault(); this.app.workspace.openLinkText(this.linkTo(path, from), from, e.ctrlKey || e.metaKey); });
    return a;
  }

  renderChildren(source, el, ctx) {
    const opts = parseOptions(source);
    const g = this.graph();
    const target = opts.of ? this.app.metadataCache.getFirstLinkpathDest(parseLinkValues(opts.of)[0] || "", ctx.sourcePath)?.path : ctx.sourcePath;
    const kids = (target && g.children.get(target)) || [];
    el.addClass("pks-block");
    if (!kids.length) { el.createDiv({ cls: "pks-empty", text: "No child pages yet — add one with + in the Tree." }); return; }
    const fields = (opts.fields || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!fields.length) {
      const ul = el.createEl("ul");
      for (const k of kids) {
        const li = ul.createEl("li");
        this.linkEl(li, k, ctx.sourcePath);
        const n = (g.children.get(k) || []).length;
        if (n) li.createSpan({ cls: "pks-count", text: ` (${n})` });
      }
      return;
    }
    const table = el.createEl("table", { cls: "pks-table" });
    const head = table.createEl("tr");
    head.createEl("th", { text: "Page" });
    for (const f of fields) head.createEl("th", { text: f });
    for (const k of kids) {
      const tr = table.createEl("tr");
      this.linkEl(tr.createEl("td"), k, ctx.sourcePath);
      const fm = g.byPath.get(k)?.frontmatter;
      for (const f of fields) {
        const v = fm?.[f];
        tr.createEl("td", { text: v == null ? "" : Array.isArray(v) ? v.join(", ") : String(toISODate(v) || v) });
      }
    }
  }

  /* Due soon: frontmatter dates (collectDue) plus open tasks with `due:` (taskDue), which are also
     the ones a vault's reminders workflow pushes to the phone. Overdue tasks stay listed until checked off. */
  async renderDue(source, el, ctx) {
    const opts = parseOptions(source);
    const days = parseInt(opts.days || "14", 10);
    const today = todayISO();
        const items: { date: string, path: string, name: string, inDays: number, label: string }[] = collectDue(this.pages(), today, days).map((it) => ({ ...it, label: it.key.replace(/_/g, " ") }));
    for (const f of this.notes()) {
      const open = (this.app.metadataCache.getFileCache(f)?.listItems || []).filter((li) => li.task === " ");
      if (!open.length) continue;
      const lines = (await this.app.vault.cachedRead(f)).split("\n");
      for (const li of open) {
        const due = taskDue(taskText(lines[li.position.start.line]) || "");
        if (!due) continue;
        const inDays = dayDiff(today, due.date);
        if (inDays > days) continue;
        const what = due.text.replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, "$2") || "task";
        items.push({ date: due.date, path: f.path, name: f.basename, inDays, label: what + (due.time === "09:00" ? "" : ` at ${due.time}`) });
      }
    }
    items.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    el.empty();
    el.addClass("pks-block");
    if (!items.length) { el.createDiv({ cls: "pks-empty", text: `Nothing due in the next ${days} days.` }); return; }
    const ul = el.createEl("ul");
    for (const it of items) {
      const li = ul.createEl("li", { cls: it.inDays < 0 ? "pks-overdue" : "" });
      li.createSpan({ cls: "pks-date", text: it.date });
      li.appendText(" · ");
      this.linkEl(li, it.path, ctx.sourcePath);
      const when = it.inDays === 0 ? "today" : it.inDays < 0 ? `${-it.inDays}d overdue` : `in ${it.inDays}d`;
      li.createSpan({ cls: "pks-meta", text: ` — ${it.label}, ${when}` });
    }
  }

  /* Open tasks of every *other* note: the block's own note already shows its tasks above it. */
  async renderTasks(source, el, ctx) {
    const opts = parseOptions(source);
    const limit = parseInt(opts.limit || "50", 10);
    el.addClass("pks-block");
    const groups: { file: TFile, tasks: { line: number, raw: string, text: string }[] }[] = [];
    let total = 0;
    for (const f of this.notes()) {
      if (f.path === ctx.sourcePath) continue;
      const cache = this.app.metadataCache.getFileCache(f);
      const open = (cache?.listItems || []).filter((li) => li.task === " ");
      if (!open.length) continue;
      const lines = (await this.app.vault.cachedRead(f)).split("\n");
      groups.push({ file: f, tasks: open.map((li) => { const n = li.position.start.line; return { line: n, raw: lines[n] || "", text: taskText(lines[n]) ?? "" }; }) });
      total += open.length;
    }
    el.empty(); // after the awaits: two overlapping redraws must not both append their rows
    if (!total) { el.createDiv({ cls: "pks-empty", text: "No open tasks in other notes." }); return; }
    groups.sort((a, b) => b.file.stat.mtime - a.file.stat.mtime);
    let shown = 0;
    for (const grp of groups) {
      if (shown >= limit) break;
      const h = el.createDiv({ cls: "pks-task-file" });
      this.linkEl(h, grp.file.path, ctx.sourcePath);
      const ul = el.createEl("ul", { cls: "contains-task-list" });
      for (const t of grp.tasks) {
        if (shown++ >= limit) break;
        this.taskRow(ul, grp.file, t);
      }
    }
  }

  /* one row of a pks-tasks block: the checkbox ticks the task; tapping the text edits it in place
     (Roam Backlinks style: text box + Save / Cancel) and writes back to that line of the source note */
  taskRow(ul, file, t) {
    const li = ul.createEl("li", { cls: "task-list-item pks-task" });
    const cb = li.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox" });
    const txt = li.createSpan({ cls: "pks-task-text" });
    const show = () => { txt.setText(" " + (t.text.replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, "$2") || "(empty)")); };
    show();
    // keep taps away from the editor around the block (Live Preview would jump into the code block)
    for (const ev of ["mousedown", "click", "pointerdown", "touchstart"]) li.addEventListener(ev, (e) => e.stopPropagation());
    // write a change to the task's line; returns false if the line can't be found any more
    const write = async (fn) => {
      let ok = false;
      await this.app.vault.process(file, (data) => {
        const ls = data.split("\n");
        const i = findTaskLine(ls, t.line, t.raw);
        if (i < 0) return data;
        const next = fn(ls[i]);
        if (next == null) return data;
        ls[i] = next; t.line = i; t.raw = next; ok = true;
        return ls.join("\n");
      });
      if (!ok) new Notice(`That task changed in ${file.basename} — open the note to edit it.`);
      return ok;
    };
    cb.addEventListener("change", async () => {
      if (await write((l) => l.replace(/\[ \]/, "[x]"))) li.addClass("is-checked");
      else cb.checked = false;
    });
    txt.addEventListener("click", (e) => {
      e.preventDefault();
      if (li.hasClass("is-editing") || li.hasClass("is-checked")) return;
      li.addClass("is-editing");
      txt.hide();
      const box = li.createDiv({ cls: "pks-task-edit" });
      const ta = box.createEl("textarea", { cls: "pks-task-input" });
      ta.value = t.text;
      ta.setAttribute("rows", "1");
      ta.setAttribute("enterkeyhint", "done");
      ta.setAttribute("autocapitalize", "sentences");
      const fit = () => { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; };
      const bar = box.createDiv({ cls: "pks-task-buttons" });
      const save = bar.createEl("button", { cls: "mod-cta", text: "Save" });
      const cancel = bar.createEl("button", { text: "Cancel" });
      const close = () => { box.remove(); txt.show(); li.removeClass("is-editing"); };
      const commit = async () => {
        const v = ta.value.replace(/\s*\n\s*/g, " ").trim();
        if (v === t.text.trim()) { close(); return; }
        save.disabled = true;
        if (await write((l) => setTaskText(l, v))) t.text = taskText(t.raw) ?? v;
        show(); close();
      };
      ta.addEventListener("input", fit);
      ta.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); commit(); }
        else if (ev.key === "Escape") { ev.preventDefault(); close(); }
      });
      save.addEventListener("click", (ev) => { ev.preventDefault(); commit(); });
      cancel.addEventListener("click", (ev) => { ev.preventDefault(); close(); });
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      requestAnimationFrame(fit);
    });
  }

  /* ---- §7.13 updates sooner (BRAT) ----
   * Ask BRAT, when it's installed, to install new releases now: 10 s after startup and whenever the
   * app comes back, at most every 5 minutes (one GitHub API call each, well under its limit). Uses
   * BRAT's own update call (not a public API), so if a BRAT version renames it this does nothing and
   * BRAT's own startup check still runs.
   * Returns whether it asked. */
  checkUpdates(now = Date.now()): boolean {
    const brat = (this.app as any).plugins?.plugins?.["obsidian42-brat"];
    const run = brat?.betaPlugins?.checkForPluginUpdatesAndInstallUpdates;
    if (typeof run !== "function" || now - this.lastUpdateCheck < UPDATE_CHECK_EVERY_MS) return false;
    this.lastUpdateCheck = now;
    Promise.resolve(run.call(brat.betaPlugins, false)).catch((e) => console.error("pks-hierarchy: BRAT update check", e));
    return true;
  }

  /* ---- §7.14 synthesis panel ----
   * Like linked references, a page can end with a Synthesis section: a summary of what the notes
   * linking to it say, written and kept current by an agent, never edited by hand. It lives outside
   * the page (§2.6) so agent and person never write the same file, and the hidden folder keeps its
   * links out of the Tree, backlinks and search. Shown read-only, with a mark when notes linking to
   * the page have come, gone, or changed what they say about it since it was written. */
  synthesisPath(file: TFile): string { return `${this.settings.synthesisFolder}/${file.basename}.md`; }

  /** notes whose body (not frontmatter) links to `file`, sorted */
  linkingNotes(file: TFile): string[] {
    const mc = this.app.metadataCache, out: string[] = [];
    for (const [src, dests] of Object.entries(mc.resolvedLinks)) {
      if (src === file.path || !dests[file.path]) continue;
      const f = this.app.vault.getAbstractFileByPath(src);
      if (!this.isNote(f)) continue;
      const links = mc.getFileCache(f)?.links || [];
      if (links.some((l) => mc.getFirstLinkpathDest(getLinkpath(l.link), src)?.path === file.path)) out.push(src);
    }
    return out.sort();
  }

  async renderSynthesis(view: MarkdownView) {
    const host = view.contentEl, file = view.file;
    const drop = () => host.querySelectorAll(".pks-synthesis").forEach((e) => e.remove());
    if (!file || !this.isPage(file)) return drop();
    const text = await this.app.vault.adapter.read(this.synthesisPath(file)).catch(() => null);
    if (view.file !== file) return; // another note opened while reading
    if (text === null) return drop();
    const syn = parseSynthesis(text);
    const texts = new Map<string, string>();
    for (const p of syn.inputs) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile && syn.hashes[p]) texts.set(p, await this.app.vault.cachedRead(f));
    }
    if (view.file !== file) return;
    const drift = synthesisDrift(syn, this.linkingNotes(file), (p) => texts.has(p) ? synthesisFingerprint(texts.get(p)!, file.basename) : null);
    const sig = [file.path, drift.added.join("|"), drift.removed.join("|"), drift.changed.join("|"), text].join("\n");
    host.querySelectorAll<HTMLElement>(".cm-sizer, .markdown-preview-sizer").forEach((sizer) => {
      let box = sizer.querySelector<HTMLElement>(":scope > .pks-synthesis");
      if (!box) box = sizer.createDiv({ cls: "pks-synthesis" });
      placeSynthesis(box);
      if (box.dataset.sig === sig) return; // nothing it shows has changed
      box.dataset.sig = sig;
      this.fillSynthesis(box, file, syn, drift);
    });
  }

  fillSynthesis(box: HTMLElement, file: TFile, syn: Synthesis, drift: { added: string[], removed: string[], changed: string[] }) {
    const old = this.synthComps.get(box);
    if (old) this.removeChild(old);
    box.empty();
    box.toggleClass("is-folded", this.synthFolded.has(file.path));
    const head = box.createDiv({ cls: "pks-synthesis-head" });
    head.createSpan({ cls: "pks-synthesis-title", text: "Synthesis" });
    const n = syn.inputs.length;
    head.createSpan({ cls: "pks-synthesis-meta", text: `by Claude · ${syn.updated.slice(0, 10) || "undated"} · from ${n} note${n === 1 ? "" : "s"}` });
    const changed = drift.added.length + drift.removed.length + drift.changed.length;
    if (changed) {
      const chip = head.createSpan({ cls: "pks-chip pks-warn pks-synthesis-stale", text: `${changed} note${changed === 1 ? "" : "s"} changed since` });
      chip.title = [...drift.added.map((p) => "+ " + p), ...drift.removed.map((p) => "− " + p), ...drift.changed.map((p) => "~ " + p)].join("\n");
    }
    head.addEventListener("click", () => {
      const folded = !box.hasClass("is-folded");
      box.toggleClass("is-folded", folded);
      if (folded) this.synthFolded.add(file.path); else this.synthFolded.delete(file.path);
    });
    const body = box.createDiv({ cls: "pks-synthesis-body markdown-rendered" });
    const comp = this.addChild(new Component());
    this.synthComps.set(box, comp);
    MarkdownRenderer.render(this.app, syn.body, body, file.path, comp);
    // rendered links don't navigate by themselves outside a note's own view
    body.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a.internal-link");
      if (!a) return;
      e.preventDefault();
      this.app.workspace.openLinkText(a.getAttribute("data-href") || a.textContent || "", file.path, false);
    });
  }

  /** a page renamed: take its synthesis file along */
  async moveSynthesis(f: TAbstractFile, oldPath: string) {
    if (!(f instanceof TFile) || f.extension !== "md") return;
    const oldName = (oldPath.split("/").pop() || "").replace(/\.md$/, "");
    if (oldName === f.basename) return;
    const a = this.app.vault.adapter, from = `${this.settings.synthesisFolder}/${oldName}.md`, to = this.synthesisPath(f);
    if (await a.exists(from) && !(await a.exists(to))) await a.rename(from, to);
  }
}

/* Keep a synthesis panel right above the page's linked references (Obsidian adds those later and
   redraws them, so this runs from the backlinks sweep too); without them, last in the page. */
function placeSynthesis(box: HTMLElement) {
  const sizer = box.parentElement;
  if (!sizer) return;
  const refs = sizer.querySelector(":scope > .embedded-backlinks");
  if (refs) { if (box.nextElementSibling !== refs) refs.before(box); }
  else if (box.nextElementSibling) sizer.appendChild(box);
}

/* ==================== §8 Exports (_core = pure helpers for test/unit.mts) ==================== */
export default PksHierarchy;
/** pure helpers, for the unit tests */
export const _core = { isParentMatch, shortDay, parseLinkValues, buildGraph, ancestorChain, descendants, parseOptions, toISODate, dayDiff, collectDue, sanitizeName, todayISO, splitFrontmatter, fillTemplate, streamDays, caretOffset, isUntouchedDay, splitQualified, qualifiedName, findNameMatches, findCollisions, aliasList, isStarred, shortcutList, filterPages, relTime, taskText, setTaskText, findTaskLine, taskDue, parseSynthesis, synthesisDrift, bodyLinks, linkingBlocks, synthesisFingerprint, synthesisLinkIndex, synthesisProblems };
