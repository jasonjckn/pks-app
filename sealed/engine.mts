// Encrypted git bundles. Each device has its own readable git repo; what travels is sealed/, a set of
// uniquely named encrypted files that are never rewritten, so whatever carries the folder never has to merge.
//
// - History: an ordinary git repo of the readable notes (gitdir), which never leaves the device.
// - Transport: each sync adds at most one file to sealed/: AES-256-GCM over a git pack plus the commits it
//   needs, its name authenticated. A file that doesn't open yet, or whose commits are missing, waits.
// - One history: heads nobody built on are merged in sorted order into a commit fixed by its parents, so
//   two devices merging the same heads make the same commit.
// - Everything that decides what a tree holds (merge, ignore rules, clashing names) is a pure function of
//   trees, so every device decides alike.
// - Killed at any point: state is two files written in turn, git objects and sealed files appear by a
//   rename to a free name, and a note being overwritten in place is named in a journal first.
import * as git from "isomorphic-git";
import diff3Merge from "diff3"; // this and ignore are isomorphic-git's own dependencies
import ignoreModule from "ignore";
import type { promises as FsPromises } from "node:fs";
import * as path from "node:path/posix";

export type Fs = { promises: typeof FsPromises };
export type Tree = Map<string, string>; // path -> blob oid, with "*" after it when executable
interface Header { commits: string[]; needs: string[]; heads: string[]; replaces: string[] }
/** head: the commit the folder matches. shared: commits some sealed file holds. replaced: files a full pack covers. */
interface State { head: string | null; heads: string[]; shared: string[]; imported: string[]; replaced: string[] }
export interface Options {
  fs: Fs; dir: string; gitdir: string; sealed: string; key: CryptoKey; now: () => number;
  /** The file system keeps the executable bit and its rename replaces an existing file. False on the phone. */
  posix: boolean;
  union?: (path: string) => boolean; compactAfter?: number;
  /** How coarse the file system's times can be, in ms: a file changed more recently than this is read again next time. */
  timeGrain?: number;
}
/** What every device of a vault must agree on, or their merges differ: daily notes keep both sides' lines. */
export const POLICY = { union: (p: string) => p.startsWith("Daily/") };
export interface Report { unreadable: string[]; waiting: string[]; deferred: string[]; conflicts: string[]; sealed: string | null; head: string | null }
export class WrongPassword extends Error { constructor() { super("wrong password"); } }

const ignore = ignoreModule.default; // the function itself, under the name its types give it
const te = new TextEncoder(), td = new TextDecoder();
const EXT = ".sgb", KEY_FILE = "key.json", ITERATIONS = 600_000, CHECK = "sealed-key-check-v1";
const SKIP = new Set([".git", ".trash", ".DS_Store"]), TIME_GRAIN = 2000;
const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "");
const oidOf = (v: string) => v.slice(0, 40), isExec = (v?: string) => !!v && v.length > 40;
const entry = (oid: string, exec: boolean) => (exec ? `${oid}*` : oid);
const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");

// ---- sealing: the file's name is authenticated, so a renamed or swapped file doesn't open

async function seal(key: CryptoKey, name: string, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(name) }, key, plain as BufferSource);
  return Buffer.concat([iv, new Uint8Array(ct)]);
}
async function open(key: CryptoKey, name: string, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) as BufferSource, additionalData: te.encode(name) }, key, data.slice(12) as BufferSource));
}
async function derive(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function createKey(fs: Fs, sealed: string, password: string, iterations = ITERATIONS): Promise<CryptoKey> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), key = await derive(password, salt, iterations);
  const check = await seal(key, KEY_FILE, te.encode(CHECK));
  await fs.promises.mkdir(sealed, { recursive: true });
  await fs.promises.writeFile(path.join(sealed, KEY_FILE), JSON.stringify({ iterations, salt: Buffer.from(salt).toString("base64"), check: Buffer.from(check).toString("base64") }), { flag: "wx" });
  return key;
}
export async function openKey(fs: Fs, sealed: string, password: string): Promise<CryptoKey> {
  const c = JSON.parse(await fs.promises.readFile(path.join(sealed, KEY_FILE), "utf8")) as { iterations: number; salt: string; check: string };
  if (!(c.iterations >= 100_000 && c.iterations <= 10_000_000)) throw new Error("key.json: bad iteration count"); // the file is not trusted
  const key = await derive(password, Buffer.from(c.salt, "base64"), c.iterations);
  try { await open(key, KEY_FILE, Buffer.from(c.check, "base64")); } catch { throw new WrongPassword(); }
  return key;
}

// ---- merge policy: pure functions of file maps and texts

/** Every line of both sides, the lines they share once. */
export function unionLines(a: string[], b: string[]): string[] {
  const n = a.length, m = b.length, len = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push(a[i++]); j++; } else if (len[i + 1][j] >= len[i][j + 1]) out.push(a[i++]); else out.push(b[j++]);
  }
  return [...out, ...a.slice(i), ...b.slice(j)];
}
/** null = both sides changed the same lines and union is off. No base: only union can merge. */
export function mergeText(base: string | null, a: string, b: string, union: boolean): string | null {
  if (base === null) return union ? unionLines(a.split("\n"), b.split("\n")).join("\n") : null;
  const out: string[] = [];
  for (const r of diff3Merge(a.split("\n"), base.split("\n"), b.split("\n")) as { ok?: string[]; conflict?: { a: string[]; o: string[]; b: string[] } }[]) {
    if (r.ok) out.push(...r.ok);
    else if (union || r.conflict!.o.length === 0) out.push(...unionLines(r.conflict!.a, r.conflict!.b));
    else return null;
  }
  return out.join("\n");
}
const utf8 = (b: Uint8Array): string | null => { try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b); } catch { return null; } };
const same = (a: Tree, b: Tree) => a.size === b.size && [...a].every(([p, o]) => b.get(p) === o);
const copyName = (p: string, v: string, n = 1) => { const ext = path.extname(p); return `${p.slice(0, p.length - ext.length)} (conflict ${v.slice(0, 7)}${n > 1 ? ` ${n}` : ""})${ext}`; };

/** Git's ignore rules, from the vault's own .gitignore files (never the device's global ones: devices must agree). */
export class IgnoreRules {
  private all = ignore({ ignorecase: false });
  /** One list for the whole vault: a nested file's lines are rewritten as seen from the top. Add a folder's file after its parents'. */
  add(folder: string, text: string) { // "" or "a/b/"
    const at = `/${folder.replace(/[\\*?[\]]/g, "\\$&")}`;
    this.all.add(!folder ? text : text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#")).map((l) => {
      const not = l.startsWith("!") ? "!" : "", rule = l.slice(not.length).replace(/^\\(?=[#!])/, "");
      return not + at + (/\/./.test(rule) ? rule.replace(/^\//, "") : `**/${rule}`); // a slash before the end ties a rule to its folder
    }).join("\n"));
  }
  /** `p` is a file, or a folder when it ends in "/". Inside an ignored folder everything is ignored. */
  ignored(p: string): boolean { return this.all.ignores(p); }
}
/** A Mac or iPhone can't hold two names that differ only by case or accent encoding, nor a file named like a folder:
 * the one that sorts second (or the file) gets a conflict copy's name, or goes when it is the same text. */
export function unclash(files: Tree): { files: Tree; renamed: string[] } {
  const fold = (p: string) => p.normalize("NFC").toLowerCase(), folders = new Set<string>(), all = new Set<string>();
  for (const p of files.keys()) { all.add(fold(p)); for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) folders.add(fold(p.slice(0, i))); }
  const out: Tree = new Map(), first = new Map<string, string>(), renamed: string[] = [];
  for (const p of [...files.keys()].sort()) {
    const v = files.get(p)!, k = fold(p), twin = first.get(k);
    if (twin === undefined && !folders.has(k)) { first.set(k, v); out.set(p, v); continue; }
    if (twin !== undefined && oidOf(twin) === oidOf(v)) continue;
    let n = 1; while (all.has(fold(copyName(p, v, n)))) n++;
    const copy = copyName(p, v, n);
    all.add(fold(copy)); out.set(copy, v); renamed.push(copy);
  }
  return { files: out, renamed };
}

export class SealedRepo {
  private cache = {};
  private o: Options;
  private gitFs: Fs;
  constructor(o: Options) {
    this.o = o;
    // isomorphic-git writes objects in place and never writes one that exists, so a write cut short would jam it for good
    const writeFile = async (file: string, data: Uint8Array | string) => {
      if (await this.exists(file)) return; // whole, since it got there by a rename, with the same content; a sync cut off after indexing a pack indexes it again
      const tmp = path.join(o.gitdir, `tmp-${hex(8)}`);
      await o.fs.promises.writeFile(tmp, data);
      await o.fs.promises.rename(tmp, file); // fails when the folder is missing: the caller makes it and tries again
    };
    this.gitFs = { promises: { ...o.fs.promises, writeFile } as unknown as typeof FsPromises };
  }
  private get g() { return { fs: this.gitFs, dir: this.o.dir, gitdir: this.o.gitdir, cache: this.cache }; }
  private get p() { return this.o.fs.promises; }

  /** The carrier brings sealed/ up to date before this and sends it after. */
  async sync({ message = "edit" }: { message?: string } = {}): Promise<Report> {
    if (message.trim() === "merge") throw new Error('the message "merge" is reserved'); // share() skips those commits
    const rep: Report = { unreadable: [], waiting: [], deferred: [], conflicts: [], sealed: null, head: null };
    await git.init(this.g);
    for (const n of await this.p.readdir(this.o.gitdir)) if (n.startsWith("tmp-")) await this.p.rm(path.join(this.o.gitdir, n), { force: true });
    await this.recover(rep);
    const st = await this.load();
    const names = await this.importAll(st, rep);
    const was = st.head ? await this.tree(st.head) : null, disk = await this.scan(was);
    if (was && was.size > 10 && disk.size === 0) throw new Error("the folder is empty: refusing to read that as deleting everything");
    const mine = await this.tidy(disk, rep);
    if (was && !same(was, mine)) { st.head = await this.commit(mine, [st.head!], message); await this.save(st); }
    const merges: Report = { ...rep, conflicts: [] };
    let target = await this.mergeHeads([...st.heads, ...(st.head ? [st.head] : [])], new Set(st.shared), merges);
    if (target !== st.head) rep.conflicts.push(...merges.conflicts); // the same merge built again is no news
    if (!was && mine.size) target = await this.adopt(mine, target, message, rep);
    if (target) {
      // HEAD moves only once every file is written: a checkout cut short is just local edits on the old one
      if (await this.checkout(disk, await this.tree(target), rep)) st.head = target;
      st.heads = [target];
      await this.save(st);
      await this.share(st, names, target, rep);
    }
    rep.head = st.head;
    return rep;
  }
  /** What a sync would do, changing no note: paths that differ from the last sync, and sealed files not read yet. */
  async status(): Promise<{ changed: string[]; unread: string[]; head: string | null }> {
    await git.init(this.g);
    const st = await this.load(), was: Tree = st.head ? await this.tree(st.head) : new Map(), disk = await this.scan(was);
    const done = new Set(st.imported);
    return {
      changed: [...new Set([...was.keys(), ...disk.keys()])].filter((p) => was.get(p) !== disk.get(p)).sort(),
      unread: (await this.names()).filter((n) => !done.has(n)), head: st.head,
    };
  }
  /** Every file of the last sync, read from history, not from the folder. */
  async files(): Promise<{ path: string; exec: boolean; data: Uint8Array }[]> {
    const st = await this.load();
    if (!st.head) return [];
    return Promise.all([...await this.tree(st.head)].map(async ([p, v]) => ({ path: p, exec: isExec(v), data: await this.blob(v) })));
  }
  /** The paths in the folder that sync. */
  async list(): Promise<string[]> { await git.init(this.g); return [...(await this.scan(null)).keys()].sort(); }

  // ---- sealed files

  private async names(): Promise<string[]> {
    try { return (await this.p.readdir(this.o.sealed)).filter((n) => n.endsWith(EXT)).sort(); } catch (e) { if (missing(e)) return []; throw e; }
  }
  /** Opens every new file whose commits fit. One that doesn't open or fit yet is simply tried again next time. */
  private async importAll(st: State, rep: Report): Promise<string[]> {
    const names = await this.names(), done = new Set(st.imported), shared = new Set(st.shared);
    const ready: { name: string; h: Header; pack: Uint8Array }[] = [];
    for (const name of names) {
      if (done.has(name)) continue;
      try {
        const plain = await open(this.o.key, name, await this.p.readFile(path.join(this.o.sealed, name)));
        const n = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
        ready.push({ name, h: JSON.parse(td.decode(plain.slice(4, 4 + n))) as Header, pack: plain.slice(4 + n) });
      } catch { rep.unreadable.push(name); }
    }
    for (let i; (i = ready.findIndex((r) => r.h.needs.every((c) => shared.has(c)))) >= 0;) {
      const [{ name, h, pack }] = ready.splice(i, 1);
      const rel = `objects/pack/pack-${name.slice(0, -EXT.length)}.pack`;
      await this.create(path.join(this.o.gitdir, rel), pack);
      await git.indexPack({ ...this.g, dir: this.o.gitdir, filepath: rel });
      this.cache = {}; // it remembers the list of packs
      h.commits.forEach((c) => shared.add(c));
      st.imported.push(name); st.heads.push(...h.heads); st.replaced.push(...h.replaces);
    }
    rep.waiting = ready.map((r) => r.name);
    st.shared = [...shared];
    await this.save(st);
    return names;
  }
  private async share(st: State, names: string[], target: string, rep: Report): Promise<void> {
    const shared = new Set(st.shared), here = new Set(names), replaced = new Set(st.replaced);
    // a file we once read is gone and no full pack covers it: someone removed it or put back an old state
    const gone = st.imported.some((n) => !here.has(n) && !replaced.has(n));
    const full = gone || names.filter((n) => !replaced.has(n)).length >= (this.o.compactAfter ?? 200);
    const commits = await this.walk([target], full ? new Set() : shared);
    // merges are rebuilt identically by every device, so alone they are not worth a file
    const news = (await Promise.all(commits.map((c) => this.read(c)))).some((c) => c.message.trim() !== "merge");
    if (full || news) {
      const inside = new Set(commits), oids = new Set(commits), needs = new Set<string>(), known = new Set<string>();
      for (const c of commits) for (const p of (await this.read(c)).parent) if (!inside.has(p)) { needs.add(p); await this.objects(p, known, new Set()); }
      for (const c of commits) await this.objects(c, oids, known);
      const h: Header = { commits, needs: [...needs], heads: [target], replaces: full ? names.filter((n) => st.imported.includes(n)) : [] };
      const { packfile } = await git.packObjects({ ...this.g, oids: [...oids] });
      const head = te.encode(JSON.stringify(h)), len = Buffer.alloc(4); len.writeUInt32BE(head.length);
      const name = hex(16) + EXT;
      await this.create(path.join(this.o.sealed, name), await seal(this.o.key, name, Buffer.concat([len, head, packfile!])));
      st.imported.push(name); st.shared = [...new Set([...st.shared, ...commits])]; st.replaced.push(...h.replaces);
      rep.sealed = name;
      if (full) st.imported = st.imported.filter((n) => here.has(n) || n === name);
      await this.save(st);
    }
    // only files a readable full pack covers, and only after that pack is in place
    for (const n of names) if (st.replaced.includes(n) && st.imported.includes(n)) await this.p.rm(path.join(this.o.sealed, n), { force: true });
  }

  // ---- history

  private async read(oid: string) { return (await git.readCommit({ ...this.g, oid })).commit; }
  /** Commits reachable from `from`, without those in `stop`. */
  private async walk(from: string[], stop: Set<string>): Promise<string[]> {
    const seen = new Set<string>(), todo = [...from];
    for (let c; (c = todo.pop());) if (!seen.has(c) && !stop.has(c)) { seen.add(c); todo.push(...(await this.read(c)).parent); }
    return [...seen];
  }
  /** Adds the tree and blob ids of a commit, leaving out `known` ones. */
  private async objects(commit: string, into: Set<string>, known: Set<string>): Promise<void> {
    const go = async (oid: string): Promise<void> => {
      if (into.has(oid) || known.has(oid)) return;
      into.add(oid);
      for (const e of (await git.readTree({ ...this.g, oid })).tree) if (e.type === "tree") await go(e.oid); else if (!known.has(e.oid)) into.add(e.oid);
    };
    await go((await this.read(commit)).tree);
  }
  private async tree(commit: string): Promise<Tree> {
    const out: Tree = new Map();
    const go = async (oid: string, at: string): Promise<void> => {
      for (const e of (await git.readTree({ ...this.g, oid })).tree) if (e.type === "tree") await go(e.oid, `${at}${e.path}/`); else out.set(at + e.path, entry(e.oid, e.mode === "100755"));
    };
    await go((await this.read(commit)).tree, "");
    return out;
  }
  /** message null: a merge, whose date and author depend only on the parents, so every device makes the same commit. */
  private async commit(files: Tree, parent: string[], message: string | null): Promise<string> {
    const write = async (entries: [string, string][]): Promise<string> => {
      const dirs = new Map<string, [string, string][]>(), tree: git.TreeObject = [];
      for (const [p, v] of entries) {
        const i = p.indexOf("/");
        if (i < 0) tree.push({ mode: isExec(v) ? "100755" : "100644", path: p, oid: oidOf(v), type: "blob" });
        else dirs.set(p.slice(0, i), [...(dirs.get(p.slice(0, i)) ?? []), [p.slice(i + 1), v]]);
      }
      for (const [d, es] of dirs) tree.push({ mode: "040000", path: d, oid: await write(es), type: "tree" });
      return git.writeTree({ ...this.g, tree });
    };
    const times = await Promise.all(parent.map(async (p) => (await this.read(p)).committer.timestamp));
    const who = { name: "sync", email: "sync@invalid", timestamp: message === null ? Math.max(...times) : Math.floor(this.o.now() / 1000), timezoneOffset: 0 };
    return git.writeCommit({ ...this.g, commit: { tree: await write([...files]), parent, author: who, committer: who, message: message ?? "merge" } });
  }
  private async mergeHeads(all: string[], shared: Set<string>, rep: Report): Promise<string | null> {
    let heads = [...new Set(all)];
    const older = new Set<string>();
    // the usual case, an edit on top of the last sync, without walking the whole history
    for (const h of heads) for (const p of (await this.read(h)).parent) older.add(p);
    heads = heads.filter((h) => !older.has(h));
    if (heads.length < 2) return heads[0] ?? null;
    // A merge nobody else has gives way to what it merged. Merging on top of it would make the result depend on
    // the order in which files arrived, and devices would differ until the next edit.
    const published = async (h: string): Promise<string[]> => {
      const c = shared.has(h) ? null : await this.read(h);
      return c?.message.trim() === "merge" ? (await Promise.all(c.parent.map(published))).flat() : [h];
    };
    heads = [...new Set((await Promise.all(heads.map(published))).flat())];
    older.clear();
    for (const h of heads) for (const c of await this.walk((await this.read(h)).parent, older)) older.add(c);
    heads = heads.filter((h) => !older.has(h)).sort();
    while (heads.length > 1) {
      const [a, b, ...rest] = heads;
      const base = (await git.findMergeBase({ ...this.g, oids: [a, b] }) as string[]).sort()[0];
      const files = await this.mergeTrees(base ? await this.tree(base) : new Map(), await this.tree(a), await this.tree(b), rep);
      heads = [await this.commit(files, [a, b], null), ...rest].sort();
    }
    return heads[0] ?? null;
  }
  private async mergeTrees(base: Tree, a: Tree, b: Tree, rep: Report): Promise<Tree> {
    const out: Tree = new Map();
    for (const p of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const [ov, xv, yv] = [base.get(p), a.get(p), b.get(p)], [o, x, y] = [ov, xv, yv].map((v) => v && oidOf(v));
      const exec = !xv || !yv || isExec(xv) === isExec(yv) ? isExec(xv ?? yv) : ov ? !isExec(ov) : true; // whoever changed it wins
      const set = (oid: string) => out.set(p, entry(oid, exec));
      if (x === y || y === o) { if (x) set(x); continue; }
      if (x === o) { if (y) set(y); continue; }
      if (!x || !y) { set((x ?? y)!); continue; } // edit beats delete
      const text = async (oid?: string) => (oid && /\.(md|txt)$/i.test(p) ? utf8(await this.blob(oid)) : null);
      const [to, tx, ty] = [await text(o), await text(x), await text(y)];
      const merged = tx === null || ty === null ? null : mergeText(to, tx, ty, this.o.union?.(p) ?? false);
      if (merged !== null) { set(await git.writeBlob({ ...this.g, blob: te.encode(merged) })); continue; }
      // an earlier copy may have this name and have been edited since: never write over it
      const taken = (q: string) => [base, a, b, out].some((t) => t.has(q) && oidOf(t.get(q)!) !== x);
      let n = 1; while (taken(copyName(p, x, n))) n++;
      const copy = copyName(p, x, n);
      set(y); out.set(copy, xv!);
      rep.conflicts.push(copy);
    }
    return this.tidy(out, rep);
  }
  /** What a tree may hold: nothing its own .gitignore files ignore, and no names that clash. */
  private async tidy(files: Tree, rep: Report): Promise<Tree> {
    const rules = await this.rules(files), { files: out, renamed } = unclash(new Map([...files].filter(([p]) => !rules.ignored(p))));
    rep.conflicts.push(...renamed);
    return out;
  }
  private async rules(files: Tree): Promise<IgnoreRules> {
    const rules = new IgnoreRules();
    for (const [p, v] of [...files].sort(([a], [b]) => a.length - b.length)) if (path.basename(p) === ".gitignore") rules.add(p.slice(0, -".gitignore".length), td.decode(await this.blob(v)));
    return rules;
  }
  /** A folder without a repo (new device, or iOS wiped it): old versions give way, anything else is an edit. */
  private async adopt(disk: Tree, target: string | null, message: string, rep: Report): Promise<string> {
    if (!target) return this.commit(disk, [], message);
    const past = new Set<string>(), theirs = await this.tree(target);
    for (const c of await this.walk([target], new Set())) for (const [p, v] of await this.tree(c)) past.add(`${p}\0${oidOf(v)}`);
    const mine: Tree = new Map([...disk].filter(([p, v]) => !past.has(`${p}\0${oidOf(v)}`)));
    const files = await this.mergeTrees(new Map(), mine, theirs, rep);
    return same(files, theirs) ? target : this.commit(files, [target], message);
  }

  // ---- the folder

  private async blob(v: string): Promise<Uint8Array> { return (await git.readBlob({ ...this.g, oid: oidOf(v) })).blob; }
  private async readOr<T>(file: string, none: T): Promise<Uint8Array | T> { try { return await this.p.readFile(file); } catch (e) { if (missing(e)) return none; throw e; } }
  private async exists(file: string): Promise<boolean> { try { await this.p.stat(file); return true; } catch (e) { if (missing(e)) return false; throw e; } }
  /** `was` supplies the executable bits where the file system has none. */
  private async scan(was: Tree | null): Promise<Tree> {
    type Found = { p: string; oid: string; exec: boolean; changed: Uint8Array | null };
    const out: Tree = new Map(), rules = new IgnoreRules(), { dir, sealed, gitdir, posix } = this.o;
    // As git's index does: a file with the size and times it had when it was last read is that content still, and isn't
    // read. Only once it has been quiet for longer than the times are coarse, or a write just after the read could
    // leave them as they were. Without history there is no saying its content was ever stored, so everything is read.
    const before = was ? await this.seen() : "", seen = (before ? JSON.parse(before) : {}) as Record<string, [mark: string, oid: string]>;
    const next: typeof seen = {}, quiet = Date.now() - (this.o.timeGrain ?? TIME_GRAIN);
    const read = async (p: string, file: string): Promise<Found> => {
      // a phone that can't say a file's times reads the file, as every sync did before there was a record
      const s = await this.p.stat(file).catch((e) => { if (posix) throw e; return null; });
      const mark = s && `${s.size} ${s.mtimeMs} ${s.ctimeMs}`, old = was?.get(p), hit = seen[p];
      const exec = s && posix ? !!(s.mode & 0o100) : isExec(old);
      if (mark && hit?.[0] === mark) { next[p] = hit; return { p, oid: hit[1], exec, changed: null }; }
      const data = await this.p.readFile(file) as Uint8Array, { oid } = await git.hashBlob({ object: data });
      if (s && mark && Math.max(s.mtimeMs, s.ctimeMs) < quiet) next[p] = [mark, oid];
      return { p, oid, exec, changed: old && oidOf(old) === oid ? null : data };
    };
    // side by side: on a phone each call into the system takes milliseconds, and a sync looks at every note
    const go = async (at: string): Promise<Found[]> => {
      const own = await this.readOr(path.join(dir, at, ".gitignore"), null);
      if (own) rules.add(at, td.decode(own));
      const entries = await this.p.readdir(path.join(dir, at), { withFileTypes: true });
      return (await Promise.all(entries.map(async (e) => {
        const p = at + e.name, file = path.join(dir, p);
        if (SKIP.has(e.name) || file === sealed || file === gitdir || rules.ignored(e.isDirectory() ? `${p}/` : p)) return [];
        return e.isDirectory() ? go(`${p}/`) : e.isFile() ? [await read(p, file)] : [];
      }))).flat();
    };
    // one at a time: two notes with the same text are one object, and a rename onto an existing file fails on a phone
    for (const f of await go("")) {
      if (f.changed) await git.writeBlob({ ...this.g, blob: f.changed });
      out.set(f.p, entry(f.oid, f.exec));
    }
    // after the objects: what it says was read is stored
    const body = JSON.stringify(next);
    if (was && body !== before) await this.p.writeFile(this.seenFile, `${(await git.hashBlob({ object: te.encode(body) })).oid}\n${body}`);
    return out;
  }
  private get seenFile() { return path.join(this.o.gitdir, "seen.json"); }
  /** The last scan's record, or nothing when it is missing or was cut short: then every file is read. */
  private async seen(): Promise<string> {
    const raw = await this.readOr(this.seenFile, null), text = raw ? td.decode(raw) : "", body = text.slice(41);
    return raw && (await git.hashBlob({ object: te.encode(body) })).oid === text.slice(0, 40) ? body : "";
  }
  /** Writes what differs, but never over a file changed since the scan. True when everything was written. */
  private async checkout(disk: Tree, want: Tree, rep: Report): Promise<boolean> {
    const rules = await this.rules(want); // the incoming rules: a file they stop ignoring must arrive, or the next scan would read it as deleted
    let journal = false;
    for (const p of new Set([...disk.keys(), ...want.keys()])) {
      const from = disk.get(p), to = want.get(p), file = path.join(this.o.dir, p);
      if (from === to || rules.ignored(p)) continue;
      const data = await this.readOr(file, null), now = data ? (await git.hashBlob({ object: data })).oid : undefined;
      if (now !== (to && oidOf(to)) && now !== (from && oidOf(from))) { rep.deferred.push(p); continue; }
      if (to) {
        if (this.o.posix) { if (now !== oidOf(to) || isExec(from) !== isExec(to)) await this.swapIn(file, await this.blob(to), isExec(to)); }
        else if (now === undefined) await this.create(file, await this.blob(to));
        else if (now !== oidOf(to)) { await this.p.writeFile(this.journal, JSON.stringify({ path: p, from: now, to: oidOf(to) })); journal = true; await this.p.writeFile(file, await this.blob(to)); }
      } else if (now) {
        const bin = path.join(this.o.dir, ".trash", `${hex(4)} ${path.basename(p)}`);
        await this.p.mkdir(path.dirname(bin), { recursive: true });
        await this.p.rename(file, bin);
        // the folders this empties go too, as git does; one could be in the way of a file
        for (let d = path.dirname(p); d !== "." && !(await this.p.readdir(path.join(this.o.dir, d))).length; d = path.dirname(d)) await this.p.rmdir(path.join(this.o.dir, d));
      }
    }
    if (journal) await this.p.writeFile(this.journal, "{}");
    return rep.deferred.length === 0;
  }
  private get journal() { return path.join(this.o.gitdir, "writing.json"); }
  /** Finishes the one in-place write a kill may have cut short, so half a note is never read as an edit. */
  private async recover(rep: Report): Promise<void> {
    const raw = await this.readOr(this.journal, null);
    let j: { path?: string; from?: string; to?: string } = {};
    try { if (raw) j = JSON.parse(td.decode(raw)); } catch { /* the journal itself was cut: the note was not touched yet */ }
    if (!j.path || !j.to) return;
    const file = path.join(this.o.dir, j.path), now = await this.readOr(file, null), oid = now && (await git.hashBlob({ object: now })).oid;
    if (now && oid !== j.from && oid !== j.to) {
      const want = await this.blob(j.to);
      if (!now.every((b, i) => b === want[i])) { // more than a cut-off write: someone edited it since. Keep that beside it
        const copy = copyName(j.path, oid!);
        if (!(await this.exists(path.join(this.o.dir, copy)))) await this.create(path.join(this.o.dir, copy), now);
        rep.conflicts.push(copy);
      }
      await this.p.writeFile(file, want);
    }
    await this.p.writeFile(this.journal, "{}");
  }
  /** Writes a file that doesn't exist yet: a killed process leaves none or the whole. */
  private async create(file: string, data: Uint8Array): Promise<void> {
    if (await this.exists(file)) return;
    await this.swapIn(file, data, false);
  }
  /** Temp file, then rename: a killed process leaves the old file or the new one. Over an existing file only where `posix`. */
  private async swapIn(file: string, data: Uint8Array, exec: boolean): Promise<void> {
    const tmp = path.join(this.o.gitdir, `tmp-${hex(8)}`);
    await this.p.mkdir(path.dirname(file), { recursive: true });
    await this.p.writeFile(tmp, data);
    if (exec) await this.p.chmod(tmp, 0o755);
    await this.p.rename(tmp, file);
  }

  // ---- the state: two files written in turn, so a write cut short leaves the other one whole

  private slot(n: number) { return path.join(this.o.gitdir, `sealed-${n % 2}.json`); }
  private saves = 0;
  private async load(): Promise<State> {
    let best: { n: number; state: State } = { n: 0, state: { head: null, heads: [], shared: [], imported: [], replaced: [] } };
    for (const i of [0, 1]) {
      const raw = await this.readOr(this.slot(i), null);
      if (!raw) continue;
      const text = td.decode(raw), sum = text.slice(0, 40), body = text.slice(41);
      if ((await git.hashBlob({ object: te.encode(body) })).oid !== sum) continue;
      const got = JSON.parse(body) as typeof best;
      if (got.n > best.n) best = got;
    }
    this.saves = best.n;
    return best.state;
  }
  private async save(state: State): Promise<void> {
    const body = JSON.stringify({ n: ++this.saves, state });
    await this.p.writeFile(this.slot(this.saves), `${(await git.hashBlob({ object: te.encode(body) })).oid}\n${body}`);
  }
}
