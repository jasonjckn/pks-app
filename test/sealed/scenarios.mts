/* The sealed-sync scenarios S1-S15: three clients with made-up notes over real folders, a bare git repo for GitHub.
 *   node test/sealed/scenarios.mts [--fs posix|phone] [--test S6] [--seed 3] [--seeds 60] [--control]
 * One process per job. --fs phone: every client's rename fails when the target exists, and has no file modes.
 * --seeds: random runs of S10 (default 4; 60 before a release). --control makes one client lose a synced note
 * behind the bookkeeping's back: every selected job must then fail, or the scenarios prove nothing. */
import { type Life, Killed, living, newLife } from "./kill.mts"; // first, see world.mts
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKey, POLICY, SealedRepo } from "../../sealed/engine.mts";
import { bundlesEngine, type Client, type Engine, mkClient, phoneFs, snapshot } from "./world.mts";

const SYSTEMS = ["posix", "phone"] as const, STEPS = 200, POINTS = 20, S6_JOBS = 8;
type System = (typeof SYSTEMS)[number];
const DAY = 86_400_000;

function random(seed: number) { // mulberry32
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T,>(xs: T[]): T => xs[int(xs.length)] };
}

/** Three clients, the notes in them, and a record of every marker anyone wrote. */
class World {
  clock = Date.UTC(2026, 2, 1, 9); n = 0; trace: string[] = []; notes: string[] = [];
  written = new Set<string>(); gone = new Set<string>(); private removedOnce = new Set<string>();
  e!: Engine; A!: Client; B!: Client; C!: Client; root: string; control = false;
  constructor(root: string) { this.root = root; }
  static async make(system: System, control = false, compactAfter?: number, posix = (_: string) => system === "posix"): Promise<World> {
    const w = new World(fs.mkdtempSync(path.join(os.tmpdir(), "pks-sync-")));
    w.e = await bundlesEngine(w.root, () => w.clock, posix, compactAfter);
    w.A = await w.e.add("phone"); w.B = await w.e.add("mac"); w.C = await w.e.add("cloud");
    w.control = control;
    return w;
  }
  log(s: string) { this.trace.push(s); }
  /** A new unique text, which must survive unless someone who had it removes it. */
  mark(): string { const t = `mk${String(++this.n).padStart(4, "0")}x`; this.written.add(t); return t; }
  has(c: Client, p: string) { return fs.existsSync(path.join(c.vault, p)); }
  read(c: Client, p: string) { return fs.readFileSync(path.join(c.vault, p), "utf8"); }
  write(c: Client, p: string, text: string | Buffer) { const f = path.join(c.vault, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); this.log(`${c.name} writes ${p}: ${JSON.stringify(text.toString("latin1" as never)).slice(0, 200)}`); }
  rm(c: Client, p: string) { fs.rmSync(path.join(c.vault, p)); this.log(`${c.name} removes ${p}`); }
  mv(c: Client, p: string, q: string) { const f = path.join(c.vault, q); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.renameSync(path.join(c.vault, p), f); this.log(`${c.name} renames ${p} -> ${q}`); }
  /** The user takes these markers out of p. One that another note on that disk still holds is gone only once that goes too. */
  drop(c: Client, p: string, marks: string[]) {
    const elsewhere = [...snapshot(c)].filter(([q]) => q !== p).map(([, v]) => v).join("\n");
    for (const m of marks) if (!elsewhere.includes(m) || this.removedOnce.has(m)) this.gone.add(m); else this.removedOnce.add(m);
  }
  async sync(c: Client): Promise<unknown> {
    this.clock += 60_000;
    const r = await this.e.sync(c);
    this.log(`${c.name} syncs: ${JSON.stringify(r)}`);
    return r;
  }
  async all() { for (const c of [this.A, this.B, this.C]) await this.sync(c); }
  /** Syncs that die at their at-th change. False: the sync finished first. */
  async syncKilled(c: Client, life: Life): Promise<boolean> {
    this.clock += 60_000;
    try { await living(life, () => this.e.sync(c)); } catch (e) { if (!life.dead) throw e; }
    this.log(`${c.name} syncs, ${life.dead ? `killed at change ${life.at}` : `${life.n} changes`}`);
    return life.dead;
  }
  /** Syncs until a whole round changes nothing, then checks: clients equal, a new client gets the same, no marker lost. */
  async settle(): Promise<Map<string, string>> {
    if (this.control) {
      for (let i = 0; i < 3; i++) await this.all(); // an edit still unsent elsewhere would rightly bring the note back
      const notes = [...snapshot(this.A)], only = (p: string, v: string) => (v.match(/mk\d+x/g) ?? []).some((m) => !this.gone.has(m) && !notes.some(([q, o]) => q !== p && o.includes(m)));
      fs.rmSync(path.join(this.A.vault, notes.find(([p, v]) => only(p, v))![0])); // not through rm(): nobody is told
    }
    const look = async () => JSON.stringify([await this.e.remoteId(), ...this.e.clients.map((c) => [...snapshot(c)])]);
    for (let i = 0, was = ""; ; i++) {
      const is = await look();
      if (is === was) break;
      if (i === 8) throw new Error("still changing after 8 rounds");
      was = is; this.clock += 3_600_000;
      await this.all();
    }
    const [a, b, c] = [this.A, this.B, this.C].map(snapshot);
    const fresh = await this.e.add(`fresh${this.e.clients.length}`); // settle() may run twice
    await this.sync(fresh);
    for (const [name, s] of [["mac", b], ["cloud", c], ["a new client", snapshot(fresh)]] as const) {
      const diff = [...new Set([...a.keys(), ...s.keys()])].filter((p) => a.get(p) !== s.get(p));
      if (diff.length) throw new Error(`phone and ${name} differ in ${diff.map((p) => `${p}: ${JSON.stringify([a.get(p), s.get(p)])}`).join("; ")}`);
    }
    const text = [...a.values()].join("\n");
    const lost = [...this.written].filter((m) => !this.gone.has(m) && !text.includes(m));
    if (lost.length) {
      const old = await Promise.all(lost.map((m) => this.e.inHistory(m)));
      throw new Error(`lost ${lost.map((m, i) => `${m} (${old[i] ? "still in history" : "nowhere"})`).join(", ")}`);
    }
    if (text.includes("<<<<<<<")) throw new Error("conflict markers in a note");
    return a;
  }
  copies(s: Map<string, string>) { return [...s.keys()].filter((p) => p.includes("(conflict")); }
}
function expect(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); }
const lines = (...xs: string[]) => xs.join("\n") + "\n";
const TODAY = "Daily/2026-03-02.md", TEMPLATE = lines("# 2026-03-02", "", "## Journal", "- ", "", "## Tasks");

/** Notes everyone has. n1 has room for edits on separate lines. */
async function base(w: World): Promise<void> {
  w.write(w.A, "Pages/n1.md", lines("# n1", w.mark(), "", "middle", "", w.mark()));
  for (const p of ["Pages/n2.md", "Pages/n3.md", "Pages/n4.md", "Daily/2026-03-01.md", ".claude/skills/a/SKILL.md"]) w.write(w.A, p, lines(`# ${p}`, w.mark()));
  await w.all(); await w.all();
}
const append = (w: World, c: Client, p: string) => { const m = w.mark(); w.write(c, p, `${w.read(c, p)}${m}\n`); return m; };
const swapLine = (w: World, c: Client, p: string, i: number) => {
  const ls = w.read(c, p).split("\n"), old = ls[i].match(/mk\d+x/g) ?? [], m = w.mark();
  ls[i] = m; w.drop(c, p, old); w.write(c, p, ls.join("\n")); return m;
};
const remove = (w: World, c: Client, p: string) => { w.drop(c, p, w.read(c, p).match(/mk\d+x/g) ?? []); w.rm(c, p); };

type Make = (compactAfter?: number, posix?: (name: string) => boolean) => Promise<World>;
interface Test { what: string; noControl?: boolean; seeds?: number; run(make: Make, seed: number, system: System): Promise<string[]> }
/** Each returns its remarks; it fails by throwing. */
const TESTS: Record<string, Test> = {
  S1: { what: "Create, edit, rename and delete reach everyone", async run(make) {
    const w = await make(), { A, B, C } = w;
    await base(w);
    const m = append(w, B, "Pages/n1.md"); await w.sync(B); await w.sync(A); await w.sync(C);
    expect([A, C].every((c) => w.read(c, "Pages/n1.md").includes(m)), "edit did not arrive");
    w.mv(C, "Pages/n2.md", "Pages/n2 renamed é.md"); await w.sync(C); await w.sync(A); await w.sync(B);
    expect([A, B].every((c) => !w.has(c, "Pages/n2.md") && w.has(c, "Pages/n2 renamed é.md")), "rename did not arrive");
    remove(w, A, "Pages/n3.md"); await w.sync(A); await w.sync(B); await w.sync(C);
    expect([B, C].every((c) => !w.has(c, "Pages/n3.md")), "deletion did not arrive");
    expect(!w.copies(await w.settle()).length, "needless conflict copy");
    return [];
  } },
  S2: { what: "Same daily note created on two devices", async run(make) {
    const notes: string[] = [];
    for (const both of [false, true]) for (const textFirst of [false, true]) {
      const w = await make(), { A, B } = w;
      await base(w);
      w.write(A, TODAY, both ? TEMPLATE.replace("- ", `- ${w.mark()}`) : TEMPLATE);
      w.write(B, TODAY, TEMPLATE.replace("- ", `- ${w.mark()}`));
      for (const c of textFirst ? [B, A, B] : [A, B, A]) await w.sync(c);
      const s = await w.settle();
      expect(!w.copies(s).length, "conflict copy of a daily note");
      expect(s.get(TODAY)!.split("## Journal").length === 2, `doubled headings: ${JSON.stringify(s.get(TODAY))}`);
      if (!both && /^- $/m.test(s.get(TODAY)!)) notes.push("the template's empty bullet stays beside the text");
    }
    return notes;
  } },
  S3: { what: "Different lines of one note, offline", async run(make) {
    const w = await make(), { A, B } = w;
    await base(w);
    swapLine(w, A, "Pages/n1.md", 1); swapLine(w, B, "Pages/n1.md", 5);
    for (const c of [A, B, A]) await w.sync(c);
    expect(!w.copies(await w.settle()).length, "conflict copy where a merge was possible");
    return [];
  } },
  S4: { what: "The same line, offline", async run(make) {
    const w = await make(), { A, B } = w;
    await base(w);
    for (const c of [A, B]) { swapLine(w, c, "Pages/n1.md", 1); swapLine(w, c, "Daily/2026-03-01.md", 1); }
    for (const c of [A, B, A]) await w.sync(c);
    const copies = w.copies(await w.settle());
    expect(!copies.some((p) => p.startsWith("Daily/")), "conflict copy of a daily note");
    return [`${copies.length} conflict copy for the page, none for the daily note`];
  } },
  S5: { what: "Deleted here, edited there", async run(make) {
    for (const editFirst of [false, true]) {
      const w = await make(), { A, B } = w;
      await base(w);
      append(w, A, "Pages/n2.md"); w.rm(B, "Pages/n2.md");
      // the deleter had only the old text, so that alone may go
      w.gone.add("mk0003x");
      for (const c of editFirst ? [A, B, A] : [B, A, B]) await w.sync(c);
      expect((await w.settle()).has("Pages/n2.md"), "the edited note is gone");
    }
    return [];
  } },
  S6: { what: "Killed mid-upload and mid-download", seeds: S6_JOBS, async run(make, seed) {
    // each job takes a share of the points of one direction, so that they run side by side
    const r = random(seed + 1), up = seed % 2 === 0, share = (POINTS * 2) / S6_JOBS;
    {
      const setup = async () => {
        const w = await make(3), { A, B } = w; // low, so that compaction is hit too
        await base(w);
        for (const p of ["Pages/n1.md", "Pages/n2.md"]) append(w, A, p);
        w.write(A, TODAY, lines("# day", w.mark())); w.mv(A, "Pages/n4.md", "Pages/n4 moved.md"); remove(w, A, "Pages/n3.md");
        if (!up) { await w.sync(A); swapLine(w, B, "Pages/n1.md", 1); } // B downloads, with an edit of its own
        return w;
      };
      const probe = await setup(), all = newLife();
      await probe.syncKilled(up ? probe.A : probe.B, all);
      for (let k = 0; k < share; k++) {
        const w = await setup(), c = up ? w.A : w.B, other = up ? w.B : w.A, at = 1 + r.int(all.n);
        try {
          expect(await w.syncKilled(c, newLife(at)), "was not killed");
          if (k % 2) { append(w, other, "Pages/n1.md"); await w.sync(other); } // someone else syncs before it is back
          if (k % 4 === 3) await w.syncKilled(c, newLife(1 + r.int(all.n))); // and it dies again
          await w.settle();
        } catch (e) { throw new Error(`${up ? "upload" : "download"} killed at ${at} of ${all.n}: ${(e as Error).message}\n${w.trace.join("\n")}`); }
        fs.rmSync(w.root, { recursive: true });
      }
      return [`${POINTS} points among ${all.n} ${up ? "uploading" : "downloading"}`];
    }
  } },
  S7: { what: "Local sync state lost", async run(make) {
    const w = await make(), { A, B } = w;
    await base(w);
    const mine = swapLine(w, A, "Pages/n1.md", 1); // never synced
    swapLine(w, B, "Pages/n1.md", 5); append(w, B, "Pages/n2.md"); remove(w, B, "Pages/n3.md");
    w.clock += DAY; await w.sync(B);
    await w.e.loseState(A);
    await w.sync(A);
    expect([...snapshot(A).values()].some((v) => v.includes(mine)), "the edit that never synced is gone");
    const s = await w.settle(), notes: string[] = [];
    if (s.has("Pages/n3.md")) notes.push("a note deleted elsewhere comes back");
    if (w.copies(s).length) notes.push(`${w.copies(s).length} conflict copy`);
    return notes;
  } },
  S8: { what: "Back after 30 days", async run(make) {
    const notes: string[] = [];
    for (const lose of [false, true]) {
      const w = await make(8), { A, B, C } = w;
      await base(w);
      for (let d = 0; d < 30; d++) {
        w.clock += DAY;
        const c = d % 2 ? A : B;
        append(w, c, d % 3 ? "Pages/n1.md" : "Pages/n2.md");
        w.write(c, `Daily/2026-04-${String(d + 1).padStart(2, "0")}.md`, lines("# day", w.mark()));
        if (d === 10) remove(w, c, "Pages/n3.md");
        if (d === 11) w.mv(c, "Pages/n4.md", "Pages/n4 moved.md");
        await w.sync(c); await w.sync(c === A ? B : A);
      }
      swapLine(w, C, "Pages/n1.md", 1); append(w, C, "Pages/n3.md");
      if (lose) await w.e.loseState(C);
      await w.sync(C);
      const s = await w.settle();
      if (s.has("Pages/n4.md")) notes.push(`${lose ? "with its state lost too, " : ""}a note renamed elsewhere comes back under its old name`);
    }
    return notes;
  } },
  S9: { what: "Remote file corrupted, swapped, rolled back", async run(make) {
    const notes: string[] = [];
    for (const kind of ["corrupt", "swap", "rollback"] as const) {
      const w = await make(), { A, B } = w;
      await base(w);
      append(w, A, "Pages/n1.md"); await w.sync(A); await w.sync(B);
      const newest = [append(w, A, "Pages/n1.md"), append(w, A, "Pages/n2.md")]; await w.sync(A);
      const undo = await w.e.tamper(kind), before = JSON.stringify([...snapshot(B)]);
      let error = "";
      const r = await w.sync(B).catch((e: Error) => { error = e.message; }) as { unreadable?: string[]; waiting?: string[] } | undefined;
      const seen = !!error || !!r?.unreadable?.length || !!r?.waiting?.length;
      append(w, B, "Pages/n4.md"); append(w, A, "Pages/n2.md"); // both keep writing
      for (const c of [B, A, B]) await w.sync(c).catch((e: Error) => w.log(`${c.name} stops: ${e.message}`));
      if (kind === "rollback") {
        // allowed by the plan: an old version put back can pass for an edit
        const s = snapshot(A), kept = newest.every((m) => [...s.values()].some((v) => v.includes(m)));
        if (!kept) { for (const m of newest) if (![...s.values()].some((v) => v.includes(m))) { expect(await w.e.inHistory(m), "rolled-back text is nowhere"); w.gone.add(m); } }
        notes.push(kept ? "rollback undone by the device that has the text" : "rollback accepted as an edit; the text is only in history");
        if (kept) await undo().catch(() => {}); // nothing left to put back
      } else {
        expect(seen, `${kind} went unnoticed`);
        expect(JSON.stringify([...snapshot(B)].filter(([p]) => p !== "Pages/n4.md")) === JSON.stringify((JSON.parse(before) as [string, string][]).filter(([p]) => p !== "Pages/n4.md")), `${kind} changed notes`);
        notes.push(`${kind}: ${error ? "sync stops with an error" : "file left aside and reported"}`);
        await undo();
      }
      await w.settle();
    }
    return notes;
  } },
  S10: { what: "200 random steps", async run(make, seed) {
    const w = await make(8), r = random(seed), cs = [w.A, w.B, w.C];
    const names = ["Pages/a.md", "Pages/b.md", "Pages/dir/x.md", "Pages/Résumé.md", "Daily/2026-03-01.md", "Daily/2026-03-02.md", ".claude/skills/s/SKILL.md", ".synthesis/a.md", "_attachments/p.png"];
    const bin = (p: string) => p.endsWith(".png"), blob = (m: string) => Buffer.concat([Buffer.from([0xff, 0xfe, 0]), Buffer.from(m)]);
    let kills = 0;
    try {
      for (let i = 0; i < STEPS; i++) {
        w.clock += 60_000;
        const c = r.pick(cs), have = [...snapshot(c).keys()], x = r.next(), p = have.length ? r.pick(have) : "", q = r.pick(names);
        if (x < 0.14) { if (!w.has(c, q)) { const m = w.mark(); w.write(c, q, bin(q) ? blob(m) : `${m}\n`); } }
        else if (x < 0.52 && p) {
          if (bin(p)) { w.drop(c, p, fs.readFileSync(path.join(c.vault, p), "latin1").match(/mk\d+x/g) ?? []); w.write(c, p, blob(w.mark())); }
          else if (x < 0.34) append(w, c, p);
          else {
            const ls = w.read(c, p).split("\n"), k = r.int(ls.length), old = (ls[k].match(/mk\d+x/g) ?? []).filter((m) => !ls.some((l, j) => j !== k && l.includes(m)));
            ls[k] = w.mark(); w.drop(c, p, old); w.write(c, p, ls.join("\n"));
          }
        }
        else if (x < 0.58 && p) { w.drop(c, p, fs.readFileSync(path.join(c.vault, p), "latin1").match(/mk\d+x/g) ?? []); w.rm(c, p); }
        else if (x < 0.64 && p) { if (!w.has(c, q)) w.mv(c, p, q); }
        else if (x < 0.86) await w.sync(c);
        else if (x < 0.92) { if (await w.syncKilled(c, newLife(1 + r.int(40)))) kills++; }
        else if (x < 0.93) { await w.e.loseState(c); w.log(`${c.name} loses its state`); }
        else { const d = r.pick(cs.filter((o) => o !== c)); await Promise.all([w.sync(c), w.sync(d)]); } // both at once
      }
      await w.settle();
    } catch (e) { throw new Error(`${(e as Error).message}\n${w.trace.join("\n")}`); }
    return [`${kills} kills`];
  } },
  S11: { what: "Marker word absent from everything stored", async run(make) {
    const w = await make(), { A, B } = w, secret = "zanzibarquokka";
    await base(w);
    w.write(A, `Pages/${secret}.md`, lines("---", `aliases: [${secret}]`, "---", `${secret} ${w.mark()}`));
    w.write(A, `${secret}/deep/n.md`, lines(secret)); await w.sync(A); await w.sync(B);
    swapLine(w, A, `Pages/${secret}.md`, 3); swapLine(w, B, `Pages/${secret}.md`, 3); // a conflict copy carries the name too
    await w.settle(); w.rm(A, `Pages/${secret}.md`); await w.sync(A);
    const all = await w.e.remoteBytes(), low = all.toString("latin1").toLowerCase();
    const forms = [secret, Buffer.from(secret).toString("hex"), ...[0, 1, 2].map((k) => Buffer.from("x".repeat(k) + secret).toString("base64").slice(k ? 4 : 0, k ? -4 : 18).toLowerCase())];
    for (const f of [...forms, "skill.md", "daily/", "phone", "cloud"]) expect(!low.includes(f), `the service holds "${f}"`);
    expect(all.length > 1000, "looked at nothing");
    return [`${all.length} bytes searched`];
  } },
  S12: { what: ".claude, .synthesis and .dev, both ways", async run(make) {
    const w = await make(undefined, (n) => n !== "phone"), { A, B, C } = w, dots = [".claude/skills/pks-a/SKILL.md", ".synthesis/_index.md", ".dev/DESIGN.md", ".github/workflows/r.yml", ".gitattributes"];
    await base(w);
    for (const p of dots) w.write(A, p, lines(w.mark()));
    const isExec = (c: Client) => !!(fs.statSync(path.join(c.vault, ".dev/run.sh")).mode & 0o100);
    w.write(B, ".dev/run.sh", "#!/bin/sh\n"); fs.chmodSync(path.join(B.vault, ".dev/run.sh"), 0o755);
    await w.sync(B); await w.sync(A); await w.sync(C);
    expect(isExec(C), "the executable bit did not arrive");
    append(w, A, ".dev/run.sh"); // the phone has no file modes, and must not take the bit away
    await w.sync(A);
    expect(dots.every((p) => w.has(C, p)), "a dot file did not reach the cloud client");
    const back = dots.map((p) => append(w, C, p)); await w.sync(C); await w.sync(B); await w.sync(A);
    expect([A, B].every((c) => dots.every((p, i) => w.read(c, p).includes(back[i]))), "the cloud client's change did not come back");
    await w.settle();
    expect(isExec(B) && isExec(C), "the executable bit was lost");
    fs.chmodSync(path.join(B.vault, ".dev/run.sh"), 0o644);
    await w.sync(B); await w.settle();
    expect(!isExec(C), "taking the executable bit away did not arrive");
    return [];
  } },
  S13: { what: "Password missing or wrong", async run(make) {
    for (const password of ["", "wrong"]) {
      const w = await make(), { A, B } = w;
      await base(w);
      append(w, B, "Pages/n2.md"); await w.sync(B);
      append(w, A, "Pages/n1.md");
      const see = async () => JSON.stringify([await w.e.remoteId(), [...snapshot(A)], fs.readdirSync(A.priv, { recursive: true }).length]);
      const was = await see();
      let error: Error | undefined;
      await w.e.sync(A, password).catch((e: Error) => { error = e; });
      expect(error, "a wrong password was accepted");
      expect(await see() === was, "something was written, deleted or sent");
      await w.sync(A); await w.settle();
    }
    return [];
  } },
  S14: { what: "Sealed files late or half-written", noControl: true, async run(_, seed, system) {
    const w = new World(fs.mkdtempSync(path.join(os.tmpdir(), "pks-sync-"))), r = random(seed + 7);
    const box = (n: string) => { const c = mkClient(w.root, n); fs.mkdirSync(path.join(c.priv, "sealed")); return c; };
    const [A, B] = [box("phone"), box("mac")], sealed = (c: Client) => path.join(c.priv, "sealed");
    const key = await createKey(fs, sealed(A), "pw", 100_000);
    fs.copyFileSync(path.join(sealed(A), "key.json"), path.join(sealed(B), "key.json"));
    const sync = (c: Client) => new SealedRepo({ fs: system === "posix" ? fs : phoneFs, posix: system === "posix", dir: c.vault, gitdir: path.join(c.priv, "git"), sealed: sealed(c), key, now: () => (w.clock += 60_000), ...POLICY }).sync();
    const made = (c: Client) => fs.readdirSync(sealed(c)).filter((n) => n.endsWith(".sgb"));
    const carry = (a: Client, b: Client, n: string, cut = 1) => { const d = fs.readFileSync(path.join(sealed(a), n)); fs.writeFileSync(path.join(sealed(b), n), d.subarray(0, Math.floor(d.length * cut))); };
    let late = 0, half = 0;
    for (let round = 0; round < 12; round++) {
      const news: string[] = [];
      for (let k = 0; k < 3; k++) { const had = made(A), p = r.pick(["Pages/a.md", "Pages/b.md"]); w.has(A, p) ? append(w, A, p) : w.write(A, p, lines(w.mark())); await sync(A); news.push(...made(A).filter((n) => !had.includes(n))); }
      carry(A, B, news[2]); const r1 = await sync(B); late += r1.waiting.length; // the last file first
      expect(r1.waiting.includes(news[2]), "used a file whose history had not arrived");
      carry(A, B, news[0], r.next()); w.has(B, "Pages/a.md") ? append(w, B, "Pages/a.md") : w.write(B, "Pages/c.md", lines(w.mark()));
      const r2 = await sync(B); half += r2.unreadable.length;
      expect(r2.unreadable.includes(news[0]), "used a half-written file");
      for (const n of news) carry(A, B, n);
      await sync(B); for (const n of made(B)) carry(B, A, n);
      await sync(A); for (const n of made(A)) carry(A, B, n);
      await sync(B); for (const n of made(B)) carry(B, A, n);
      await sync(A);
      const [a, b] = [snapshot(A), snapshot(B)], text = [...a.values()].join("\n");
      expect(JSON.stringify([...a]) === JSON.stringify([...b]), `folders differ: ${JSON.stringify([[...a], [...b]])}`);
      expect([...w.written].every((m) => text.includes(m)), "text lost");
    }
    return [`${late} late, ${half} half-written`];
  } },
  S15: { what: "Ignored files stay put, by rules that travel", async run(make) {
    const w = await make(), { A, B } = w, put = (c: Client, p: string) => { const f = path.join(c.vault, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${c.name}\n`); };
    const own = (c: Client, p: string) => w.has(c, p) && w.read(c, p) === `${c.name}\n`;
    w.write(A, ".gitignore", "ui.json\nplug/*/data.json\n!plug/keep/data.json\n"); await base(w);
    for (const c of [A, B]) { put(c, "ui.json"); put(c, "plug/x/data.json"); }
    w.write(A, "plug/keep/data.json", lines(w.mark())); w.write(A, "later.json", lines("shared"));
    await w.all(); await w.all();
    expect([A, B].every((c) => own(c, "ui.json") && own(c, "plug/x/data.json")), "an ignored file was touched");
    expect(w.has(B, "plug/keep/data.json"), "the exception did not sync");
    // a file starts being ignored: it leaves the history but no folder
    w.write(A, ".gitignore", `${w.read(A, ".gitignore")}later.json\n`); await w.all(); await w.all();
    expect([A, B].every((c) => w.has(c, "later.json")), "a newly ignored file was deleted");
    fs.rmSync(path.join(A.vault, "later.json")); fs.rmSync(path.join(B.vault, "later.json"));
    for (const c of [A, B]) for (const p of ["ui.json", "plug/x/data.json"]) fs.rmSync(path.join(c.vault, p)); // settle() compares whole folders
    // and one stops being ignored in the same sync that brings it
    w.write(A, ".gitignore", "ui.json\n"); w.write(A, "plug/y/data.json", lines(w.mark()));
    for (const p of ["later.json"]) if (w.has(w.C, p)) fs.rmSync(path.join(w.C.vault, p));
    await w.settle();
    expect(w.has(B, "plug/y/data.json"), "a file that is no longer ignored did not arrive");
    return [];
  } },
};

// ---- running jobs

interface Job { system: System; test: string; seed: number }
interface Result { ok: boolean; notes: string[]; error?: string; ms: number }

async function job(j: Job, control: boolean): Promise<Result> {
  const start = Date.now(), roots: string[] = [];
  const make: Make = async (compactAfter, posix) => { const w = await World.make(j.system, control, compactAfter, posix); roots.push(w.root); w.notes = []; last = w; return w; };
  let last: World | undefined;
  try {
    const notes = await TESTS[j.test].run(make, j.seed, j.system);
    return { ok: true, notes, ms: Date.now() - start };
  } catch (e) {
    const err = e as Error;
    return { ok: false, notes: [], error: `${err instanceof Killed ? "killed outside a kill test " : ""}${err.stack}\n--- steps\n${last?.trace.join("\n")}`, ms: Date.now() - start };
  } finally { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); }
}
const inChild = (j: Job, control: boolean) => new Promise<Result>((resolve) => {
  // no inherited variables: no personal git config, hooks or credentials
  const p = spawn(process.execPath, [import.meta.filename, "--job", JSON.stringify(j), ...(control ? ["--control"] : [])], { stdio: ["ignore", "pipe", "inherit"], env: { HOME: os.tmpdir(), PATH: "/usr/bin:/bin", TMPDIR: os.tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.on("close", (code) => {
    const line = out.trimEnd().split("\n").at(-1) ?? "";
    try { resolve(JSON.parse(line) as Result); } catch { resolve({ ok: false, notes: [], error: `the job ended with ${code}: ${out.slice(-2000)}`, ms: 0 }); }
  });
});

const arg = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
const control = process.argv.includes("--control"), one = arg("--job");
if (one) console.log(JSON.stringify(await job(JSON.parse(one) as Job, control)));
else {
  const jobs: Job[] = [], seeds = Number(arg("--seeds") ?? 4);
  for (const system of SYSTEMS) for (const [test, t] of Object.entries(TESTS)) {
    if ((arg("--fs") ?? system) !== system || (arg("--test") ?? test) !== test || (control && t.noControl)) continue; // S14 has no World to break
    for (let seed = 0; seed < (test === "S10" ? seeds : t.seeds ?? 1); seed++) if ((arg("--seed") ?? `${seed}`) === `${seed}`) jobs.push({ system, test, seed });
  }
  const start = Date.now(), results = new Map<Job, Result>(), todo = [...jobs].sort((a, b) => Number(b.test === "S10") - Number(a.test === "S10")); // slowest first
  await Promise.all(Array.from({ length: Math.max(2, os.availableParallelism() - 2) }, async () => {
    for (let j; (j = todo.shift());) results.set(j, await inChild(j, control));
  }));
  for (const system of SYSTEMS) for (const [test, t] of Object.entries(TESTS)) {
    const rs = jobs.filter((j) => j.system === system && j.test === test).map((j) => results.get(j)!), ok = rs.filter((r) => r.ok);
    if (rs.length) console.log(`${ok.length === rs.length ? "pass" : "FAIL"} ${ok.length}/${rs.length} ${system} ${test} ${t.what}${test === "S10" ? "" : ` ${[...new Set(ok.flatMap((r) => r.notes))].map((n) => `(${n})`).join(" ")}`}`);
  }
  const bad = jobs.filter((j) => !results.get(j)!.ok);
  if (!control) for (const j of bad.slice(0, 5)) console.log(`\n${j.system} ${j.test} seed ${j.seed}: ${results.get(j)!.error}`);
  console.log(`\n${jobs.length - bad.length}/${jobs.length} jobs passed in ${Math.round((Date.now() - start) / 1000)} s; slowest: ${[...results].sort((a, b) => b[1].ms - a[1].ms).slice(0, 6).map(([j, r]) => `${j.system} ${j.test}/${j.seed} ${Math.round(r.ms / 1000)} s`).join(", ")}`);
  process.exitCode = control ? (jobs.length && bad.length === jobs.length ? 0 : 1) : bad.length ? 1 : 0;
}
