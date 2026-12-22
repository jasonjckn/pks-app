/* Tests for sync/sync.mts: each case builds, in a temp dir, a bare repo as the upstream, a "mac"
 * clone the script syncs and an "other" clone standing for the phone, and runs the script as a
 * child process:
 *   node --test-reporter=spec test/sync.mts
 * The script under test is a copy placed alone in a temp dir, so a relative import or an npm
 * package in it fails every case (a caller downloads just that one file). Change times are ctimes,
 * which can't be set: "edited 90 s ago" is `--now` 90 s ahead. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import type * as Sync from "../sync/sync.mts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pks-sync-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const script = path.join(base, "bin", "sync.mts");
fs.mkdirSync(path.dirname(script));
fs.copyFileSync(path.resolve(import.meta.dirname, "../sync/sync.mts"), script);
const S = await import(pathToFileURL(script).href) as typeof Sync;

/** Git with a fixed identity and no user or system config. */
const env = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Sam Rivera", GIT_AUTHOR_EMAIL: "sam@example.com",
  GIT_COMMITTER_NAME: "Sam Rivera", GIT_COMMITTER_EMAIL: "sam@example.com",
};
function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} in ${dir}: ${r.stderr}`);
  return r.stdout.trim();
}

type Fixture = { up: string, mac: string, other: string, dir: string };
let n = 0;
/** An upstream with one commit (`seed` files), cloned as "mac" and "other". */
function fixture(seed: Record<string, string> = { "Pages/Globex.md": "Globex\n" }): Fixture {
  const dir = path.join(base, `case-${++n}`);
  const up = path.join(dir, "up.git"), mac = path.join(dir, "mac"), other = path.join(dir, "other");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "--bare", "-b", "main", up);
  git(dir, "clone", "-q", up, other);
  for (const [f, text] of Object.entries(seed)) write(other, f, text);
  git(other, "add", "-A"); git(other, "commit", "-q", "-m", "seed"); git(other, "push", "-q", "origin", "HEAD:main");
  git(dir, "clone", "-q", up, mac);
  return { up, mac, other, dir };
}
function write(dir: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}
const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file), "utf8");
/** Commit and push from "other", as the phone would. */
function otherPushes(f: Fixture, file: string, text: string, msg = "iphone edits"): void {
  git(f.other, "pull", "-q", "--rebase");
  write(f.other, file, text);
  git(f.other, "add", "-A"); git(f.other, "commit", "-q", "-m", msg); git(f.other, "push", "-q");
}
/** Subjects on the upstream's main, newest first. */
const upLog = (f: Fixture): string[] => git(f.up, "log", "--format=%s", "main").split("\n");
const merges = (dir: string, ref = "HEAD"): string => git(dir, "log", "--merges", "--format=%h", ref);
const ahead = (s: number): string => new Date(Date.now() + s * 1000).toISOString();
/** A hook in the upstream; `once` makes it fail the first push only. */
function rejectPushes(f: Fixture, once = false): void {
  const mark = path.join(f.dir, "rejected");
  const hook = path.join(f.up, "hooks", "pre-receive");
  fs.writeFileSync(hook, once
    ? `#!/bin/sh\n[ -e '${mark}' ] && exit 0\ntouch '${mark}'\necho rejected once >&2\nexit 1\n`
    : "#!/bin/sh\necho rejected >&2\nexit 1\n");
  fs.chmodSync(hook, 0o755);
}
/** No conflict markers anywhere in the working tree (git grep exits 1 when nothing matches). */
function noMarkers(dir: string): void {
  const r = spawnSync("git", ["grep", "-l", "--untracked", "-e", "^<<<<<<<", "--", "."], { cwd: dir, env, encoding: "utf8" });
  assert.equal(r.status, 1, `conflict markers in: ${r.stdout}${r.stderr}`);
}

type Run = { code: number | null, out: string, err: string, ms: number };
const sync = (f: Fixture, ...args: string[]): Run => syncAt(f.mac, ...args);
function syncAt(vault: string, ...args: string[]): Run {
  const t = Date.now();
  const r = spawnSync(process.execPath, [script, "--vault", vault, "--prefix", "mac edits", ...args], { env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t };
}

test("pure parts: arguments, status paths, commit messages", () => {
  const a = S.parseArgs(["--vault", "v"]);
  assert.deepStrictEqual(a, { vault: "v", prefix: "edits", leave: false, settle: 3, quiet: 60, commitAfter: 600, timeout: 20, now: null });
  assert.equal(S.parseArgs(["--vault", "v", "--settle", "0.3"]).settle, 0.3);
  assert.throws(() => S.parseArgs(["--vault", "v", "--quiet", "x"]));
  assert.throws(() => S.parseArgs([]));
  assert.deepStrictEqual(S.statusPaths(" M Pages/A.md\0?? b c.md\0R  New.md\0Old.md\0"), ["Pages/A.md", "b c.md", "New.md", "Old.md"]);
  assert.equal(S.commitMessage("mac edits", ["Daily/2026-01-01.md", "Pages/Globex.md"]), "mac edits: 2026-01-01, Globex");
  assert.equal(S.commitMessage("e", ["a.md", "b.md", "c.md", "d.md", "e.md"]), "e: a, b, c +2");
  assert.equal(S.commitMessage("e", ["x/a.md", "y/a.md", "scan.pdf"]), "e: a, scan.pdf");
});

test("one sitting over several timer runs becomes one commit on --leave", () => {
  const f = fixture(), before = upLog(f).length;
  for (const [file, text] of [["Pages/Globex.md", "Globex\nmore\n"], ["Pages/Sam Rivera.md", "Sam\n"], ["Pages/Globex.md", "Globex\nmore\nand more\n"]]) {
    write(f.mac, file, text);
    const r = sync(f, "--now", ahead(90));
    assert.equal(r.code, 0, r.err);
    assert.equal(git(f.mac, "rev-list", "--count", "HEAD"), "1", "timer mode commits nothing mid-sitting");
  }
  const r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^committed [0-9a-f]{7} "mac edits: Globex, Sam Rivera" \(last change 9\d s ago\)\npushed [0-9a-f]{7}\n$/);
  assert.equal(upLog(f).length, before + 1);
  assert.equal(git(f.mac, "status", "--porcelain"), "");
});

test("a deletion alone, or a rename alone, made just now counts as a recent change", () => {
  const f = fixture({ "Pages/Globex.md": "Globex\n", "Pages/Ideas.md": "Ideas\n" });
  fs.rmSync(path.join(f.mac, "Pages/Globex.md"));
  let r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^changed \d+ s ago; waiting\n$/);
  git(f.mac, "checkout", "-q", "--", ".");
  // an old mtime, which a rename keeps: read by mtime this would look an hour old
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(f.mac, "Pages/Ideas.md"), old, old);
  fs.renameSync(path.join(f.mac, "Pages/Ideas.md"), path.join(f.mac, "Pages/Ideas (old).md"));
  r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^changed \d+ s ago; waiting\n$/);
  assert.equal(git(f.mac, "rev-list", "--count", "HEAD"), "1");
  assert.equal(upLog(f).length, 1);
});

test("a file copied in just now with an old mtime counts as a recent change", () => {
  const f = fixture();
  const file = path.join(f.mac, "Pages/Sam Rivera.md"), old = new Date(Date.now() - 3600_000);
  fs.writeFileSync(file, "Sam\n");
  fs.utimesSync(file, old, old); // as `cp -p` or an unzip leaves it; read by mtime it is past --commit-after
  const r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^changed \d+ s ago; waiting\n$/);
  assert.equal(upLog(f).length, 1);
});

test("a push rejected once: fetches again, pushes, exits 0", () => {
  const f = fixture();
  rejectPushes(f, true);
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  const r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(f.dir, "rejected")), "the hook rejected the first push");
  assert.equal(upLog(f)[0], "mac edits: Globex");
});

test("an unpushed commit plus a newer edit, other pushes another file: both rebased and pushed", () => {
  const f = fixture();
  write(f.mac, "Pages/Globex.md", "Globex\nlocal\n");
  git(f.mac, "commit", "-q", "-am", "local work");
  write(f.mac, "Pages/Sam Rivera.md", "Sam\n");
  otherPushes(f, "Pages/Ideas.md", "Ideas\n");
  const r = sync(f, "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.deepStrictEqual(upLog(f), ["mac edits: Sam Rivera", "local work", "iphone edits", "seed"]);
  assert.equal(merges(f.up, "main"), "");
  assert.equal(read(f.mac, "Pages/Ideas.md"), "Ideas\n");
  assert.equal(git(f.mac, "status", "--porcelain"), "");
});

test("an untracked file where an incoming commit adds one: exit 2, the Mac's text kept", () => {
  const f = fixture();
  otherPushes(f, "Pages/Ideas.md", "theirs\n");
  write(f.mac, "Pages/Ideas.md", "mine\n");
  const r = sync(f, "--now", ahead(90));
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(read(f.mac, "Pages/Ideas.md"), "mine\n");
  noMarkers(f.mac);
  assert.equal(git(f.mac, "status", "--porcelain"), "");
  assert.ok(!fs.existsSync(path.join(f.mac, ".git/rebase-merge")));
  assert.deepStrictEqual(upLog(f), ["iphone edits", "seed"]);
});

test("--timeout 1 with a transport that hangs: exit 1 within about 2 s", () => {
  const f = fixture();
  git(f.mac, "remote", "set-url", "origin", "git@example.com:sam/vault.git");
  git(f.mac, "config", "core.sshCommand", "sh -c 'cat >/dev/null'");
  git(f.mac, "config", "ssh.variant", "simple");
  const r = sync(f, "--timeout", "1");
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /ran out of time/);
  assert.ok(r.ms < 2500, `took ${r.ms} ms`);
});

test("--leave commits and pushes, naming the pages", () => {
  const f = fixture();
  for (const p of ["Daily/2026-01-01.md", "Pages/Globex.md", "Pages/Sam Rivera.md", "_attachments/scan.jpg"]) write(f.mac, p, "x\n");
  let r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.equal(upLog(f)[0], "mac edits: 2026-01-01, Globex, Sam Rivera +1");
  write(f.mac, "Pages/Ideas.md", "x\n"); write(f.mac, "_attachments/scan.jpg", "y\n");
  r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.equal(upLog(f)[0], "mac edits: Ideas, scan.jpg");
});

test("--leave with a file changed just now waits for --settle, then commits it", () => {
  const f = fixture();
  write(f.mac, "Pages/Globex.md", "Globex\nnow\n");
  const r = sync(f, "--leave", "--settle", "0.3");
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 300, `took ${r.ms} ms`);
  assert.equal(upLog(f)[0], "mac edits: Globex");
});

test("--leave on a clean tree with nothing ahead makes no network call", () => {
  const f = fixture();
  git(f.mac, "remote", "set-url", "origin", path.join(f.dir, "missing.git"));
  const r = sync(f, "--leave");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out + r.err, "");
});

test("timer mode: other pushed another file, Mac has edits: pull lands, edits intact, no commit", () => {
  const f = fixture();
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  otherPushes(f, "Pages/Ideas.md", "Ideas\n");
  const r = sync(f, "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "pulled 1 commit(s)\n");
  assert.equal(git(f.mac, "rev-parse", "HEAD"), git(f.up, "rev-parse", "main"));
  assert.equal(read(f.mac, "Pages/Ideas.md"), "Ideas\n");
  assert.equal(read(f.mac, "Pages/Globex.md"), "Globex\nmac\n");
  assert.equal(git(f.mac, "status", "--porcelain"), "M Pages/Globex.md");
  assert.deepStrictEqual(upLog(f), ["iphone edits", "seed"]);
});

const lines = "one\ntwo\nthree\nfour\nfive\n";
test("timer mode: other pushed the same file on other lines: committed, rebased, pushed", () => {
  const f = fixture({ "Pages/Globex.md": lines });
  otherPushes(f, "Pages/Globex.md", lines.replace("five", "FIVE"));
  write(f.mac, "Pages/Globex.md", lines.replace("one", "ONE"));
  const r = sync(f, "--now", ahead(90));
  assert.equal(r.code, 0, r.err);
  assert.deepStrictEqual(upLog(f), ["mac edits: Globex", "iphone edits", "seed"]);
  assert.equal(merges(f.up, "main"), "");
  assert.equal(read(f.mac, "Pages/Globex.md"), "ONE\ntwo\nthree\nfour\nFIVE\n");
});

test("a true conflict: exit 2, no markers, the local commit kept unpushed, again on the next run", () => {
  const f = fixture({ "Pages/Globex.md": lines });
  otherPushes(f, "Pages/Globex.md", lines.replace("three", "theirs"));
  write(f.mac, "Pages/Globex.md", lines.replace("three", "mine"));
  for (let i = 0; i < 2; i++) {
    const r = sync(f, "--now", ahead(90));
    assert.equal(r.code, 2, r.out + r.err);
    assert.equal(read(f.mac, "Pages/Globex.md"), lines.replace("three", "mine"));
    noMarkers(f.mac);
    assert.equal(git(f.mac, "status", "--porcelain"), "");
    assert.equal(git(f.mac, "log", "-1", "--format=%s"), "mac edits: Globex");
    assert.equal(git(f.mac, "rev-list", "--count", "@{u}..HEAD"), "1");
    assert.deepStrictEqual(upLog(f), ["iphone edits", "seed"]);
  }
});

test("timer mode skips an edit younger than --quiet and commits one older than --commit-after", () => {
  const f = fixture();
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  let r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^changed [0-9] s ago; waiting\n$/);
  r = sync(f, "--now", ahead(599));
  assert.equal(r.code, 0, r.err);
  assert.equal(upLog(f).length, 1);
  r = sync(f, "--now", ahead(601));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^committed [0-9a-f]{7} "mac edits: Globex" \(last change 60\d s ago\)\npushed /);
  assert.equal(upLog(f)[0], "mac edits: Globex");
});

test("a push that fails twice: exit 3, the commit kept; the next run pushes it", () => {
  const f = fixture();
  rejectPushes(f);
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  let r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 3, r.out + r.err);
  assert.equal(git(f.mac, "rev-list", "--count", "@{u}..HEAD"), "1");
  fs.rmSync(path.join(f.up, "hooks", "pre-receive"));
  r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.equal(upLog(f)[0], "mac edits: Globex");
});

test("offline with a commit to send: exit 1; back online the next run pushes it", () => {
  const f = fixture();
  git(f.mac, "remote", "set-url", "origin", path.join(f.dir, "missing.git"));
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  let r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(git(f.mac, "rev-list", "--count", "@{u}..HEAD"), "1");
  git(f.mac, "remote", "set-url", "origin", f.up);
  r = sync(f);
  assert.equal(r.code, 0, r.err);
  assert.equal(upLog(f)[0], "mac edits: Globex");
});

test("a merge in progress: exit 1, nothing changes", () => {
  const f = fixture();
  const head = git(f.mac, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.mac, ".git", "MERGE_HEAD"), head + "\n");
  write(f.mac, "Pages/Globex.md", "Globex\nmac\n");
  const r = sync(f, "--leave", "--now", ahead(90));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /MERGE_HEAD/);
  assert.equal(git(f.mac, "rev-parse", "HEAD"), head);
  assert.equal(git(f.mac, "status", "--porcelain"), "M Pages/Globex.md");
  assert.equal(upLog(f).length, 1);
});

/* Several computers and a phone on one repo is a promise, not an accident: keep these passing. */

/** The fixture plus a second computer's clone. */
function twoMacs(seed?: Record<string, string>): Fixture & { mac2: string } {
  const f = fixture(seed), mac2 = path.join(f.dir, "mac2");
  git(f.dir, "clone", "-q", f.up, mac2);
  return { ...f, mac2 };
}
/** Every clone is clean, at the upstream's commit, with no merge commit or conflict marker. */
function converged(f: Fixture & { mac2: string }): void {
  git(f.other, "pull", "-q", "--rebase");
  for (const dir of [f.mac, f.mac2, f.other]) {
    assert.equal(git(dir, "rev-parse", "HEAD"), git(f.up, "rev-parse", "main"), dir);
    assert.equal(git(dir, "status", "--porcelain"), "", dir);
    noMarkers(dir);
  }
  assert.equal(merges(f.up, "main"), "");
}

test("two computers and a phone: edits made on all three reach all three", () => {
  const f = twoMacs();
  write(f.mac, "Pages/Ideas.md", "one\n");
  write(f.mac2, "Pages/Sam Rivera.md", "two\n");
  otherPushes(f, "Pages/Trip.md", "phone\n");
  for (const dir of [f.mac, f.mac2]) {
    const r = syncAt(dir, "--leave", "--now", ahead(90));
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(syncAt(f.mac).code, 0);
  converged(f);
  for (const page of ["Ideas", "Sam Rivera", "Trip"]) assert.ok(fs.existsSync(path.join(f.mac, `Pages/${page}.md`)), page);
});

test("two computers start the same union-merged daily note: both lines kept", () => {
  const f = twoMacs({ ".gitattributes": "Daily/*.md merge=union\n" });
  write(f.mac, "Daily/2026-01-05.md", "- one\n");
  write(f.mac2, "Daily/2026-01-05.md", "- two\n");
  for (const dir of [f.mac, f.mac2]) assert.equal(syncAt(dir, "--leave", "--now", ahead(90)).code, 0);
  assert.equal(syncAt(f.mac).code, 0);
  converged(f);
  assert.deepStrictEqual(read(f.mac, "Daily/2026-01-05.md").trim().split("\n").sort(), ["- one", "- two"]);
});

test("two computers with a true conflict: the second keeps its text, the first and the phone go on", () => {
  const f = twoMacs();
  write(f.mac, "Pages/Globex.md", "one\n");
  write(f.mac2, "Pages/Globex.md", "two\n");
  assert.equal(syncAt(f.mac, "--leave", "--now", ahead(90)).code, 0);
  assert.equal(syncAt(f.mac2, "--leave", "--now", ahead(90)).code, 2);
  assert.equal(read(f.mac2, "Pages/Globex.md"), "two\n");
  noMarkers(f.mac2);
  otherPushes(f, "Pages/Trip.md", "phone\n");
  assert.equal(syncAt(f.mac).code, 0);
  assert.equal(git(f.mac, "rev-parse", "HEAD"), git(f.up, "rev-parse", "main"));
});

test("nothing to do: exit 0, no empty commit", () => {
  const f = fixture();
  const head = git(f.mac, "rev-parse", "HEAD");
  for (const args of [[], ["--leave"]]) {
    const r = sync(f, ...args);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "");
  }
  assert.equal(git(f.mac, "rev-parse", "HEAD"), head);
  assert.equal(upLog(f).length, 1);
});
