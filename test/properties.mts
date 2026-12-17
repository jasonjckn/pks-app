/* Property-based tests (fast-check): each states a rule that must hold for every input, and
 * fast-check tries hundreds of generated ones, shrinking any failure to the smallest input that
 * still breaks it. test/unit.mts loads this after building dist/main.js, so `_core` is what the
 * phone runs. A failure prints its seed; rerun with FC_SEED=<seed> to replay it.
 * New properties: add a named `test(...)` with `prop(...)`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as fc from "fast-check";
import { loadCore } from "../scripts/plugin-core.mts";
import * as rem from "../reminders/reminders.mts";

const root = path.resolve(import.meta.dirname, "..");
const core = loadCore(root, path.join(root, "dist/main.js"));
const seed = process.env.FC_SEED ? Number(process.env.FC_SEED) : undefined;
/** fc.assert with this file's settings (replayable seed) */
async function prop<A extends fc.Arbitrary<any>[]>(arbs: [...A], check: (...args: { [K in keyof A]: A[K] extends fc.Arbitrary<infer U> ? U : never }) => void, numRuns = 200) {
  await fc.assert((fc.property as (...a: unknown[]) => fc.Property<unknown>)(...arbs, check), { numRuns, seed });
}

/* ---- generators ---- */
/** a page-name-like string: printable, no [ ] | # or newline, not blank */
const name = fc.string({ minLength: 1, maxLength: 20 }).map((s) => s.replace(/[\[\]|#\n\r]/g, "")).filter((s) => s.trim() !== "");
/** one line of note text without newlines */
const line = fc.string({ maxLength: 30 }).map((s) => s.replace(/[\r\n]/g, " "));
/** a real calendar date, 1971–2099 */
const isoDate = fc.date({ min: new Date("1971-01-01T00:00:00Z"), max: new Date("2099-12-31T00:00:00Z"), noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10));
const hhmm = fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 })).map(([h, m]) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
const zones = fc.constantFrom("America/Los_Angeles", "Europe/Paris", "Australia/Lord_Howe", "Asia/Kolkata", "America/Sao_Paulo", "UTC");
/** whole minutes, 1971–2099 */
const instant = fc.integer({ min: 31536000, max: 4102444800 }).map((s) => Math.floor(s / 60) * 60000);

function inZone<R>(tz: string, f: () => R): R {
  const was = rem.config.timeZone;
  rem.config.timeZone = tz;
  try { return f(); } finally { rem.config.timeZone = was; }
}

/* ---- frontmatter and links ---- */
test("prop: splitFrontmatter splits exactly at the closing ---", async () => {
  const fmLine = line.filter((l) => !/^---/.test(l));
  await prop([fc.array(fmLine, { maxLength: 5 }), line, fc.array(line, { maxLength: 5 })], (fm, first, rest) => {
    const body = [first.replace(/^---/, "x"), ...rest].join("\n");
    const head = `---\n${fm.join("\n")}${fm.length ? "\n" : ""}---\n`;
    const r = core.splitFrontmatter(head + body);
    assert.equal(r.fm + r.body, head + body);
    assert.equal(r.body, body);
    assert.equal(r.offset, fm.length + 2);
  });
  await prop([line.filter((l) => !l.startsWith("---"))], (text) => assert.deepStrictEqual(core.splitFrontmatter(text), { fm: "", body: text, offset: 0 }));
});
test("prop: parseLinkValues keeps the page name of any link form, in order", async () => {
  const form = fc.tuple(name, fc.constantFrom("plain", "link", "alias", "heading")).map(([n, f]) => ({ n: n.trim(), v: f === "plain" ? n : f === "link" ? `[[${n}]]` : f === "alias" ? `[[${n}|shown]]` : `[[${n}#Part]]` }));
  await prop([fc.array(form, { maxLength: 5 })], (forms) => {
    assert.deepStrictEqual(core.parseLinkValues(forms.map((f) => f.v)), forms.map((f) => f.n));
  });
});

/* ---- tasks and due dates ---- */
test("prop: the plugin's taskDue and the reminders' parseDue agree on every text", async () => {
  const word = fc.oneof(line, isoDate.map((d) => `due: ${d}`), fc.tuple(isoDate, hhmm).map(([d, t]) => `due: ${d} ${t}`), fc.constantFrom("due:", "due: 2026-02-31", "due: 2026-01-05 24:00", "DUE: 2026-01-05"));
  await prop([fc.array(word, { maxLength: 4 })], (words) => {
    const text = words.join(" ");
    assert.deepStrictEqual(core.taskDue(text), rem.parseDue(text));
  }, 500);
});
test("prop: a due date and time written on a task reads back the same", async () => {
  await prop([line, isoDate, fc.option(hhmm)], (text, date, time) => {
    const d = core.taskDue(`${text} due: ${date}${time ? " " + time : ""}`);
    assert.ok(d);
    assert.equal(d.date, date);
    assert.equal(d.time, time ?? "09:00");
  });
});
test("prop: setTaskText then taskText gives the new text back, one line, trimmed", async () => {
  const task = fc.tuple(fc.constantFrom("", "  ", "\t"), fc.constantFrom("-", "*", "+"), fc.constantFrom(" ", "x", "/"), line).map(([i, b, c, t]) => `${i}${b} [${c}] ${t}`);
  await prop([task, fc.string({ maxLength: 30 })], (l, text) => {
    const next = core.setTaskText(l, text)!;
    assert.ok(!next.includes("\n"));
    assert.equal(core.taskText(next), text.replace(/\s*\n\s*/g, " ").trim());
    assert.equal(next.slice(0, l.indexOf("]") + 1), l.slice(0, l.indexOf("]") + 1), "indent, bullet and checkbox kept");
  });
});

/* ---- dates and time zones ---- */
test("prop: addDays and dayDiff are inverses", async () => {
  await prop([isoDate, fc.integer({ min: -3000, max: 3000 })], (d, n) => {
    assert.equal(rem.addDays(rem.addDays(d, n), -n), d);
    assert.equal(core.dayDiff(d, rem.addDays(d, n)), n);
  });
});
test("prop: zoned and zonedToUtc round-trip in any zone (a repeated hour reads back as its first)", async () => {
  await prop([zones, instant], (tz, t) => inZone(tz, () => {
    const w = rem.zoned(t);
    const back = rem.zonedToUtc(w.date, w.time);
    assert.deepStrictEqual(rem.zoned(back), w);
    assert.ok(back <= t, "the first of two instants with that wall time");
  }), 500);
});
test("prop: every wall time maps to that wall time, or past a DST gap to the same time after the jump", async () => {
  await prop([zones, isoDate, hhmm], (tz, d, hm) => inZone(tz, () => {
    const t = rem.zonedToUtc(d, hm);
    const w = rem.zoned(t);
    if (w.date === d && w.time === hm) return;
    // skipped by a jump forward: the next minute that exists, shifted by the size of the jump
    const before = rem.zoned(t - 3 * 3600e3), offset = (x: number) => Date.parse(`${rem.zoned(x).date}T${rem.zoned(x).time}:00Z`) - x;
    const jump = offset(t) - offset(t - 3 * 3600e3);
    assert.ok(jump > 0, `${d} ${hm} in ${tz} read back as ${w.date} ${w.time} with no gap (from ${before.time})`);
    assert.equal(Date.parse(`${w.date}T${w.time}:00Z`) - Date.parse(`${d}T${hm}:00Z`), jump);
  }), 500);
});

/* ---- names ---- */
test("prop: findCollisions doesn't depend on page order, and two pages with the same name (any case) always collide", async () => {
  const page = fc.record({ name, aliases: fc.array(name, { maxLength: 2 }) });
  const keyset = (ps: { name: string, aliases: string[] }[]) => core.findCollisions(ps).map((c) => c.key).sort();
  await prop([fc.array(page, { maxLength: 6 }), fc.integer({ min: 0, max: 1000 })], (ps, k) => {
    const shuffled = ps.map((_, i) => ps[(i + k) % ps.length]); // rotated
    assert.deepStrictEqual(keyset(shuffled), keyset(ps));
    const key = ps[0]?.name.trim().toLowerCase(), dup = { name: ps[0]?.name.toUpperCase(), aliases: [] };
    if (ps.length && dup.name.trim().toLowerCase() === key) assert.ok(keyset([...ps, dup]).includes(key), "a case-variant duplicate collides");
  });
});
test("prop: filterPages (outside Obsidian: every word) keeps only matching pages, best first, and no query keeps all", async () => {
  const page = fc.record({ name, aliases: fc.array(name, { maxLength: 2 }), mtime: fc.nat(1000), unfiled: fc.boolean() });
  await prop([fc.array(page, { maxLength: 8 }), fc.array(fc.stringMatching(/^[a-z]{1,3}$/), { maxLength: 2 })], (ps, words) => {
    const q = words.join(" ");
    const out = core.filterPages(ps, q);
    if (!q.trim()) { assert.equal(out.length, ps.length); return; }
    for (const p of out) {
      assert.ok(p.hit && (p.hit.text === p.name || p.aliases.includes(p.hit.text)));
      for (const w of words) assert.ok(p.hit.text.toLowerCase().includes(w));
      for (const [s, e] of p.hit.matches) assert.ok(0 <= s && s < e && e <= p.hit.text.length);
    }
    const expected = ps.filter((p) => [p.name, ...p.aliases].some((t) => words.every((w) => t.toLowerCase().includes(w))));
    assert.equal(out.length, expected.length);
    for (let i = 1; i < out.length; i++) assert.ok((out[i - 1].mtime || 0) >= (out[i].mtime || 0), "same score: newest first");
  });
});

/* ---- synthesis ---- */
test("prop: parseSynthesis reads back what a synthesis file says", async () => {
  const hex = fc.stringMatching(/^[0-9a-f]{8}$/);
  const input = fc.tuple(name.map((n) => `Pages/${n.trim().replace(/["'\\]/g, "")}.md`), fc.option(hex));
  await prop([isoDate, fc.uniqueArray(input, { maxLength: 4, selector: (x) => x[0] }), fc.array(line, { maxLength: 3 })], (updated, inputs, body) => {
    const text = `---\nupdated: ${updated}\ninputs:\n${inputs.map(([p, h]) => `  - "${p}${h ? "#" + h : ""}"`).join("\n")}\n---\n${body.join("\n")}\n`;
    const s = core.parseSynthesis(text);
    assert.equal(s.updated, updated);
    assert.deepStrictEqual(s.inputs, inputs.map(([p]) => p));
    assert.deepStrictEqual(s.hashes, Object.fromEntries(inputs.filter(([, h]) => h).map(([p, h]) => [p, h])));
    assert.equal(s.body, body.join("\n").trim());
  });
});
test("prop: a note's fingerprint for a page changes with its linking bullets and nothing else", async () => {
  const plain = line.map((l) => l.replace(/\[\[|\]\]/g, "")).filter((l) => l.trim() !== "");
  await prop([plain, plain, plain, plain], (bullet, child, other, extra) => {
    const note = `---\ntype: note\n---\n- [[Globex]] ${bullet}\n\t- ${child}\n- ${other}\n`;
    const fp = core.synthesisFingerprint(note, "Globex");
    assert.equal(core.synthesisFingerprint(note + `\n${extra}\n`, "Globex"), fp, "a paragraph elsewhere doesn't count");
    assert.equal(core.synthesisFingerprint(note.replace("type: note", "type: hub"), "Globex"), fp, "frontmatter doesn't count");
    if (child.trim() + "!" !== child.trim()) assert.notEqual(core.synthesisFingerprint(note.replace(`\t- ${child}\n`, `\t- ${child}!\n`), "Globex"), fp, "a child edit counts");
  });
});
