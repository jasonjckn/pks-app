/* Encrypted vault sync from the command line: the Mac's timer, a cloud session, a scratch clone.
 * Node 26+, git on PATH, and this repo's npm packages.
 *
 *   node sealed/cli.mts init --vault DIR
 *   node sealed/cli.mts sync --vault DIR [--leave] [--message TEXT] [--mirror DIR --mirror-branch NAME]
 *                            [--settle S] [--quiet S] [--commit-after S] [--timeout S] [--now ISO]
 *                            [--skip-ci-unless-due]
 *   node sealed/cli.mts open --repo URL --dir DIR
 *
 * A vault folder holds the readable notes and, in sealed/, a clone of the encrypted repo: the only
 * thing that is ever pushed. The readable history is in sealed/.git/sealed-engine, on this device only.
 *
 * init  makes a random 160-bit password, stores it in the macOS keychain (item `pks-sealed`) and
 *       writes sealed/key.json. Refuses when either exists. It never prints the password.
 * sync  keeps the vault in step with its upstream, in one of two modes:
 *       - Timer (no --leave), for a run every minute or so: skips the run when a file changed less
 *         than --quiet s ago (default 60); seals what is unsealed when an incoming change needs it
 *         (the engine merges commits, not folders) or when the newest change is --commit-after s old
 *         (default 600, a net for a dead "left" signal); pulls; pushes.
 *       - Leave (--leave), when the user has left: waits until nothing changed in the last --settle s
 *         (default 3; autosave), at most 10 s, then seals everything, pulls and pushes. With nothing
 *         to send it exits 0 without touching the network.
 *       A file's change time is its ctime (lstat), or for one that is gone, the ctime of its nearest
 *       existing directory; not mtime, which a rename or a copied-in file keeps from before and a
 *       deletion doesn't have. --timeout (default 20 s) is the budget for the whole run: each network
 *       call gets what is left of it, and a run out of budget exits 1, keeping what it sealed for the
 *       next run. --now (for tests) sets what the clock reads when the run starts; it still advances.
 *       --mirror: afterwards, copies the last synced state, readable, into DIR (a clone made for this)
 *       and pushes it to that branch. A mirror failure is reported and retried next run, and changes
 *       neither the encrypted sync nor the exit status.
 *       --skip-ci-unless-due: the outer commit's message is `sync [skip ci]`, for which GitHub starts no
 *       run, unless the open due tasks differ from those of the last push that started one. GitHub goes by
 *       the last commit of a push, so commits stay unmarked until such a push succeeds. The last sealed
 *       state is compared, never the folder, which can hold a task that a later push will carry. After a
 *       pull, the next commit is unmarked: the other device's push may have started a run on other tasks.
 * open  clones the encrypted repo into DIR/sealed and fills DIR with the readable vault.
 *
 * The password: the keychain item `pks-sealed`, else the environment variable PKS_SEALED_PASSWORD.
 * No lock: a caller with more than one trigger wraps it in one (`lockf`, `flock`).
 * Exit status: 0 done, nothing to do, or waiting on a recent edit; 1 other failure; 2 conflict in the
 * encrypted repo (never expected: its files are only added or removed); 3 push failed. */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isNotePath } from "../plugin/src/core.ts";
import { remindersIn } from "../reminders/reminders.mts";
import { createKey, openKey, POLICY, SealedRepo, type Report } from "./engine.mts";

class Exit extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

export type Args = { vault: string, leave: boolean, settle: number, quiet: number, commitAfter: number, timeout: number, now: number | null, skipCiUnlessDue: boolean };

/** The arguments of `sync`, once `take` has removed the ones with text values. */
export function parseArgs(argv: string[]): Args {
  const a: Args = { vault: "", leave: false, settle: 3, quiet: 60, commitAfter: 600, timeout: 20, now: null, skipCiUnlessDue: false };
  const secs = (k: string, v: string | undefined): number => {
    const n = Number(v);
    if (v === undefined || v === "" || !Number.isFinite(n) || n < 0) throw new Error(`${k} needs a number of seconds, got ${v}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--vault") a.vault = argv[++i] ?? "";
    else if (k === "--leave") a.leave = true;
    else if (k === "--skip-ci-unless-due") a.skipCiUnlessDue = true;
    else if (k === "--settle") a.settle = secs(k, argv[++i]);
    else if (k === "--quiet") a.quiet = secs(k, argv[++i]);
    else if (k === "--commit-after") a.commitAfter = secs(k, argv[++i]);
    else if (k === "--timeout") a.timeout = secs(k, argv[++i]);
    else if (k === "--now") {
      const v = argv[++i], t = Date.parse(v ?? "");
      if (Number.isNaN(t)) throw new Error(`--now needs an ISO time, got ${v}`);
      a.now = t;
    } else throw new Error(`unknown argument ${k}`);
  }
  if (!a.vault) throw new Error("--vault DIR is required");
  return a;
}

/** Newest change time (ms) among `paths` under `root`: a path's ctime, or for a path that is gone,
 * its nearest existing directory's (a deletion or rename changes that directory's ctime). */
export function newestChange(root: string, paths: string[]): number {
  let newest = -Infinity;
  for (const p of paths) {
    let at = path.join(root, p);
    for (;;) {
      try { newest = Math.max(newest, fs.lstatSync(at).ctimeMs); break; }
      catch { const up = path.dirname(at); if (up === at || !up.startsWith(root)) break; at = up; }
    }
  }
  return newest;
}
const ITEM = "pks-sealed", ENV = "PKS_SEALED_PASSWORD";
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };
delete env[ENV]; // git and its hooks have no use for it
const AS = ["-c", "user.name=sync", "-c", "user.email=sync@invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"];

type Git = { ok: boolean, out: string, err: string };
/** Runs git in `dir`; `until` (ms since the epoch) bounds a call that uses the network. */
function run(dir: string, args: string[], until?: number): Git {
  const timeout = until === undefined ? undefined : until - Date.now();
  if (timeout !== undefined && timeout <= 0) throw new Exit(1, `out of time before git ${args[0]}`);
  const r = spawnSync("git", [...AS, ...args], { cwd: dir, env, encoding: "utf8", timeout, maxBuffer: 64 << 20 });
  if (r.error) throw new Exit(1, (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `git ${args[0]} ran out of time` : `git ${args[0]}: ${r.error.message}`);
  return { ok: r.status === 0, out: r.stdout, err: r.stderr.trim() };
}
function must(dir: string, args: string[], until?: number): string {
  const r = run(dir, args, until);
  if (!r.ok) throw new Exit(1, `git ${args.join(" ")} failed${r.err ? `: ${r.err}` : ""}`);
  return r.out.trim();
}
const count = (dir: string, range: string) => Number(must(dir, ["rev-list", "--count", range]));

// ---- the password

/** null when there is no such item, or no keychain (Linux). */
function keychain(): string | null {
  const r = spawnSync("security", ["find-generic-password", "-s", ITEM, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if ((r.error as NodeJS.ErrnoException)?.code === "ENOENT" || r.status === 44) return null; // 44: item not found
  if (r.status !== 0) throw new Exit(1, `can't read the keychain item ${ITEM}: ${r.stderr?.trim() || r.error?.message}`); // locked: not the same as absent
  return r.stdout.trim();
}
function password(): string {
  const p = keychain() || process.env[ENV];
  if (!p) throw new Exit(1, `no password: neither the keychain item ${ITEM} nor ${ENV} is set`);
  return p;
}
/** 160 random bits as 8 groups of 4, without letters that look alike, since a person may type it on the phone. */
function newPassword(): string {
  const abc = "abcdefghjkmnpqrstvwxyz0123456789"; // 32 characters: 5 bits each
  return [...crypto.randomBytes(32)].map((b) => abc[b & 31]).join("").match(/.{4}/g)!.join("-");
}

// ---- the vault

const sealedDir = (vault: string) => path.join(vault, "sealed");
async function openVault(vault: string): Promise<SealedRepo> {
  const sealed = sealedDir(vault);
  if (!fs.existsSync(path.join(sealed, ".git"))) throw new Exit(1, `${sealed} is not a clone of an encrypted repo`);
  const key = await openKey(fs, sealed, password());
  return new SealedRepo({ fs, posix: true, dir: vault, gitdir: path.join(must(sealed, ["rev-parse", "--absolute-git-dir"]), "sealed-engine"), sealed, key, now: Date.now, ...POLICY });
}
function report(r: Report): void {
  if (r.conflicts.length) console.log(`conflict copies: ${r.conflicts.join(", ")}`);
  if (r.unreadable.length) console.error(`sync: can't read ${r.unreadable.length} sealed file(s), left aside: ${r.unreadable.join(", ")}`);
  if (r.waiting.length) console.error(`sync: ${r.waiting.length} sealed file(s) wait for earlier ones that haven't arrived`);
  if (r.deferred.length) console.log(`changed during the sync, left for the next one: ${r.deferred.length} file(s)`);
}

async function init(vault: string): Promise<void> {
  const sealed = sealedDir(vault);
  if (fs.existsSync(path.join(sealed, "key.json"))) throw new Exit(1, `${sealed}/key.json exists: this vault already has a password`);
  if (keychain() !== null) throw new Exit(1, `the keychain item ${ITEM} exists: remove or rename it first, if you are sure nothing needs it`);
  const pw = newPassword();
  // through stdin: a process's arguments can be read by every other process
  const r = spawnSync("security", ["-i"], { input: `add-generic-password -a pks -s ${ITEM} -w ${pw}\n`, encoding: "utf8" });
  if (r.error || r.status !== 0 || keychain() !== pw) throw new Exit(1, `can't store the password in the keychain: ${r.error?.message ?? r.stderr.replaceAll(pw, "***").trim()}`);
  await createKey(fs, sealed, pw);
  console.log(`password stored in the keychain item ${ITEM}; wrote ${sealed}/key.json. Copy the password into your password manager: without it only this device's own notes remain.`);
}

const SKIP_CI = "[skip ci]";
/** A hash of the open due tasks in the last sealed state. */
async function dueFingerprint(repo: SealedRepo): Promise<string> {
  const due = (await repo.files()).filter((f) => isNotePath(f.path)).flatMap((f) => remindersIn(new TextDecoder().decode(f.data), f.path));
  return crypto.createHash("sha256").update(due.map((r) => `${r.key} ${r.date} ${r.time}`).sort().join("\n")).digest("hex");
}

type SyncArgs = Args & { message: string, mirror: string, mirrorBranch: string };
async function sync(a: SyncArgs, until: number): Promise<void> {
  const offset = a.now === null ? 0 : a.now - Date.now();
  const outer = sealedDir(a.vault), repo = await openVault(a.vault);
  const gitDir = must(outer, ["rev-parse", "--absolute-git-dir"]);
  for (const f of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) if (fs.existsSync(path.join(gitDir, f))) throw new Exit(1, `${f} present in ${outer}: finish or abort it first`);

  const pending = async () => {
    const s = await repo.status();
    return { ...s, age: s.changed.length ? (Date.now() + offset - newestChange(a.vault, s.changed)) / 1000 : Infinity };
  };
  const ranFile = path.join(gitDir, "pks-ci-fingerprint"); // the due tasks of the last push that started a run
  /** The due tasks' fingerprint; "" (equal to none) when it can't be computed, which never stops a sync. */
  const due = async (): Promise<string> => {
    try { return await dueFingerprint(repo); } catch (e) { console.error(`sync: can't compare the due tasks: ${(e as Error).message}`); return ""; }
  };
  const sameDue = async (): Promise<boolean> => {
    if (!a.skipCiUnlessDue || !fs.existsSync(ranFile)) return false;
    const now = await due();
    return now !== "" && now === fs.readFileSync(ranFile, "utf8");
  };
  const commitOuter = async (): Promise<void> => {
    if (!must(outer, ["status", "--porcelain"])) return;
    must(outer, ["add", "-A"]);
    must(outer, ["commit", "-q", "-m", (await sameDue()) ? `sync ${SKIP_CI}` : "sync"]); // GitHub reads this: it says nothing else
  };
  /** Runs the engine and commits what it put in sealed/. */
  const engine = async (age: number): Promise<void> => {
    const r = await repo.sync({ message: a.message });
    report(r);
    if (r.sealed) console.log(`sealed ${r.sealed.slice(0, 7)}${Number.isFinite(age) ? ` (last change ${Math.round(age)} s ago)` : ""}`);
    await commitOuter();
  };
  const hasUpstream = () => run(outer, ["rev-parse", "-q", "--verify", "@{u}"]).ok; // not in a new, empty repo
  const unsent = () => (hasUpstream() ? count(outer, "@{u}..HEAD") : 1);

  let p = await pending();
  if (a.leave) {
    const settled = Math.min(Date.now() + 10_000, until);
    while (p.changed.length && p.age < a.settle && Date.now() < settled) { await new Promise((r) => setTimeout(r, 200)); p = await pending(); }
    if (p.changed.length || !p.head) await engine(p.age); else await commitOuter(); // what a killed run left
    if (!unsent()) return;
  } else if (p.changed.length && p.age < a.quiet && p.head) { console.log(`changed ${Math.round(p.age)} s ago; waiting`); return; }
  else if ((p.changed.length && p.age >= a.commitAfter) || !p.head) await engine(p.age);
  else await commitOuter();

  for (let attempt = 0; ; attempt++) {
    must(outer, ["fetch", "-q"], until);
    if (hasUpstream()) {
      const behind = count(outer, "HEAD..@{u}");
      if (behind) fs.rmSync(ranFile, { force: true }); // before the rebase, so that a killed run can't leave it
      if (behind && !run(outer, ["rebase", "-q", "--no-autostash", "@{u}"]).ok) {
        run(outer, ["rebase", "--abort"]);
        throw new Exit(2, "conflict in the encrypted repo; local commits kept, not pushed");
      }
      if (behind) console.log(`pulled ${behind} commit(s)`);
    }
    p = await pending();
    if (p.unread.length) await engine(p.age); // also after a run cut off between the pull and the import
    if (!unsent()) return;
    const r = run(outer, ["push", "-q", "-u", "origin", "HEAD"], until);
    if (r.ok) {
      console.log(`pushed ${must(outer, ["rev-parse", "--short=7", "HEAD"])}`);
      if (a.skipCiUnlessDue && !must(outer, ["log", "-1", "--format=%s"]).includes(SKIP_CI)) fs.writeFileSync(ranFile, await due());
      return;
    }
    if (attempt === 1) throw new Exit(3, `git push failed${r.err ? `: ${r.err}` : ""}`);
  }
}

/** The last synced state, readable, as one commit on `branch` of the clone at `dir`. */
async function mirror(vault: string, dir: string, branch: string, message: string, until: number): Promise<void> {
  if (!branch) throw new Error("--mirror needs --mirror-branch");
  const real = (d: string) => fs.realpathSync(d);
  if (real(must(dir, ["rev-parse", "--show-toplevel"])) !== real(dir) || real(dir) === real(vault)) throw new Error(`${dir} is not a clone of its own`);
  const on = must(dir, ["symbolic-ref", "--short", "HEAD"]);
  if (on !== branch) throw new Error(`${dir} is on ${on}, not ${branch}`); // never write over another branch's files
  const repo = await openVault(vault), { head } = await repo.status();
  const mark = path.join(must(dir, ["rev-parse", "--absolute-git-dir"]), "sealed-head"); // the synced state last copied here
  if (!head) return;
  if (!fs.existsSync(mark) || fs.readFileSync(mark, "utf8") !== head) {
    const files = await repo.files(), keep = new Set(files.map((f) => f.path));
    for (const p of must(dir, ["ls-files", "-z"]).split("\0").filter(Boolean)) if (!keep.has(p)) fs.rmSync(path.join(dir, p), { force: true });
    for (const f of files) {
      const to = path.join(dir, f.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.data);
      fs.chmodSync(to, f.exec ? 0o755 : 0o644);
    }
    must(dir, ["add", "-A"]);
    if (!run(dir, ["diff", "--cached", "--quiet"]).ok) must(dir, ["commit", "-q", "-m", message]);
    fs.writeFileSync(mark, head);
  }
  const upstream = `refs/remotes/origin/${branch}`;
  if (run(dir, ["rev-parse", "-q", "--verify", upstream]).ok && !count(dir, `${upstream}..HEAD`)) return;
  must(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], until);
  console.log(`mirrored to ${branch}`);
}

async function openRepo(url: string, dir: string): Promise<void> {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Exit(1, `${dir} is not empty`);
  password(); // before the clone: without one there is nothing to open
  fs.mkdirSync(dir, { recursive: true });
  must(dir, ["clone", "-q", url, "sealed"]);
  const r = await (await openVault(dir)).sync();
  report(r);
  if (!r.head) throw new Exit(1, "nothing to open: the encrypted repo holds no readable file");
  console.log(`opened ${dir}; after editing: node sealed/cli.mts sync --vault ${dir} --leave`);
}

/** Takes `--name value` pairs out of argv; what is left goes to `parseArgs`. */
function take(argv: string[], names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const i = argv.indexOf(n);
    if (i < 0) continue;
    if (argv[i + 1] === undefined) throw new Error(`${n} needs a value`);
    out[n.slice(2)] = argv.splice(i, 2)[1];
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv.shift();
  try {
    if (cmd === "sync") {
      const o = take(argv, ["--message", "--mirror", "--mirror-branch"]);
      const a: SyncArgs = { ...parseArgs(argv), message: o.message ?? "edit", mirror: o.mirror ?? "", mirrorBranch: o["mirror-branch"] ?? "" };
      a.vault = path.resolve(a.vault);
      const until = Date.now() + a.timeout * 1000;
      let code = 0;
      try { await sync(a, until); } catch (e) { console.error(`sync: ${(e as Error).message}`); code = e instanceof Exit ? e.code : 1; }
      if (a.mirror) try { await mirror(a.vault, path.resolve(a.mirror), a.mirrorBranch, a.message, until); } catch (e) { console.error(`mirror: ${(e as Error).message}`); }
      return code;
    }
    const need = cmd === "init" ? ["--vault"] : cmd === "open" ? ["--repo", "--dir"] : null;
    if (!need) throw new Error("usage: cli.mts init|sync|open (see the top of the file)");
    const o = take(argv, need);
    if (argv.length) throw new Error(`unknown argument ${argv[0]}`);
    for (const n of need) if (!o[n.slice(2)]) throw new Error(`${n} is required`);
    if (cmd === "init") await init(path.resolve(o.vault)); else await openRepo(o.repo, path.resolve(o.dir));
    return 0;
  } catch (e) { console.error(`${cmd ?? "sealed"}: ${(e as Error).message}`); return e instanceof Exit ? e.code : 1; }
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
