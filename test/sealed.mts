/* Tests for sealed/: the engine's rules one by one, the command line as a child process, and a short
 * run of the scenarios (test/sealed/scenarios.mts --seeds 60 is the long one).
 *   node --test-reporter=spec test/sealed.mts
 * Made-up notes only. `security` is a stub on PATH, so no test reads or writes the real keychain. */
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKey, IgnoreRules, POLICY, SealedRepo, unclash, type Fs } from "../sealed/engine.mts";
import { newestChange, parseArgs } from "../sealed/cli.mts";
import { vaultFs } from "../sealed/plugin/vault-fs.mts";
import { Scheduler } from "../sealed/plugin/scheduler.mts";
import { bundleSealed } from "../scripts/build.mts";
import { GRAIN, normalize, phoneAdapter, place } from "./sealed/world.mts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pks-sealed-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let n = 0;
const dirOf = () => { const d = path.join(base, `case-${++n}`); fs.mkdirSync(d); return d; };
const put = (dir: string, p: string, text: string) => { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const get = (dir: string, p: string) => fs.readFileSync(path.join(dir, p), "utf8");
const has = (dir: string, p: string) => fs.existsSync(path.join(dir, p));

/** Devices sharing one sealed/ folder. */
async function devices(...posix: boolean[]) {
  const root = dirOf(), sealed = path.join(root, "sealed"), key = await createKey(fs, sealed, "pw", 100_000);
  return posix.map((p, i) => {
    const dir = path.join(root, `d${i}`), gitdir = path.join(root, `git${i}`);
    fs.mkdirSync(dir);
    const at = place(p, dir, gitdir, sealed), own = at.fs.promises;
    const make = (over: (own: Fs["promises"]) => Partial<Fs["promises"]> = () => ({}), timeGrain?: number) => new SealedRepo({ ...at, fs: { promises: { ...own, ...over(own) } } as Fs, key, now: Date.now, ...POLICY, timeGrain });
    return { dir, gitdir, make, sync: (message?: string) => make().sync({ message }) };
  });
}

test("ignore rules agree with git check-ignore", () => {
  const dir = dirOf();
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  const files: Record<string, string> = {
    ".gitignore": "*.log\n!keep.log\n/top.md\nbuild/\nplug/*/data.json\n!plug/b/data.json\ndeep/**/x.md\nsp\\ ace.md\n#c\ndocs/*\n!docs/in/\nCase.md\nn/m/\n",
    "a/.gitignore": "!z.log\nonly.md\n/here.md\n", "a/b/.gitignore": "*\n!.gitignore\n!ok.md\n", "docs/in/.gitignore": "no.md\n", "n/.gitignore": "!m/\nm/q.md\n",
  };
  for (const [p, t] of Object.entries(files)) put(dir, p, t);
  const names = ["z.log", "keep.log", "top.md", "only.md", "here.md", "ok.md", "x.md", "no.md", "q.md", "data.json", "sp ace.md", "case.md", "Case.md", "é.md", "#c"];
  const dirs = ["", "a/", "a/b/", "a/b/c/", "build/", "a/build/", "plug/a/", "plug/b/", "deep/", "deep/1/2/", "docs/", "docs/in/", "docs/out/", "n/m/", "n/"];
  const paths = dirs.flatMap((d) => names.map((x) => d + x));
  const r = spawnSync("git", ["-c", "core.ignorecase=false", "-c", "core.excludesFile=/dev/null", "check-ignore", "-z", "--stdin", "--no-index"], { cwd: dir, input: paths.join("\0"), encoding: "utf8" });
  const want = new Set(r.stdout.split("\0").filter(Boolean)), rules = new IgnoreRules();
  assert.ok(want.size > 50 && want.size < paths.length - 50, "the example must cover both answers");
  for (const [p, t] of Object.entries(files)) rules.add(p.slice(0, -".gitignore".length), t);
  assert.deepEqual(paths.filter((p) => rules.ignored(p) !== want.has(p)), []);
});

test("only files that aren't ignored are read, the engine's own folders never", async () => {
  const [a] = await devices(true);
  for (const p of [".gitignore", "n.md", "ui.json", "sub/ui.json", ".trash/x", ".git/x", "sub/.DS_Store"]) put(a.dir, p, p === ".gitignore" ? "ui.json\n" : "1\n");
  assert.deepEqual(await a.make().list(), [".gitignore", "n.md"]);
});

test("notes are read side by side, and unchanged ones cost git nothing", async () => {
  const [a] = await devices(false);
  for (let i = 0; i < 30; i++) put(a.dir, `Pages/${i}.md`, i < 3 ? "" : `note ${i}\n`); // three with the same text: one git object, written once
  await a.sync();
  put(a.dir, "Pages/9.md", "edited\n");
  let now = 0, most = 0, objects = new Set<string>();
  const slow = (own: Fs["promises"]) => ({
    readFile: (async (f: string, o?: never) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 2)); try { return await own.readFile(f, o); } finally { now--; } }) as Fs["promises"]["readFile"],
    rename: (async (from: string, to: string) => { if (to.includes("/objects/")) objects.add(to); return own.rename(from, to); }) as Fs["promises"]["rename"],
  });
  assert.deepEqual((await a.make(slow).status()).changed, ["Pages/9.md"]);
  assert.ok(most >= 20, `at most ${most} reads at once`);
  assert.equal(objects.size, 1, "only the edited note is written");
});

for (const posix of [true, false]) test(`a note that looks as it did when it was last read isn't read again (${posix ? "computer" : "phone"})`, async () => {
  const [a] = await devices(posix), note = (i: number) => path.join(a.dir, `Pages/${i}.md`), rest = () => new Promise((r) => setTimeout(r, GRAIN * 3));
  for (let i = 0; i < 5; i++) put(a.dir, `Pages/${i}.md`, `note ${i}\n`);
  await a.sync();
  let read: string[] = [];
  const counted = (own: Fs["promises"]) => ({ readFile: (async (f: string, o?: never) => { if (f.endsWith(".md")) read.push(path.basename(f)); return own.readFile(f, o); }) as Fs["promises"]["readFile"] });
  const status = async (timeGrain = GRAIN) => { read = []; return (await a.make(counted, timeGrain).status()).changed; };

  assert.deepEqual(await status(2000), []);
  assert.equal(read.length, 5, "written a moment ago: read, and read again next time");
  await rest();
  assert.deepEqual(await status(), []);
  assert.equal(read.length, 5);
  assert.deepEqual([await status(), read], [[], []], "quiet since: none is read");

  put(a.dir, "Pages/1.md", "NOTE 1\n"); // the same size
  assert.deepEqual([await status(), read], [["Pages/1.md"], ["1.md"]]);
  put(a.dir, "Pages/5.md", "new\n"); fs.rmSync(note(0));
  assert.deepEqual([await status(), read.sort()], [["Pages/0.md", "Pages/1.md", "Pages/5.md"], ["1.md", "5.md"]]);

  // an edit that leaves the size and the time as they were, made just after a read: the read wasn't trusted
  const at = Math.floor(Date.now() / 1000), same = (text: string) => { put(a.dir, "Pages/2.md", text); fs.utimesSync(note(2), at, at); };
  same("first\n");
  assert.deepEqual((await status(2000)).includes("Pages/2.md"), true);
  same("again\n");
  await a.sync();
  assert.equal(Buffer.from((await a.make().files()).find((f) => f.path === "Pages/2.md")!.data).toString(), "again\n");

  // the record cut short, or not this folder's: everything is read
  await rest(); await status();
  assert.deepEqual([await status(), read], [[], []]);
  const record = path.join(a.gitdir, "seen.json");
  fs.writeFileSync(record, fs.readFileSync(record, "utf8").slice(0, -20));
  assert.deepEqual(await status(), []);
  assert.equal(read.length, 5);
  assert.deepEqual([await status(), read], [[], []], "and written again");
});

test("a phone that can't say a note's times still syncs it, by reading it", async () => {
  const [a, b] = await devices(false, true), blind = (own: Fs["promises"]) => ({ stat: (async (f: string) => { if (f.endsWith(".md")) throw new Error("no times"); return own.stat(f); }) as Fs["promises"]["stat"] });
  put(a.dir, "n.md", "one\n"); await a.make(blind).sync();
  await new Promise((r) => setTimeout(r, GRAIN * 3));
  put(a.dir, "n.md", "two\n"); await a.make(blind, GRAIN).sync(); await b.sync();
  assert.equal(get(b.dir, "n.md"), "two\n");
});

test("on a computer, a note put back to its old size and time is still noticed: its change time moved", async () => {
  const [a] = await devices(true), file = path.join(a.dir, "n.md");
  put(a.dir, "n.md", "first\n"); await a.sync();
  await new Promise((r) => setTimeout(r, GRAIN * 3));
  assert.deepEqual((await a.make(undefined, GRAIN).status()).changed, []);
  const { atime, mtime } = fs.statSync(file, { bigint: true });
  fs.writeFileSync(file, "again\n");
  const back = fs.openSync(file, "r+"); fs.futimesSync(back, Number(atime) / 1000, Number(mtime) / 1000); fs.closeSync(back);
  assert.deepEqual((await a.make(undefined, GRAIN).status()).changed, ["n.md"]);
});

test("the same merge on every device, whatever order the files arrive in", async () => {
  const all = await devices(true, true, true), sealed = path.join(path.dirname(all[0].dir), "sealed");
  const without = (...hidden: string[]) => (own: Fs["promises"]) => ({ readdir: (async (d: string, o?: never) => {
    const names = await own.readdir(d, o);
    return d === sealed ? (names as unknown as string[]).filter((x) => !hidden.includes(x)) : names;
  }) as unknown as Fs["promises"]["readdir"] });
  put(all[0].dir, "n.md", "one\ntwo\n");
  for (const d of all) await d.sync();
  const own: string[] = [];
  for (const [i, d] of all.entries()) { // three edits, none knowing of the others
    put(d.dir, "n.md", `one\ntwo from ${i}\n`);
    own.push((await d.make(without(...own)).sync()).sealed!);
  }
  // each sees a different one first, so each merges a different pair before it sees the third
  for (const [i, d] of all.entries()) assert.equal((await d.make(without(own[(i + 2) % 3])).sync()).sealed, null);
  const heads = [];
  for (const d of all) { const r = await d.sync(); assert.equal(r.sealed, null); heads.push(r.head); }
  assert.equal(new Set(heads).size, 1, "three devices, one history");
  assert.deepEqual((await all[0].sync()).conflicts, [], "conflict copies are reported once");
  const texts = fs.readdirSync(all[0].dir).filter((f) => f.endsWith(".md")).map((f) => get(all[0].dir, f)).join("");
  for (const i of [0, 1, 2]) assert.match(texts, new RegExp(`two from ${i}`));
});

test("names that clash on a Mac get a conflict copy's name, whatever the order", () => {
  const o = (c: string) => c.repeat(40), pairs: [string, string][] = [["foo.md", o("b")], ["Foo.md", o("a")], ["R\u00e9sum\u00e9.md", o("c")], ["Re\u0301sume\u0301.md", o("d")], ["same.md", o("e")], ["Same.md", o("e")], ["x", o("f")], ["X/y.md", o("1")]];
  const { files, renamed } = unclash(new Map(pairs));
  assert.deepEqual([...files.keys()].sort(), ["Foo.md", "Re\u0301sume\u0301.md", "R\u00e9sum\u00e9 (conflict ccccccc).md", "Same.md", "X/y.md", "foo (conflict bbbbbbb).md", "x (conflict fffffff)"].sort());
  assert.equal(renamed.length, 3);
  assert.deepEqual([...unclash(new Map([...pairs].reverse())).files].sort(), [...files].sort());
});

test("clashing names committed on Linux reach a Mac, both of them", async () => {
  const [linux, mac] = await devices(true, true);
  put(linux.dir, "Foo.md", "upper\n");
  await linux.sync();
  // this Mac can't hold both names, so the listing is made to show the second one
  const extra = path.join(linux.gitdir, "extra"), real = fs.promises, to = (f: unknown) => (String(f) === path.join(linux.dir, "foo.md") ? extra : f) as string;
  fs.writeFileSync(extra, "lower\n");
  await linux.make(() => ({
    readdir: (async (d: string, o: { withFileTypes: true }) => { const e = await real.readdir(d, o); return path.resolve(d) === linux.dir ? [...e, { name: "foo.md", isFile: () => true, isDirectory: () => false }] : e; }) as never,
    readFile: ((f: string, o: never) => real.readFile(to(f), o)) as never, stat: ((f: string) => real.stat(to(f))) as never,
    rename: ((a: string, b: string) => real.rename(to(a), b)) as never,
  })).sync();
  for (let i = 0; i < 2; i++) assert.deepEqual((await mac.sync()).deferred, []);
  assert.deepEqual(fs.readdirSync(mac.dir).filter((f) => f.endsWith(".md")).map((f) => get(mac.dir, f)).sort(), ["lower\n", "upper\n"]);
});

test("a folder that becomes a file", async () => {
  const [a, b] = await devices(true, false);
  put(a.dir, "x/y/n.md", "1\n"); await a.sync(); await b.sync();
  fs.rmSync(path.join(a.dir, "x"), { recursive: true }); put(a.dir, "x", "2\n"); await a.sync(); await b.sync();
  assert.equal(get(b.dir, "x"), "2\n");
});

test("the message is kept; merge is reserved", async () => {
  const [a] = await devices(true);
  put(a.dir, "n.md", "1\n");
  await assert.rejects(a.sync("merge"), /reserved/); await assert.rejects(a.sync(" merge\n"), /reserved/);
  const log = (h: string) => spawnSync("git", ["--git-dir", a.gitdir, "log", "-1", "--format=%s", h], { encoding: "utf8" }).stdout.trim();
  assert.equal(log((await a.sync()).head!), "edit");
  put(a.dir, "n.md", "2\n");
  assert.equal(log((await a.sync("from the Mac")).head!), "from the Mac");
});

test("a state file cut short falls back to the one before", async () => {
  const [a] = await devices(false);
  put(a.dir, "n.md", "1\n"); await a.sync();
  const slots = [0, 1].map((i) => path.join(a.gitdir, `sealed-${i}.json`)), turn = (f: string) => JSON.parse(fs.readFileSync(f, "utf8").slice(41)).n as number;
  const newest = turn(slots[0]) > turn(slots[1]) ? slots[0] : slots[1], whole = fs.readFileSync(newest);
  for (const cut of [0, 30, 60]) { // empty, inside the checksum, inside the body
    fs.writeFileSync(newest, whole.subarray(0, cut));
    const s = await a.make().status();
    assert.ok(s.head, "the older state must still be read"); assert.deepEqual(s.changed, []);
  }
});

test("killed after a file was read in and before that was saved", async () => {
  const [a, b] = await devices(true, false);
  put(a.dir, "n.md", "1\n"); await a.sync();
  await assert.rejects(b.make((own) => ({ writeFile: (async (f: string, d: Uint8Array) => { if (/sealed-\d\.json$/.test(f)) throw new Error("killed"); return own.writeFile(f, d); }) as never })).sync(), /killed/);
  assert.ok(fs.readdirSync(path.join(b.gitdir, "objects/pack")).some((f) => f.endsWith(".idx")));
  await b.sync();
  assert.equal(get(b.dir, "n.md"), "1\n");
});

for (const edited of [false, true]) test(`an in-place write cut short is finished${edited ? ", and an edit made since is kept" : ""}`, async () => {
  const [a, b] = await devices(true, false);
  const long = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  put(a.dir, "n.md", long); await a.sync(); await b.sync();
  put(a.dir, "n.md", `${long}\nmore\n`); await a.sync();
  const note = path.join(b.dir, "n.md");
  await assert.rejects(b.make((own) => ({ writeFile: (async (f: string, d: Uint8Array) => {
    if (f !== "/n.md") return own.writeFile(f, d);
    await own.writeFile(f, d.subarray(0, 40)); throw new Error("killed");
  }) as never })).sync(), /killed/);
  assert.equal(fs.statSync(note).size, 40);
  if (edited) fs.appendFileSync(note, "typed after the crash");
  await b.sync(); await a.sync();
  for (const d of [a, b]) assert.equal(get(d.dir, "n.md"), `${long}\nmore\n`);
  const copies = fs.readdirSync(b.dir).filter((f) => f.includes("(conflict"));
  assert.equal(copies.length, edited ? 1 : 0);
  if (edited) assert.match(get(b.dir, copies[0]), /typed after the crash/);
});

// ---- the plugin's parts that need no Obsidian; test/sealed/e2e.mts runs the whole of it

test("plugin: Obsidian learns of a note moved in from a hidden folder, and of one that goes", async () => {
  const dir = dirOf(), a = phoneAdapter(dir), p = vaultFs(a, normalize).promises;
  await p.mkdir("/.obsidian/x", { recursive: true }); await p.mkdir("/Pages");
  await p.writeFile("/.obsidian/x/tmp", Buffer.from("made-up\n")); // a Buffer this small shares its memory with others
  await p.rename("/.obsidian/x/tmp", "/Pages/a.md");
  assert.equal(get(dir, "Pages/a.md"), "made-up\n"); assert.deepEqual([...a.shown], ["Pages/a.md"]);
  await p.rename("/Pages/a.md", "/.trash/1234 a.md");
  assert.deepEqual([...a.shown], []); assert.equal(get(dir, ".trash/a.md"), "made-up\n");
});

test("plugin: errors, folders and names are what the engine expects", async () => {
  const dir = dirOf(), p = vaultFs(phoneAdapter(dir), normalize).promises, enoent = { code: "ENOENT" };
  for (const f of [p.stat, p.lstat, p.readFile, p.readdir, p.unlink, p.rm] as ((f: string) => Promise<unknown>)[]) await assert.rejects(f("/none"), enoent);
  await assert.rejects(p.rename("/none", "/b"), enoent); await p.rm("/none", { force: true });
  put(dir, "d/late.md", "kept\n"); await p.rmdir("/d"); // Obsidian's own rmdir on a phone would delete the note
  assert.equal(get(dir, ".trash/d/late.md"), "kept\n");
  put(dir, "a\u00a0b.md", "1\n");
  assert.deepEqual((await p.readdir("/", { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name), ["a b.md"]);
});

test("plugin: one run at a time, one more for whatever asked meanwhile", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let runs = 0, finish = () => {};
    const s = new Scheduler(() => { runs++; return new Promise<void>((done) => { finish = done; }); }, 3000), turn = async () => { for (let i = 0; i < 9; i++) await null; };
    s.edited(); mock.timers.tick(2000); s.edited(); mock.timers.tick(2999); assert.equal(runs, 0, "3 s from the last edit, not the first");
    mock.timers.tick(1); assert.equal(runs, 1);
    let done = false; void s.now().then(() => { done = true; }); void s.now(); s.edited(); mock.timers.tick(3000);
    assert.equal(runs, 1, "never two at once");
    finish(); await turn(); assert.equal(runs, 2); assert.ok(!done, "the run it asked for has not finished");
    finish(); await turn(); assert.equal(runs, 2, "three requests, one run"); assert.ok(done);
    s.edited(); void s.now(); mock.timers.tick(9000); await turn(); assert.equal(runs, 3, "syncing now covers the waiting edit");
    s.edited(); s.stop(); finish(); await turn(); mock.timers.tick(9000); await s.now(); assert.equal(runs, 3);
  } finally { mock.timers.reset(); }
});

test("plugin: the built file has no way to reach the network or run text as code", async () => {
  const js = await bundleSealed();
  assert.doesNotMatch(js, /\brequestUrl\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\beval\b|new Function|\bimport\(|importScripts/);
  assert.deepEqual([...js.matchAll(/require\(("[^"]*")\)/g)].map((m) => m[1]), ['"obsidian"']);
  // the word is in isomorphic-git's error texts and command names; a call would be `fetch(`
  assert.doesNotMatch(js, /\bfetch\s*\(/);
  console.log(js.split("\n").filter((l) => /\bfetch\b/.test(l)).map((l) => `     fetch: ${l.trim().slice(0, 160)}`).join("\n"));
});

// ---- the command line

const PW = "made-up-test-password", bin = path.join(base, "bin"), chain = path.join(base, "keychain"), seen = path.join(base, "argv.log");
fs.mkdirSync(bin);
/** The two `security` calls the command line makes, over a file; every call's arguments are logged. */
fs.writeFileSync(path.join(bin, "security"), `#!/bin/sh
echo "$@" >>'${seen}'
case $1 in
  find-generic-password) [ -e '${chain}' ] || exit 44; cat '${chain}' ;;
  -i) read -r line; echo "\${line##* }" >'${chain}' ;;
esac
`, { mode: 0o755 });
fs.writeFileSync(seen, "");
const env = { PATH: `${bin}:${process.env.PATH}`, HOME: base, TMPDIR: os.tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const script = path.resolve(import.meta.dirname, "../sealed/cli.mts");
const cli = (args: string[], over: Record<string, string> = { PKS_SEALED_PASSWORD: PW }) => {
  const r = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...over }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.com", ...args], { cwd: dir, env, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const later = (s: number) => ["--now", new Date(Date.now() + s * 1000).toISOString()];
/** An encrypted upstream with one note, and `a` and `b`, two vaults on it. */
async function vaults() {
  const dir = dirOf(), up = path.join(dir, "up.git"), a = path.join(dir, "a"), b = path.join(dir, "b");
  git(dir, "init", "-q", "--bare", "-b", "main", up);
  put(a, "Pages/Globex.md", "Globex\n");
  git(a, "clone", "-q", up, "sealed");
  await createKey(fs, path.join(a, "sealed"), PW, 100_000);
  const first = cli(["sync", "--vault", a, "--leave", "--settle", "0"]);
  assert.equal(first.code, 0, first.err);
  const opened = cli(["open", "--repo", up, "--dir", b]);
  assert.equal(opened.code, 0, opened.err);
  return { dir, up, a, b, tip: () => git(up, "rev-parse", "main") };
}

test("init: stores a strong password once, and shows it nowhere", () => {
  const v = dirOf();
  const r = cli(["init", "--vault", v], {});
  assert.equal(r.code, 0, r.err);
  const pw = fs.readFileSync(chain, "utf8").trim();
  assert.match(pw, /^([a-z0-9]{4}-){7}[a-z0-9]{4}$/);
  assert.ok(![r.out, r.err, fs.readFileSync(seen, "utf8"), get(v, "sealed/key.json")].some((t) => t.includes(pw)), "the password showed");
  assert.match(cli(["init", "--vault", v], {}).err, /key\.json exists/);
  assert.match(cli(["init", "--vault", dirOf()], {}).err, /keychain item pks-sealed exists/);
  assert.equal(fs.readFileSync(chain, "utf8").trim(), pw);
  fs.rmSync(chain);
});

test("open, edit on both sides, sync", async () => {
  const { a, b, up } = await vaults();
  assert.equal(get(b, "Pages/Globex.md"), "Globex\n");
  put(b, "Pages/Sam Rivera.md", "met at Globex\n"); fs.chmodSync(path.join(b, "Pages/Globex.md"), 0o755);
  let r = cli(["sync", "--vault", b, "--leave", "--settle", "0", "--message", "from b"]);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /pushed/);
  r = cli(["sync", "--vault", a]);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /pulled 1/);
  assert.equal(get(a, "Pages/Sam Rivera.md"), "met at Globex\n");
  assert.ok(fs.statSync(path.join(a, "Pages/Globex.md")).mode & 0o100);
  const all = spawnSync("sh", ["-c", "git log --all --format=fuller; git ls-tree -r main --name-only; git cat-file --batch-all-objects --batch"], { cwd: up, env, encoding: "latin1", maxBuffer: 1 << 28 }).stdout;
  assert.ok(all.length > 500 && !/Rivera|Globex|from b|Pages/.test(all));
});

test("open from a shallow checkout, as a GitHub Actions run has it: the same files, and the checkout is left as it was", async () => {
  const { dir, up, a } = await vaults(), checkout = path.join(dir, "checkout"), c = path.join(dir, "c");
  put(a, "Pages/Sam Rivera.md", "met at Globex\n"); put(a, "run.sh", "#!/bin/sh\n"); fs.chmodSync(path.join(a, "run.sh"), 0o755);
  const sent = cli(["sync", "--vault", a, "--leave", "--settle", "0"]);
  assert.equal(sent.code, 0, sent.err);
  git(dir, "clone", "-q", "--depth", "1", `file://${up}`, checkout);
  assert.equal(git(checkout, "rev-parse", "--is-shallow-repository"), "true");
  const was = git(checkout, "for-each-ref"), head = git(checkout, "rev-parse", "HEAD");
  const r = cli(["open", "--repo", checkout, "--dir", c]);
  assert.equal(r.code, 0, r.err);
  /** Every file of a vault outside sealed/: its path, whether it is executable, its text. */
  const files = (v: string) => fs.readdirSync(v, { recursive: true, encoding: "utf8" })
    .filter((p) => !/^sealed(\/|$)/.test(p) && fs.statSync(path.join(v, p)).isFile()).sort()
    .map((p) => [p, !!(fs.statSync(path.join(v, p)).mode & 0o100), get(v, p)]);
  assert.equal(files(a).length, 3);
  assert.deepEqual(files(c), files(a));
  assert.equal(git(checkout, "status", "--porcelain"), "");
  assert.deepEqual([git(checkout, "rev-parse", "HEAD"), git(checkout, "for-each-ref")], [head, was]);
});

test("arguments, and a change's time is when it happened, not the file's mtime", () => {
  assert.deepStrictEqual(parseArgs(["--vault", "v"]), { vault: "v", leave: false, settle: 3, quiet: 60, commitAfter: 600, timeout: 20, now: null, skipCiUnlessDue: false });
  assert.equal(parseArgs(["--vault", "v", "--settle", "0.3", "--leave"]).settle, 0.3);
  assert.throws(() => parseArgs(["--vault", "v", "--quiet", "x"]));
  assert.throws(() => parseArgs(["--vault", "v", "--prefix", "p"]), /unknown argument/);
  assert.throws(() => parseArgs([]));
  const dir = dirOf(), started = Date.now() - 2000, old = new Date(Date.now() - 3600_000);
  put(dir, "Pages/Ideas.md", "Ideas\n"); put(dir, "Pages/Globex.md", "Globex\n");
  fs.utimesSync(path.join(dir, "Pages/Ideas.md"), old, old); // as `cp -p` or an unzip leaves it
  assert.ok(newestChange(dir, ["Pages/Ideas.md"]) >= started, "a copied-in file with an old mtime");
  fs.renameSync(path.join(dir, "Pages/Ideas.md"), path.join(dir, "Pages/Ideas (old).md"));
  assert.ok(newestChange(dir, ["Pages/Ideas (old).md"]) >= started, "a rename keeps the mtime");
  fs.rmSync(path.join(dir, "Pages/Globex.md"));
  assert.ok(newestChange(dir, ["Pages/Globex.md"]) >= started, "a file that is gone: its folder's time");
  assert.equal(newestChange(dir, []), -Infinity);
});

test("timer: waits on a recent edit, commits an old one; leave with nothing to send stays offline", async () => {
  const { a, up, tip } = await vaults(), was = tip();
  put(a, "Pages/n.md", "1\n");
  let r = cli(["sync", "--vault", a]);
  assert.equal(r.code, 0); assert.match(r.out, /waiting/); assert.equal(tip(), was);
  r = cli(["sync", "--vault", a, ...later(120)]);
  assert.equal(r.code, 0); assert.equal(tip(), was, "2 minutes old: only a pull would commit it");
  r = cli(["sync", "--vault", a, ...later(700)]);
  assert.equal(r.code, 0); assert.notEqual(tip(), was);
  fs.renameSync(up, `${up}.away`);
  assert.equal(cli(["sync", "--vault", a, "--leave"]).code, 0);
  assert.equal(cli(["sync", "--vault", a]).code, 1, "the timer does use the network");
  put(a, "Pages/n.md", "2\n");
  assert.equal(cli(["sync", "--vault", a, "--leave", "--settle", "0"]).code, 1);
  fs.renameSync(`${up}.away`, up);
  const before = tip();
  assert.equal(cli(["sync", "--vault", a]).code, 0);
  assert.notEqual(tip(), before);
});

test("exit codes: push refused 3, half-done rebase 1, no or wrong password 1 with nothing touched", async () => {
  const { a, up, tip } = await vaults(), was = tip();
  put(a, "Pages/n.md", "1\n");
  for (const pw of [{}, { PKS_SEALED_PASSWORD: "wrong" }] as Record<string, string>[]) {
    const r = cli(["sync", "--vault", a, "--leave", "--settle", "0"], pw);
    assert.equal(r.code, 1); assert.match(r.err, /password/); assert.equal(tip(), was); assert.equal(git(path.join(a, "sealed"), "status", "--porcelain"), "");
  }
  put(up, "hooks/pre-receive", "#!/bin/sh\nexit 1\n"); fs.chmodSync(path.join(up, "hooks/pre-receive"), 0o755);
  assert.equal(cli(["sync", "--vault", a, "--leave", "--settle", "0"]).code, 3);
  fs.rmSync(path.join(up, "hooks/pre-receive"));
  const half = path.join(a, "sealed/.git/rebase-merge"); fs.mkdirSync(half);
  assert.equal(cli(["sync", "--vault", a]).code, 1);
  fs.rmdirSync(half);
  assert.equal(cli(["sync", "--vault", a]).code, 0); assert.notEqual(tip(), was);
});

test("--skip-ci-unless-due: only a push that changes an open due task starts a run", async () => {
  const { a, b, up } = await vaults(), away = `${up}.away`;
  const flag = "--skip-ci-unless-due", leave = ["--leave", "--settle", "0"], said = () => git(up, "log", "-1", "--format=%s", "main");
  /** Syncs `v`, after writing `text` to its page, and returns the message of the upstream's last commit. */
  const sync = (text: string | null, args = [flag, ...leave], v = a, code = 0) => {
    if (text !== null) put(v, "Pages/n.md", text);
    const r = cli(["sync", "--vault", v, ...args]);
    assert.equal(r.code, code, r.err);
    return code ? "" : said();
  };
  const SKIP = "sync [skip ci]", x = "- [ ] X due: 2027-01-05\n", y = "- [ ] Y due: 2027-01-06\n";
  assert.equal(sync("1\n"), "sync", "nothing to compare with yet");
  assert.equal(sync("2\n"), SKIP, "no due task");
  assert.equal(sync(`${x}2\n`), "sync", "added");
  assert.equal(sync(`${x}3\n`), SKIP, "an unrelated edit");
  assert.equal(sync(`- [ ] X due: 2027-01-07\n3\n`), "sync", "moved");
  assert.equal(sync(`- [x] X due: 2027-01-07\n3\n`), "sync", "finished");
  assert.equal(sync("4\n", leave), "sync", "without the flag");
  assert.equal(sync("5\n"), SKIP);

  // a push that fails: the unmarked commit is followed by an unrelated one, which GitHub would go by
  fs.renameSync(up, away); sync(x, undefined, a, 1); sync(`${x}6\n`, undefined, a, 1); fs.renameSync(away, up);
  assert.equal(sync(null), "sync");
  assert.equal(git(up, "log", "-2", "--format=%s", "main"), "sync\nsync");
  assert.equal(sync(`${x}7\n`), SKIP);

  // a due task that is in the folder but not sealed when an earlier commit is pushed
  fs.renameSync(up, away); sync("8\n", undefined, a, 1); fs.renameSync(away, up);
  assert.equal(sync(y, [flag, ...later(120)]), "sync");
  assert.equal(git(path.join(up), "rev-list", "--count", "main"), git(path.join(a, "sealed"), "rev-list", "--count", "HEAD"));
  assert.equal(sync(null), "sync", "the push that carries it");

  // the other device's push started a run on other tasks, so going back to the earlier ones is a change
  sync(null, [], b); assert.equal(get(b, "Pages/n.md"), y); sync("9\n", leave, b);
  assert.equal(sync(null, [flag]), "sync"); assert.equal(get(a, "Pages/n.md"), "9\n");
  assert.equal(sync(y), "sync");
  assert.equal(sync(`${y}10\n`), SKIP);
});

test("mirror: follows the vault, and its failure never blocks the encrypted sync", async () => {
  const { dir, a, tip } = await vaults(), old = path.join(dir, "old.git"), m = path.join(dir, "mirror");
  git(dir, "init", "-q", "--bare", "-b", "main", old); git(dir, "clone", "-q", old, m);
  put(m, "Pages/Gone.md", "old\n"); git(m, "add", "-A"); git(m, "commit", "-q", "-m", "seed"); git(m, "push", "-q", "origin", "HEAD:main"); git(m, "switch", "-q", "-c", "trial");
  const args = ["sync", "--vault", a, "--leave", "--settle", "0", "--mirror", m, "--mirror-branch", "trial"], main = git(old, "rev-parse", "main");
  put(a, "run.sh", "#!/bin/sh\n"); fs.chmodSync(path.join(a, "run.sh"), 0o755);
  let r = cli(args);
  assert.equal(r.code, 0, r.err); assert.match(r.out, /mirrored/, r.err);
  assert.match(git(old, "ls-tree", "-r", "trial"), /^100644 .*Pages\/Globex.md\n100755 .*run.sh$/);
  assert.equal(git(old, "rev-parse", "main"), main);
  fs.renameSync(old, `${old}.away`);
  const was = tip();
  put(a, "Pages/n.md", "1\n"); r = cli(args);
  assert.equal(r.code, 0); assert.match(r.err, /mirror:/); assert.notEqual(tip(), was);
  fs.renameSync(`${old}.away`, old);
  cli(args); // nothing new to seal: the mirror still catches up
  assert.equal(git(old, "show", "trial:Pages/n.md"), "1");
  git(m, "switch", "-q", "main"); put(a, "Pages/n.md", "2\n"); r = cli(args);
  assert.match(r.err, /is on main, not trial/); assert.equal(get(m, "Pages/Gone.md"), "old\n"); assert.equal(r.code, 0);
});

test("two vaults push at once", async () => {
  const { a, b } = await vaults();
  put(a, "Pages/a.md", "a\n"); put(b, "Pages/b.md", "b\n");
  const go = (v: string) => new Promise<number | null>((done) => { spawn(process.execPath, [script, "sync", "--vault", v, "--leave", "--settle", "0"], { env: { ...env, PKS_SEALED_PASSWORD: PW }, stdio: "inherit" }).on("close", done); });
  assert.deepEqual(await Promise.all([go(a), go(b)]), [0, 0]);
  for (const v of [a, b, a]) assert.equal(cli(["sync", "--vault", v]).code, 0);
  for (const v of [a, b]) assert.ok(has(v, "Pages/a.md") && has(v, "Pages/b.md"));
});

// ---- the scenarios, one random run each; `npm run sealed-scenarios` is the long version, with the full control
for (const args of [["--seeds", "1"], ["--control", "--fs", "phone", "--test", "S3"]]) test(`scenarios ${args.join(" ")}`, async () => {
  const p = spawn(process.execPath, [path.join(import.meta.dirname, "sealed/scenarios.mts"), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let out = ""; p.stdout.on("data", (d) => { out += d; });
  assert.equal(await new Promise((r) => p.on("close", r)), 0, out);
});
