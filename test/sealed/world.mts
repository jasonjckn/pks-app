// The engine under test, carried by plain git. A client is a folder of readable notes plus whatever private state its engine keeps.
import { step } from "./kill.mts"; // first: it wraps node:fs/promises before the engines load
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { createKey, openKey, POLICY, SealedRepo, type Fs, type Report } from "../../sealed/engine.mts";

export const PASSWORD = "made-up test password";
export interface Client { name: string; vault: string; priv: string; posix: boolean }
export type Tamper = "corrupt" | "swap" | "rollback";
export interface Engine {
  clients: Client[];
  add(name: string): Promise<Client>;
  sync(c: Client, password?: string): Promise<unknown>;
  /** What iOS leaves after a reinstall: the notes, without the engine's own state. */
  loseState(c: Client): Promise<void>;
  /** Everything the service holds, names and commit messages included. */
  remoteBytes(): Promise<Buffer>;
  remoteId(): Promise<string>;
  /** Someone with write access changes the service's copy. Returns the undo. */
  tamper(kind: Tamper): Promise<() => Promise<void>>;
  /** Is this text in an older version that can still be read back? Slow: only for explaining a failure. */
  inHistory(text: string): Promise<boolean>;
}
export const mkClient = (root: string, name: string, posix = true): Client => {
  const c = { name, posix, vault: path.join(root, name, "vault"), priv: path.join(root, name, "private") };
  fs.mkdirSync(c.vault, { recursive: true }); fs.mkdirSync(c.priv, { recursive: true });
  return c;
};

/** The phone's file system as Obsidian offers it: a rename onto an existing file fails, and there are no file modes. */
export const phoneFs = { promises: { ...fs.promises,
  async rename(a: string, b: string) { if (fs.existsSync(b)) throw Object.assign(new Error("Destination file already exists!"), { code: "EEXIST" }); await fs.promises.rename(a, b); },
  async chmod() { throw new Error("no file modes here"); },
  async stat(p: string) { const s = await fs.promises.stat(p); s.mode &= ~0o111; return s; },
} } as unknown as Fs;

const exec = promisify(execFile);
// The runner starts every job with an empty HOME, so no personal git config or hooks apply here.
const git = async (cwd: string, ...a: string[]): Promise<string> =>
  (await exec("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@invalid", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...a], { cwd, maxBuffer: 1 << 30 })).stdout;

/** Plain git stands for Working Copy, a bare repo for GitHub. `posix` says which clients have a computer's file system. */
export async function bundlesEngine(root: string, now: () => number, posix: (name: string) => boolean, compactAfter = 200): Promise<Engine> {
  const bare = path.join(root, "remote.git");
  fs.mkdirSync(bare, { recursive: true });
  await git(bare, "init", "-q", "--bare", "-b", "main");
  const outer = (c: Client) => path.join(c.priv, "outer"), sealed = (c: Client) => path.join(outer(c), "sealed");
  const clone = (c: Client) => git(c.priv, "clone", "-q", bare, "outer");
  const commit = async (c: Client) => { await git(outer(c), "add", "-A"); if (await git(outer(c), "status", "--porcelain")) await git(outer(c), "commit", "-q", "-m", "sync"); };
  const pull = (c: Client) => git(outer(c), "pull", "-q", "--no-rebase", "--no-edit"); // a conflict here fails the test: the design says there are none
  // Starting git takes most of a run's time, so clients skip calls that would find nothing to do. Refs are read from
  // their files; sealed files are never rewritten, so their names show whether there is anything to commit.
  const tip = (gitdir: string) => fs.readFileSync(path.join(gitdir, "refs/heads/main"), "utf8");
  const listing = (c: Client) => fs.readdirSync(sealed(c)).sort().join();
  const committed = new Map<Client, string>();
  const commitNew = async (c: Client) => { if (committed.get(c) !== listing(c)) { await commit(c); committed.set(c, listing(c)); } };
  const pullNew = async (c: Client) => { if (tip(path.join(outer(c), ".git")) !== tip(bare)) { await pull(c); committed.set(c, listing(c)); } }; // always after commitNew
  const first = mkClient(root, "setup");
  await git(first.priv, "init", "-q", "-b", "main", "outer");
  await createKey(fs, sealed(first), PASSWORD, 100_000);
  await commit(first);
  await git(outer(first), "push", "-q", bare, "main");
  const attacker = mkClient(root, "attacker");
  await clone(attacker);
  const e: Engine = {
    clients: [],
    async add(name) { const c = mkClient(root, name, posix(name)); await clone(c); e.clients.push(c); return c; },
    async sync(c, password = PASSWORD) {
      const key = await openKey(fs, sealed(c), password);
      await commitNew(c); step(); // what a killed run left
      await pullNew(c); step();
      const r: Report = await new SealedRepo({ fs: c.posix ? fs : phoneFs, posix: c.posix, dir: c.vault, gitdir: path.join(c.priv, "git"), sealed: sealed(c), key, now, ...POLICY, compactAfter }).sync();
      step();
      await commitNew(c); step();
      for (let i = 0; tip(path.join(outer(c), ".git")) !== tip(bare); i++) {
        try { await git(outer(c), "push", "-q"); break; } catch (err) { // someone else pushed first
          if (i === 9) throw err;
          await pullNew(c);
        }
      }
      step();
      return r;
    },
    async loseState(c) { fs.rmSync(c.priv, { recursive: true }); fs.mkdirSync(c.priv); await clone(c); committed.delete(c); },
    async remoteBytes() {
      return (await exec("/bin/sh", ["-c", "git cat-file --batch-all-objects --batch; git rev-list --objects --all; git log --all --format=fuller"], { cwd: bare, maxBuffer: 1 << 30, encoding: "buffer" })).stdout;
    },
    remoteId: () => git(bare, "rev-parse", "main"),
    async tamper(kind) {
      await pull(attacker);
      const dir = sealed(attacker), at = (await git(outer(attacker), "rev-parse", "HEAD")).trim();
      const here = new Set(fs.readdirSync(dir).filter((n) => n.endsWith(".sgb")));
      const added = (await git(outer(attacker), "log", "--format=", "--name-only", "--diff-filter=A", "--", "sealed")).split("\n").map((p) => path.basename(p));
      const newest = [...new Set(added)].filter((n) => here.has(n)), file = (i: number) => path.join(dir, newest[i]);
      if (newest.length < 2) throw new Error("tamper: needs two sealed files");
      if (kind === "corrupt") { const b = fs.readFileSync(file(0)); b[b.length >> 1] ^= 1; fs.writeFileSync(file(0), b); }
      if (kind === "swap") { const [a, b] = [0, 1].map((i) => fs.readFileSync(file(i))); fs.writeFileSync(file(0), b); fs.writeFileSync(file(1), a); }
      if (kind === "rollback") fs.rmSync(file(0)); // the folder as it was one sync ago
      await commit(attacker); await git(outer(attacker), "push", "-q");
      return async () => {
        await pull(attacker);
        await git(outer(attacker), "checkout", at, "--", ...newest.slice(0, kind === "swap" ? 2 : 1).map((n) => `sealed/${n}`));
        await commit(attacker); await git(outer(attacker), "push", "-q");
      };
    },
    async inHistory(text) {
      for (const c of e.clients) {
        const { stdout } = await exec("/usr/bin/git", ["--git-dir", path.join(c.priv, "git"), "cat-file", "--batch-all-objects", "--batch"], { maxBuffer: 1 << 30, encoding: "buffer" });
        if (stdout.includes(text)) return true;
      }
      return false;
    },
  };
  return e;
}

/** path -> content (latin1, so bytes compare exactly) of a client's notes. */
export function snapshot(c: Client): Map<string, string> {
  const out = new Map<string, string>();
  const go = (dir: string) => {
    for (const e of fs.readdirSync(path.join(c.vault, dir), { withFileTypes: true })) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (p === ".trash" || p === ".git") continue;
      if (e.isDirectory()) go(p); else out.set(p.normalize("NFC"), fs.readFileSync(path.join(c.vault, p), "latin1"));
    }
  };
  go("");
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}
