/* PKS sync: keep a git-backed vault clone in step with its upstream, so one sitting at the
 * computer becomes one commit, pushed when the caller says the user has left, with pulls in
 * between. TypeScript that Node (26+) runs directly; needs git on PATH.
 *
 *   node sync/sync.mts --vault DIR [--prefix TEXT] [--leave] [--settle S] [--quiet S]
 *                      [--commit-after S] [--timeout S] [--now ISO]
 *
 * Modes:
 * - Timer (no --leave), for a run every minute or so: skips the run when an uncommitted path
 *   changed less than --quiet s ago (default 60); commits only when a pull needs it (local commits
 *   exist, or an incoming commit touches an uncommitted path) or when the newest uncommitted change
 *   is --commit-after s old (default 600, a net for a dead "left" signal); pulls; pushes.
 * - Leave (--leave), when the user has left: waits until no uncommitted path changed in the last
 *   --settle s (default 3; autosave), at most 10 s, then commits everything, pulls and pushes. With
 *   nothing to send it exits 0 without touching the network.
 *
 * Rules:
 * - A path's change time is its ctime (lstat), or for a path that is gone, the ctime of its nearest
 *   existing directory; not mtime, which a rename or copied-in file keeps from before and a
 *   deletion doesn't have. Only uncommitted paths (what `git status` lists) count, so ignored
 *   files rewritten by the editor don't read as editing. --now (for tests) sets what the clock reads
 *   when the run starts; it still advances.
 * - Commit message: `<prefix>: <names>`, names being the changed files' basenames without `.md`,
 *   the first three and then ` +N` (`edits: Globex, 2026-01-01 +2`). Default prefix `edits`.
 * - Rebase, never merge: local commits are replayed on top of the upstream, only on a clean tree,
 *   so no merge commit appears. A conflict aborts the rebase and keeps the local commits unpushed.
 *   It never runs `git stash`, never leaves a conflict in the tree or anything staged.
 * - --timeout (default 20 s) is the budget for the whole run: each network git call gets what is
 *   left of it, and a run out of budget exits 1, keeping any commit it made for the next run.
 * - No lock: it assumes it is the only run on this clone. A caller with more than one trigger
 *   wraps it in one (`lockf`, `flock`).
 * - Self-contained: one file, Node built-ins only, because a caller may download just this file at
 *   a pinned commit and run it. Keep it so (test/sync.mts runs a lone copy).
 *
 * Exit status: 0 done, nothing to do, or waiting on a recent edit; 1 other failure (offline, merge
 * or rebase in progress, out of budget); 2 conflict, local commits kept unpushed; 3 push failed.
 * Log lines (stdout): `committed <sha7> "<message>" (last change <N> s ago)`, `pulled <n> commit(s)`,
 * `pushed <sha7>`, `changed <N> s ago; waiting`. Errors go to stderr. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type Args = {
  vault: string, prefix: string, leave: boolean, settle: number, quiet: number,
  commitAfter: number, timeout: number, now: number | null,
};

/** A run that ends early with an exit status. */
class Exit extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { vault: "", prefix: "edits", leave: false, settle: 3, quiet: 60, commitAfter: 600, timeout: 20, now: null };
  const secs = (k: string, v: string | undefined): number => {
    const n = Number(v);
    if (v === undefined || v === "" || !Number.isFinite(n) || n < 0) throw new Error(`${k} needs a number of seconds, got ${v}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--vault") a.vault = argv[++i] ?? "";
    else if (k === "--prefix") a.prefix = argv[++i] ?? "";
    else if (k === "--leave") a.leave = true;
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

/** Paths in `git status --porcelain -z` output; a rename or copy gives both its paths. */
export function statusPaths(z: string): string[] {
  const parts = z.split("\0"), out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    out.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") out.push(parts[++i]); // the source path follows as its own entry
  }
  return out;
}

/** `<prefix>: <names>` for the staged paths: basenames without `.md`, three, then ` +N`. */
export function commitMessage(prefix: string, paths: string[]): string {
  const names = [...new Set(paths.map((p) => { const b = path.posix.basename(p); return b.endsWith(".md") ? b.slice(0, -3) : b; }))];
  return `${prefix}: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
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

/** Wait without an event loop (the run is synchronous throughout). */
function pause(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

type Git = { ok: boolean, out: string, err: string };

/** One sync run; returns the exit status. */
export function sync(a: Args): number {
  const started = Date.now(), deadline = started + a.timeout * 1000;
  const offset = a.now === null ? 0 : a.now - started;
  const clock = (): number => Date.now() + offset;
  // No prompts and no editor: nothing here may wait on a person.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };

  const run = (args: string[], network = false): Git => {
    let timeout: number | undefined;
    if (network) {
      timeout = deadline - Date.now();
      if (timeout <= 0) throw new Exit(1, `out of time (--timeout ${a.timeout}) before git ${args[0]}`);
    }
    const r = spawnSync("git", args, { cwd: a.vault, env, encoding: "utf8", timeout, maxBuffer: 64 << 20 });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Exit(1, `git ${args[0]} ran out of time (--timeout ${a.timeout})`);
    if (r.error) throw new Exit(1, `git ${args[0]}: ${r.error.message}`);
    return { ok: r.status === 0, out: r.stdout, err: r.stderr.trim() };
  };
  const must = (args: string[], network = false): string => {
    const r = run(args, network);
    if (!r.ok) throw new Exit(1, `git ${args.join(" ")} failed${r.err ? `: ${r.err}` : ""}`);
    return r.out;
  };
  const count = (range: string): number => Number(must(["rev-list", "--count", range]).trim());

  // 2. Never act on a half-done merge or rebase: it is the user's to finish.
  const gitDir = must(["rev-parse", "--absolute-git-dir"]).trim();
  const root = must(["rev-parse", "--show-toplevel"]).trim();
  for (const f of ["MERGE_HEAD", "rebase-merge", "rebase-apply"])
    if (fs.existsSync(path.join(gitDir, f))) throw new Exit(1, `${f} present: finish or abort it first`);

  // 3. Uncommitted paths and how long ago the newest of them changed.
  const pending = (): { paths: string[], age: number } => {
    const paths = statusPaths(must(["status", "--porcelain", "-z", "--untracked-files=all"]));
    return { paths, age: paths.length ? (clock() - newestChange(root, paths)) / 1000 : Infinity };
  };
  const commit = (age: number): void => {
    must(["add", "-A"]);
    const staged = must(["diff", "--cached", "--name-only", "-z", "-M"]).split("\0").filter(Boolean);
    if (!staged.length) return;
    const msg = commitMessage(a.prefix, staged);
    const r = run(["commit", "-q", "-m", msg]);
    if (!r.ok) {
      run(["reset", "-q"]); // never leave the index staged
      throw new Exit(1, `git commit failed${r.err ? `: ${r.err}` : ""}`);
    }
    const sha = must(["rev-parse", "--short=7", "HEAD"]).trim();
    console.log(`committed ${sha} "${msg}" (last change ${Math.round(age)} s ago)`);
  };

  // 4. Decide whether to commit now.
  let p = pending();
  if (a.leave) {
    const until = Math.min(Date.now() + 10_000, deadline);
    while (p.paths.length && p.age < a.settle && Date.now() < until) { pause(200); p = pending(); }
    if (p.paths.length) commit(p.age);
    if (count("@{u}..HEAD") === 0) return 0;
  } else if (p.paths.length) {
    if (p.age < a.quiet) { console.log(`changed ${Math.round(p.age)} s ago; waiting`); return 0; }
    if (p.age >= a.commitAfter) commit(p.age);
  }

  for (let attempt = 0; ; attempt++) {
    // 5. Fetch.
    must(["fetch", "-q"], true);

    // 6. Pull. A rebase only ever runs on a clean tree: the dirty tree is committed first when a
    // fast-forward can't carry it.
    const behind = count("HEAD..@{u}");
    if (behind) {
      p = pending();
      if (p.paths.length) {
        const incoming = new Set(must(["diff", "--name-only", "--no-renames", "-z", "HEAD...@{u}"]).split("\0").filter(Boolean));
        if (count("@{u}..HEAD") > 0 || p.paths.some((f) => incoming.has(f))) commit(p.age);
      }
      if (count("@{u}..HEAD") === 0) must(["merge", "-q", "--ff-only", "--no-autostash", "@{u}"]);
      else if (!run(["rebase", "-q", "--no-autostash", "@{u}"]).ok) {
        run(["rebase", "--abort"]);
        throw new Exit(2, "conflict rebasing on the upstream; local commits kept, not pushed");
      }
      console.log(`pulled ${behind} commit(s)`);
    }

    // 7. Push; once more after a refetch if someone pushed in between.
    if (count("@{u}..HEAD") === 0) return 0;
    const r = run(["push", "-q"], true);
    if (r.ok) { console.log(`pushed ${must(["rev-parse", "--short=7", "HEAD"]).trim()}`); return 0; }
    if (attempt === 1) throw new Exit(3, `git push failed${r.err ? `: ${r.err}` : ""}`);
  }
}

if (import.meta.main) {
  let code: number;
  try { code = sync(parseArgs(process.argv.slice(2))); }
  catch (e) {
    console.error(`sync: ${(e as Error)?.message ?? e}`);
    code = e instanceof Exit ? e.code : 1;
  }
  process.exit(code);
}
