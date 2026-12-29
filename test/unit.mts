/* Unit tests for the plugin's pure helpers (plugin/src/core.ts) and the scripts. Runs the type
 * check first, then builds:
 *   node test/unit.mts
 * TypeScript that Node runs directly (it strips the types; no build step for the tests themselves).
 * New tests: add a named `test(...)` using node:assert. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import * as core from "../plugin/src/core.ts";
import { scanText, pathFindings, scan, mask } from "../scripts/privacy-scan.mts";
import { denylist } from "../scripts/check-public.mts";
import { newVault } from "../scripts/new-vault.mts";
import { sha256, pinProblems, readPins, type Pin } from "../scripts/plugin-pins.mts";
import { choose, installPlugin } from "../scripts/install-plugin.mts";
import { hardToSee, installReviewed, resolveTarget } from "../scripts/upgrade-plugin.mts";
import { pluginFiles, pluginRow } from "../scripts/build.mts";
import { needsE2e } from "../scripts/e2e-needed.mts";
import { indexText } from "../scripts/build-index.mts";
import * as rem from "../reminders/reminders.mts";
import * as media from "../media/media.mts";


const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
// Node 26+ (Temporal, for reminders). On an older Node (a cloud session before setup re-ran), fetch
// the pinned one (scripts/tools.mts) and rerun these tests with it.
if (!("Temporal" in globalThis)) {
  const pinned = path.join(root, ".tools/node/bin/node");
  if (!fs.existsSync(pinned)) spawnSync(process.execPath, [path.join(root, "scripts/tools.mts")], { stdio: "inherit" });
  if (!fs.existsSync(pinned)) { console.error(`unit tests need Node 26+ (this is ${process.version})`); process.exit(1); }
  process.exit(spawnSync(pinned, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit" }).status ?? 1);
}
for (const step of ["scripts/typecheck.mts", "scripts/build.mts"]) { // a type error or a failed build stops here, before any test runs
  const r = spawnSync(process.execPath, [path.join(root, step)], { stdio: "inherit" });
  if (r.status !== 0) process.exit(1);
}

test("parseLinkValues", () => {
  assert.deepStrictEqual(core.parseLinkValues('[[Finance]]'), ["Finance"]);
  assert.deepStrictEqual(core.parseLinkValues(['[[A|alias]]', 'B', '[[C#h]]', '', null]), ["A", "B", "C"]);
  assert.deepStrictEqual(core.parseLinkValues(undefined), []);
});
test("cycle-safe graph + chain", () => {
  const pages = [
    { path: "A", name: "A", type: "", parents: ["B"] },
    { path: "B", name: "B", type: "", parents: ["A"] },
    { path: "C", name: "C", type: "", parents: ["C"] },
  ];
  const g = core.buildGraph(pages);
  assert.deepStrictEqual(g.roots, ["C"]);
  assert.deepStrictEqual(core.ancestorChain("A", g.byPath), ["B"]);
  assert.deepStrictEqual([...core.descendants("A", g.children)].sort(), ["A", "B"]);
});
test("graph sig: same input in any order is equal; parents/stars/new pages change it", () => {
  const sig = (ps: any[]) => core.buildGraph(ps).sig;
  const a = { path: "A", name: "A", type: "hub", parents: [] }, b = { path: "B", name: "B", type: "", parents: ["A"] };
  assert.equal(sig([a, b]), sig([b, a]));
  assert.notEqual(sig([a, b]), sig([a, { ...b, parents: [] }]));
  assert.notEqual(sig([a, b]), sig([a, { ...b, starred: true }]));
  assert.notEqual(sig([a, b]), sig([a, b, { path: "C", name: "C", type: "", parents: ["A"] }]));
});
test("collectDue", () => {
  const e = [{ path: "x", name: "X", frontmatter: { claim_deadline: "2027-01-12", final_hearing: "2027-02-19", filed: "2026-12-11" } },
             { path: "y", name: "Y", frontmatter: { due: "2026-12-05", status: "done" } },
             { path: "z", name: "Z", frontmatter: { due: "2026-12-08" } }];
  const r = core.collectDue(e, "2026-12-11", 60);
  assert.deepStrictEqual(r.map((x: any) => x.key), ["due", "claim_deadline"]);
  assert.strictEqual(r[0].inDays, -3);
  assert.strictEqual(core.collectDue(e, "2026-12-11", 70).length, 3);
});
test("options + sanitize", () => {
  assert.deepStrictEqual(core.parseOptions("days: 14\nfields: a, b"), { days: "14", fields: "a, b" });
  assert.strictEqual(core.sanitizeName(' Tax/Return: "2022" '), "Tax Return 2022");
});
test("splitFrontmatter", () => {
  const txt = "---\ntype: daily\ncreated: 2026-12-12\n---\n\n## Journal\n- a\n";
  const r = core.splitFrontmatter(txt);
  assert.strictEqual(r.fm + r.body, txt);
  assert.strictEqual(r.body, "\n## Journal\n- a\n");
  assert.strictEqual(r.offset, 4);
  assert.deepStrictEqual(core.splitFrontmatter("no fm\n"), { fm: "", body: "no fm\n", offset: 0 });
  assert.strictEqual(core.splitFrontmatter("---\na: 1\n---").body, "");
});
test("fillTemplate", () => {
  const fmt = (f: string) => `<${f}>`;
  assert.strictEqual(core.fillTemplate("c: {{date:YYYY-MM-DD}} {{date}} {{ time }} {{title}}", "T", fmt), "c: <YYYY-MM-DD> <YYYY-MM-DD> <HH:mm> T");
});
test("streamDays: today first, newest first, no future, no dupes", () => {
  assert.deepStrictEqual(core.streamDays(["2026-12-01", "2026-12-12", "2026-12-20", "2026-12-11", "2026-12-01"], "2026-12-12"),
    ["2026-12-12", "2026-12-11", "2026-12-01"]);
  assert.deepStrictEqual(core.streamDays([], "2026-12-12"), ["2026-12-12"]);
});
test("isUntouchedDay: only the bare template counts as empty", () => {
  const filled = "---\ntype: daily\ncreated: 2026-12-14\n---\n\n## Journal\n- \n\n## Filed by Claude\n";
  assert.ok(core.isUntouchedDay(filled, filled));
  assert.ok(core.isUntouchedDay(filled.replace("- \n", "-\n") + "\n\n", filled), "trailing whitespace ignored");
  assert.ok(!core.isUntouchedDay(filled.replace("- \n", "- x\n"), filled), "a typed character keeps it");
  assert.ok(!core.isUntouchedDay(filled + "- Filed: note\n", filled), "Claude's filing keeps it");
  assert.ok(!core.isUntouchedDay(filled.replace("2026-12-14", "2026-12-13"), filled), "frontmatter edits keep it");
  assert.ok(core.isUntouchedDay("", ""), "no template: an empty file is empty");
});
test("caretOffset lands at the end of the Journal section", () => {
  const body = "\n## Journal\n- \n\n## Filed by Claude\n- x\n";
  assert.strictEqual(body.slice(0, core.caretOffset(body)), "\n## Journal\n- ");
  assert.strictEqual(core.caretOffset("plain text\n\n"), 10);
});

test("inline task edits keep indent, bullet and checkbox", () => {
  assert.strictEqual(core.taskText("\t- [ ] garden plan / seeds"), "garden plan / seeds");
  assert.strictEqual(core.taskText("- plain bullet"), null);
  assert.strictEqual(core.setTaskText("\t- [ ] garden plan / seeds", " garden plan:\nsee [[Sam Rivera]] "), "\t- [ ] garden plan: see [[Sam Rivera]]");
  assert.strictEqual(core.setTaskText("  * [x] done", "still done"), "  * [x] still done");
  assert.strictEqual(core.setTaskText("- [ ]", "new"), "- [ ] new");
  assert.strictEqual(core.setTaskText("text", "x"), null);
  const ls = ["- [ ] a", "- [ ] b", "x", "- [ ] b"];
  assert.strictEqual(core.findTaskLine(ls, 1, "- [ ] b"), 1);
  assert.strictEqual(core.findTaskLine(ls, 2, "- [ ] b"), 1);
  assert.strictEqual(core.findTaskLine(["new line", ...ls], 3, "- [ ] b"), 2);
  assert.strictEqual(core.findTaskLine(ls, 0, "- [ ] gone"), -1);
});

test("name collisions: matches, qualifiers, sibling aliases", () => {
  assert.deepStrictEqual(core.splitQualified("Mercury (bank)"), { base: "Mercury", qualifier: "bank" });
  assert.deepStrictEqual(core.splitQualified("2022 Tax Return"), { base: "2022 Tax Return", qualifier: null });
  assert.strictEqual(core.qualifiedName("Alex", "climbing"), "Alex (climbing)");
  const pages = [{ path: "a", name: "Mercury", aliases: [] }, { path: "b", name: "Mercury Bank Inc", aliases: ["MERC"] }];
  assert.deepStrictEqual(core.findNameMatches("mercury", pages).map((m: any) => [m.path, m.via]), [["a", "name"]]);
  assert.deepStrictEqual(core.findNameMatches("merc", pages).map((m: any) => [m.path, m.via]), [["b", "alias"]]);
  assert.deepStrictEqual(core.findNameMatches("Mercury", pages, "a"), []);
  // a page aliased with its own name is fine; a plain duplicate (any case) is not
  assert.deepStrictEqual(core.findCollisions([{ name: "Robin", aliases: ["robin", "R"] }]), []);
  assert.strictEqual(core.findCollisions([{ name: "Mercury", aliases: [] }, { name: "mercury", aliases: [] }]).length, 1);
  assert.strictEqual(core.findCollisions([{ name: "Mercury", aliases: [] }, { name: "Mercury (planet)", aliases: ["Mercury"] }]).length, 1);
  assert.strictEqual(core.findCollisions([{ name: "Venus", aliases: ["Star"] }, { name: "Sirius", aliases: ["star"] }]).length, 1);
  // Wikipedia-style siblings may share the plain name as an alias
  assert.deepStrictEqual(core.findCollisions([{ name: "Mercury (bank)", aliases: ["Mercury"] }, { name: "Mercury (planet)", aliases: ["Mercury"] }]), []);
  assert.deepStrictEqual(core.aliasList(["A", "", null, " B "]), ["A", "B"]);
});

test("isParentMatch: hide parent: property lines in backlinks", () => {
  assert.ok(core.isParentMatch("parent: [[People]]"));
  assert.ok(core.isParentMatch("parent.1: [[Finance]]"));
  assert.ok(!core.isParentMatch("parent meeting with [[People]]"));
  assert.ok(!core.isParentMatch("company: [[Globex]]"));
});

test("shortcuts + all pages: starred, filter, newest first, relTime", () => {
  assert.strictEqual(core.isStarred({ starred: true }), true);
  assert.strictEqual(core.isStarred({ starred: "yes" }), true);
  assert.strictEqual(core.isStarred({ starred: false }), false);
  assert.strictEqual(core.isStarred(undefined), false);
  const P = [
    { name: "zeta", aliases: [], starred: true, mtime: 1, unfiled: false },
    { name: "Alpha", aliases: ["AL"], starred: true, mtime: 3, unfiled: true },
    { name: "Mercury (bank)", aliases: ["Mercury"], starred: false, mtime: 2, unfiled: false },
  ];
  assert.deepStrictEqual(core.shortcutList(P).map((p: any) => p.name), ["Alpha", "zeta"]);
  assert.deepStrictEqual(core.filterPages(P, "").map((p: any) => p.name), ["Alpha", "Mercury (bank)", "zeta"]);
  assert.deepStrictEqual(core.filterPages(P, "merc bank").map((p: any) => p.name), ["Mercury (bank)"]);
  assert.deepStrictEqual(core.filterPages(P, "al").map((p: any) => p.name), ["Alpha"]);
  assert.deepStrictEqual(core.filterPages(P, "", true).map((p: any) => p.name), ["Alpha"]);
  const now = Date.UTC(2026, 11, 13, 12);
  assert.strictEqual(core.relTime(now - 30e3, now), "just now");
  assert.strictEqual(core.relTime(now - 5 * 60e3, now), "5m ago");
  assert.strictEqual(core.relTime(now - 3 * 3600e3, now), "3h ago");
  assert.strictEqual(core.relTime(now - 30 * 3600e3, now), "yesterday");
  assert.strictEqual(core.relTime(now - 4 * 86400e3, now), "4d ago");
  assert.strictEqual(core.relTime(Date.UTC(2026, 10, 1), now), "2026-11-01");
});


/* Privacy scan. Personal-looking values are assembled at run time, so this file scans clean itself. */
const at = "@", dash = "-";
test("privacy scan: catches personal data and secrets, passes placeholders", () => {
  const rules = (t: string, deny?: string[]) => scanText("f.md", t, deny).map(f => f.rule);
  assert.deepStrictEqual(rules(`mail jane.doe${at}gmail.com`), ["email"]);
  assert.deepStrictEqual(rules(`mail x${at}example.com or 1234+bot${at}users.noreply.github.com`), []);
  assert.deepStrictEqual(rules(`call (415) 867${dash}5309`), ["phone"]);
  assert.deepStrictEqual(rules(`call 415${dash}555${dash}0142`), []); // 555-01xx is reserved for fiction
  assert.deepStrictEqual(rules(`ssn 123${dash}45${dash}6789`), ["ssn"]);
  assert.deepStrictEqual(rules("card " + ["4111", "1111", "1111", "1111"].join(" ")), ["long-number"]);
  assert.deepStrictEqual(rules(`v1.2.3 and 2026-12-17 and 0.11.0`), []);
  assert.deepStrictEqual(rules("key " + "ghp_" + "a".repeat(36)), ["api-key"]);
  assert.deepStrictEqual(rules("cal " + "a1".repeat(16) + at + "group.calendar.google.com"), ["google-calendar-id"]);
  assert.deepStrictEqual(rules("see https://drive.google.com/file/d/" + "x".repeat(33)), ["drive-link"]);
  assert.deepStrictEqual(rules("push to https://ntfy.sh/" + "mytopic9"), ["ntfy-topic"]);
  assert.deepStrictEqual(rules("open /Users/" + "jdoe/notes"), ["home-path"]);
  assert.deepStrictEqual(rules("open /home/user/pks"), []);
  assert.deepStrictEqual(rules("met Ana Lima today", ["ana lima"]), ["denylist"]);
  assert.deepStrictEqual(rules(`fake jane${at}gmail.com privacy-ok`), []);
  assert.strictEqual(mask("secretvalue"), "secr…");
});
test("privacy scan: vault-shaped paths fail", () => {
  const rules = (f: string) => pathFindings(f).map(x => x.rule);
  assert.deepStrictEqual(rules("Pages/Someone.md"), ["vault-folder"]);
  assert.deepStrictEqual(rules("Daily/2026-12-17.md"), ["vault-folder"]);
  assert.deepStrictEqual(rules("_attachments/scan.png"), ["vault-folder", "media-file"]);
  assert.deepStrictEqual(rules(".obsidian/workspace.json"), ["vault-config"]);
  assert.deepStrictEqual(rules("template/.obsidian/plugins/obsidian42-brat/data.json"), []);
  assert.deepStrictEqual(rules("template/Pages/Home.md"), []);
  assert.deepStrictEqual(rules("notes/photo.jpg"), ["media-file"]);
  assert.deepStrictEqual(rules("docs/screenshots/tree.png"), []);
  assert.deepStrictEqual(rules("test/e2e-vault/Pages/Home.md"), []);
});
test("privacy scan: this repo is clean", () => {
  assert.deepStrictEqual(scan().map(f => `${f.file}:${f.line} ${f.rule}`), []);
});

test("new vault: template, today's Home, three plugins", { skip: !fs.existsSync(path.join(root, ".tools/obsidian42-brat/main.js")) && "run scripts/tools.mts first" }, () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-")), "v");
  newVault(dir, { today: "2027-01-02", sources: {
    "pks-hierarchy": path.join(root, "dist"),
    "roam-backlinks": path.join(root, ".tools/roam-backlinks"),
    "obsidian42-brat": path.join(root, ".tools/obsidian42-brat"),
  } });
  assert.match(fs.readFileSync(path.join(dir, "Pages/Home.md"), "utf8"), /^created: 2027-01-02$/m);
  for (const d of ["Daily", "_attachments", "Templates"]) assert.ok(fs.statSync(path.join(dir, d)).isDirectory(), d);
  const enabled: string[] = JSON.parse(fs.readFileSync(path.join(dir, ".obsidian/community-plugins.json"), "utf8"));
  for (const id of enabled) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, ".obsidian/plugins", id, "manifest.json"), "utf8"));
    assert.strictEqual(m.id, id);
    assert.ok(fs.statSync(path.join(dir, ".obsidian/plugins", id, "main.js")).size > 1000, id);
  }
  const brat = JSON.parse(fs.readFileSync(path.join(dir, ".obsidian/plugins/obsidian42-brat/data.json"), "utf8"));
  assert.deepStrictEqual(brat.pluginList, ["jasonjckn/pks-app"]);
  const pins = JSON.parse(fs.readFileSync(path.join(dir, ".obsidian/plugin-pins.json"), "utf8"));
  for (const id of enabled) assert.ok(pins[id], `${id} has a pin entry`);
  assert.throws(() => newVault(dir), /not empty/);
});
/** A temp vault with a made-up plugin-pins.json, and what an install into it must leave alone. */
function pinnedVault() {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "pks-install-")), pinsFile = path.join(vault, ".obsidian/plugin-pins.json");
  const other: Pin = { repo: "https://example.com/globex", commit: "a".repeat(40), from: "https://example.com/globex/a", files: { "main.js": "1", "manifest.json": "2" } };
  fs.mkdirSync(path.join(vault, ".obsidian"));
  fs.writeFileSync(pinsFile, JSON.stringify({ "pks-hierarchy": { unpinned: "ours" }, globex: other }, null, 2) + "\n");
  return { vault, pinsFile, other };
}
test("install plugin: files and pin written, the rest of the vault untouched, a changed byte is named", async () => {
  const { vault, pinsFile, other } = pinnedVault(), dir = path.join(vault, ".obsidian/plugins/pks-hierarchy"), commit = "b".repeat(40);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), '{"mine":1}');
  const files = await pluginFiles("pks-hierarchy");
  installPlugin({ vault, id: "pks-hierarchy", commit, files });
  const text = fs.readFileSync(pinsFile, "utf8"), pins = readPins(pinsFile), pin = pins["pks-hierarchy"] as Pin;
  assert.deepStrictEqual(pinProblems(dir, pin), []);
  assert.deepStrictEqual({ ...pin, files: Object.keys(pin.files).sort() }, { repo: "https://github.com/jasonjckn/pks-app", commit,
    from: `https://github.com/jasonjckn/pks-app/tree/${commit}`, files: ["main.js", "manifest.json", "styles.css"] });
  assert.deepStrictEqual(Object.keys(pins), ["pks-hierarchy", "globex"]);
  assert.deepStrictEqual(pins.globex, other);
  assert.equal(text, JSON.stringify(pins, null, 2) + "\n");
  assert.equal(fs.readFileSync(path.join(dir, "data.json"), "utf8"), '{"mine":1}');
  for (const f of Object.keys(files)) assert.ok(fs.readFileSync(path.join(dir, f)).equals(fs.readFileSync(path.join(root, "dist", f))), `${f} is what build.mts writes`);
  assert.ok(!fs.existsSync(path.join(vault, ".obsidian/community-plugins.json")), "never turns a plugin on");

  const all = () => fs.readdirSync(dir).sort().map((f) => [f, sha256(path.join(dir, f))]), before = all();
  installPlugin({ vault, id: "pks-hierarchy", commit, files });
  assert.deepStrictEqual(all(), before);
  assert.equal(fs.readFileSync(pinsFile, "utf8"), text);

  fs.appendFileSync(path.join(dir, "main.js"), " ");
  const bad = pinProblems(dir, pin);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /^main\.js: sha256/);
});
test("install plugin: one without styles.css; an unknown id is refused", async () => {
  const { vault, pinsFile } = pinnedVault(), files = await pluginFiles("sealed-sync");
  installPlugin({ vault, id: "sealed-sync", commit: "b".repeat(40), files });
  const pin = readPins(pinsFile)["sealed-sync"] as Pin;
  assert.deepStrictEqual(Object.keys(pin.files).sort(), ["main.js", "manifest.json"]);
  assert.deepStrictEqual(pinProblems(path.join(vault, ".obsidian/plugins/sealed-sync"), pin), []);
  for (const id of ["globex", "constructor"]) assert.throws(() => pluginRow(id), /there is pks-hierarchy, sealed-sync/);
});
test("upgrade plugin: installs the reviewed files and nothing else", () => {
  const { vault, pinsFile, other } = pinnedVault(), pluginsDir = path.join(vault, ".obsidian/plugins"), dir = path.join(pluginsDir, "globex");
  const review = fs.mkdtempSync(path.join(os.tmpdir(), "pks-upgrade-")), commit = "c".repeat(40), main = path.join(review, "new/main.js");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), '{"mine":1}');
  fs.mkdirSync(path.join(review, "new"));
  fs.writeFileSync(main, "new code");
  fs.writeFileSync(path.join(review, "new/manifest.json"), "{}");
  fs.writeFileSync(path.join(review, "new/extra.js"), "not pinned");
  const pin: Pin = { ...other, commit, files: { "main.js": sha256(main), "manifest.json": sha256(path.join(review, "new/manifest.json")) } };
  fs.writeFileSync(path.join(review, "review.json"), JSON.stringify({ id: "globex", pin }));
  const install = (reviewed: string) => installReviewed({ review, reviewed, pinsFile, pluginsDir }), before = fs.readFileSync(pinsFile, "utf8");

  for (const reviewed of [other.commit, commit.slice(0, 8), ""]) assert.throws(() => install(reviewed), /is not the commit in that folder/);
  fs.writeFileSync(main, "swapped after the audit");
  assert.throws(() => install(commit), /changed since they were gathered/);
  assert.equal(fs.readFileSync(pinsFile, "utf8"), before);
  assert.deepStrictEqual(fs.readdirSync(dir), ["data.json"]);

  fs.writeFileSync(main, "new code");
  install(commit);
  const pins = readPins(pinsFile);
  assert.deepStrictEqual(pins, { "pks-hierarchy": { unpinned: "ours" }, globex: pin });
  assert.deepStrictEqual(pinProblems(dir, pin), []);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["data.json", "main.js", "manifest.json"]);
  assert.equal(fs.readFileSync(path.join(dir, "data.json"), "utf8"), '{"mine":1}');
});
test("upgrade plugin: a version, tag or commit names one commit; a branch doesn't", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pks-target-"));
  const git = (...args: string[]) => { const r = spawnSync("git", ["-C", repo, "-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one"); git("tag", "-a", "v1.0.0", "-m", "annotated");
  const one = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "two");
  const two = git("rev-parse", "HEAD");
  for (const to of ["1.0.0", "v1.0.0", one, one.slice(0, 7)]) assert.deepStrictEqual(resolveTarget(repo, to), { commit: one, tag: "v1.0.0" }, to);
  assert.deepStrictEqual(resolveTarget(repo, two), { commit: two, tag: null });
  for (const to of ["main", "HEAD", "2.0.0", "--all", ""]) assert.throws(() => resolveTarget(repo, to), /no tag or commit/, to);
});
test("upgrade plugin: points out what a reader could miss", () => {
  assert.deepStrictEqual(hardToSee("const a = 1;\n// 中文 é"), []);
  assert.deepStrictEqual(hardToSee("ok\nif (a\u202e) b\u200b\u200b"), ["line 2: invisible characters U+202E U+200B"]);
  assert.deepStrictEqual(hardToSee("x".repeat(1001)), ["line 1: 1001 characters long"]);
});
test("install plugin: only the reviewed commit, and only forward from the pinned one", () => {
  const head = "b".repeat(40), old = "a".repeat(40);
  const pin = (commit: string): Pin => ({ repo: "r", commit, from: "f", files: {} });
  const base = { pin: pin(old), problems: [] as string[], head, ancestor: true };
  assert.deepStrictEqual(choose(base), { go: "review" });
  assert.deepStrictEqual(choose({ ...base, pin: null, ancestor: false }), { go: "review" });
  assert.deepStrictEqual(choose({ ...base, reviewed: head }), { go: "install" });
  assert.deepStrictEqual(choose({ ...base, pin: null, ancestor: false, reviewed: head }), { go: "install" });
  for (const reviewed of [old, head.slice(0, 8), ""]) assert.equal(choose({ ...base, reviewed }).go, "refuse", `--reviewed "${reviewed}"`);
  for (const reviewed of [undefined, head]) {
    const c = choose({ ...base, ancestor: false, reviewed });
    assert.ok(c.go === "refuse" && /not in the history/.test(c.why), "rewritten history");
  }
  assert.deepStrictEqual(choose({ ...base, pin: pin(head) }), { go: "already" });
  // pinned to HEAD, but a file was changed: back through the review, then installed again
  const changed = { ...base, pin: pin(head), problems: ["main.js: missing"] };
  assert.deepStrictEqual(choose(changed), { go: "review" });
  assert.deepStrictEqual(choose({ ...changed, reviewed: head }), { go: "install" });
});

/* ---- reminders (reminders/reminders.mts, run by a vault through reminders/action.yml) ---- */
test("due syntax: 9 AM default, invalid dates", () => {
  assert.deepStrictEqual(core.taskDue("Call the bank due: 2026-12-19"), { date: "2026-12-19", time: "09:00", text: "Call the bank" });
  assert.deepStrictEqual(core.taskDue("due: 2027-01-15 14:30 check [[X]]"), { date: "2027-01-15", time: "14:30", text: "check [[X]]" });
  assert.deepStrictEqual(core.taskDue("pay Due:2026-12-19 7:05"), { date: "2026-12-19", time: "07:05", text: "pay" });
  for (const bad of ["no date", "due: 2026-02-31", "due: 0026-12-19", "due: 2026-12-19 25:00", "overdue: 2026-12-19", "due: 2026-12-1"]) assert.equal(core.taskDue(bad), null, bad);
});
test("what counts as a note: one rule for the plugin, the checks and the reminders", () => {
  for (const p of ["Pages/Globex.md", "Daily/2026-01-01.md", "Home.md", "Pages/sub/Deep.md", "Notes/Templates/x.md"]) assert.equal(core.isNotePath(p), true, p);
  for (const p of ["CLAUDE.md", "README.md", "Templates/Page.md", "_attachments/a.md", "node_modules/x/readme.md", ".trash/Old.md", ".synthesis/Globex.md", "Pages/.hidden/x.md", "Pages/scan.pdf"]) assert.equal(core.isNotePath(p), false, p);
});
test("reminders: only open tasks; stable keys; hidden folders and templates skipped", () => {
  const body = "- [ ] A due: 2026-12-19\n- [x] B due: 2026-12-19\n\t* [ ] C due: 2026-12-20 08:00\n- D due: 2026-12-19\n- [ ] E";
  const r = rem.remindersIn(body, "Pages/P.md");
  assert.deepStrictEqual(r.map((x) => x.text), ["A", "C"]);
  assert.equal(r[0].key, rem.remindersIn("- [ ] A due: 2027-03-01", "Pages/P.md")[0].key, "moving the date keeps the key");
  assert.notEqual(r[0].key, rem.remindersIn("- [ ] A due: 2026-12-19", "Pages/Q.md")[0].key);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rem-"));
  for (const [p, t] of [["Pages/A.md", "- [ ] a due: 2026-12-19"], ["Templates/T.md", "- [ ] t due: 2026-12-19"], [".state/x.md", "- [ ] s due: 2026-12-19"], ["CLAUDE.md", "- [ ] c due: 2026-12-19"], ["Daily/2026-12-16.md", "- [ ] d due: 2026-12-19"]]) {
    fs.mkdirSync(path.dirname(path.join(tmp, p)), { recursive: true });
    fs.writeFileSync(path.join(tmp, p), t);
  }
  assert.deepStrictEqual(rem.collectReminders(tmp).map((x: any) => x.path), ["Daily/2026-12-16.md", "Pages/A.md"]);
});
test("reminders: Los Angeles time, DST included", () => {
  assert.equal(new Date(rem.zonedToUtc("2026-12-19", "09:00")).toISOString(), "2026-12-19T17:00:00.000Z");
  assert.equal(new Date(rem.zonedToUtc("2026-07-01", "09:00")).toISOString(), "2026-07-01T16:00:00.000Z");
  assert.equal(new Date(rem.zonedToUtc("2027-03-14", "09:00")).toISOString(), "2027-03-14T16:00:00.000Z"); // DST starts 2 AM that day
  assert.deepStrictEqual(rem.zoned(Date.parse("2026-12-20T07:30:00Z")), { date: "2026-12-19", time: "23:30" });
});
test("reminders: alert on the due time, once a day, daily until checked off, catch up after missed runs", () => {
  const [r] = rem.remindersIn("- [ ] A due: 2026-12-19", "Pages/P.md");
  const at = (la: string) => rem.zonedToUtc(la.slice(0, 10), la.slice(11));
  let st: any = { alerted: {} };
  assert.equal(rem.owedAlerts([r], st, at("2026-12-19 08:59")).length, 0, "not before 9 AM");
  assert.equal(rem.owedAlerts([r], st, at("2026-12-19 09:07")).length, 1, "at 9 AM");
  assert.equal(rem.owedAlerts([r], st, at("2026-12-19 15:07")).length, 1, "a run missed at 9 still alerts later that day");
  st = rem.nextState(st, [r], [r], at("2026-12-19 09:07"));
  assert.deepStrictEqual(st.alerted, { [r.key]: "2026-12-19" });
  assert.equal(rem.owedAlerts([r], st, at("2026-12-19 10:07")).length, 0, "at most once a day");
  assert.equal(rem.owedAlerts([r], st, at("2026-12-20 00:07")).length, 0, "next day waits for 9 AM");
  assert.equal(rem.owedAlerts([r], st, at("2026-12-20 09:07")).length, 1, "repeats the next day");
  assert.equal(rem.owedAlerts([r], st, at("2026-12-22 00:07")).length, 1, "a whole missed day: alert at once");
  assert.equal(rem.owedAlerts([], st, at("2026-12-20 09:07")).length, 0, "checked off: nothing");
  assert.deepStrictEqual(rem.nextState(st, [], [], at("2026-12-20 09:07")).alerted, {}, "checked-off keys are dropped");
  const [late] = rem.remindersIn("- [ ] B due: 2026-12-19 18:30", "Pages/P.md");
  assert.equal(rem.owedAlerts([late], { alerted: {} }, at("2026-12-19 18:07")).length, 0);
  assert.equal(rem.owedAlerts([late], { alerted: {} }, at("2026-12-19 19:07")).length, 1);
});
const la = (t: string) => rem.zonedToUtc(t.slice(0, 10), t.slice(11));
const times = (alerts: rem.Alert[]) => alerts.map((a) => { const z = rem.zoned(a.at); return `${z.date} ${z.time}`; });
test("reminders queue: a delivered alert counts as alerted, a future one stays, the stall warning is no reminder", () => {
  const now = la("2026-12-19 13:39"), push = { title: "t", message: "m" };
  const past = { at: la("2026-12-19 09:00"), keys: ["a", "b"], push }, future = { at: la("2026-12-20 09:00"), keys: ["a"], push };
  const st = rem.settleQueue({ alerted: { b: "2026-12-20", c: "2026-12-01" }, testAlert: "x", queued: { p: past, f: future, s: { ...rem.stallWarning(now), at: now - 1 } } }, now);
  assert.deepStrictEqual(st, { alerted: { a: "2026-12-19", b: "2026-12-20", c: "2026-12-01" }, testAlert: "x", queued: { f: future } });
  assert.deepStrictEqual(rem.settleQueue({ alerted: {} }, now), { alerted: {}, queued: {} }, "a state file from before the queue");
});
test("reminders queue: what is wanted: daily repeats up to 70 hours ahead, one push per time, none for a day already alerted", () => {
  const rs = rem.remindersIn("- [ ] A due: 2026-12-01\n- [ ] B due: 2026-12-20\n- [ ] C due: 2026-12-19 18:30\n- [ ] D due: 2027-01-05", "Pages/P.md");
  const now = la("2026-12-19 01:42"), [a, b, c] = rs;
  const all = rem.wantedAlerts(rs, {}, now);
  assert.deepStrictEqual(times(all), ["2026-12-19 09:00", "2026-12-19 18:30", "2026-12-20 09:00", "2026-12-20 18:30", "2026-12-21 09:00", "2026-12-21 18:30"]);
  assert.deepStrictEqual(all.map((x) => x.keys), [[a.key], [c.key], [a.key, b.key], [c.key], [a.key, b.key], [c.key]]);
  assert.equal(all[2].push.message, "2 reminders due. Tap to open.");
  assert.deepStrictEqual(times(rem.wantedAlerts([a], { [a.key]: "2026-12-19" }, now)), ["2026-12-20 09:00", "2026-12-21 09:00"], "alerted today already");
  assert.deepStrictEqual(times(rem.wantedAlerts([a], {}, la("2026-12-19 09:00"))), ["2026-12-20 09:00", "2026-12-21 09:00"], "due this instant is owed, not queued");
  const dst = rem.wantedAlerts([a], {}, la("2027-03-13 10:00")); // DST starts on the 14th
  assert.deepStrictEqual(dst.map((x) => new Date(x.at).toISOString()), ["2027-03-14T16:00:00.000Z", "2027-03-15T16:00:00.000Z", "2027-03-16T16:00:00.000Z"]);
});
test("reminders queue: the plan cancels what is finished or moved and queues what is missing", () => {
  const now = la("2026-12-19 08:00"), note = (t: string) => rem.wantedAlerts(rem.remindersIn(t, "Pages/P.md"), {}, now).slice(0, 1);
  const [a] = note("- [ ] A due: 2026-12-19"), [moved] = note("- [ ] A due: 2026-12-19 11:00"), saved = JSON.parse(JSON.stringify({ x: a }));
  assert.deepStrictEqual(rem.queuePlan(saved, [a], now), { cancel: [], send: [], queue: [] }, "no change, also after a round trip through the state file");
  assert.deepStrictEqual(rem.queuePlan(saved, [], now), { cancel: ["x"], send: [], queue: [] }, "finished");
  assert.deepStrictEqual(rem.queuePlan(saved, [moved], now), { cancel: ["x"], send: [], queue: [moved] }, "moved");
  const close = a.at - 30_000;
  assert.deepStrictEqual(rem.queuePlan(saved, [a], close), { cancel: [], send: [], queue: [] }, "due within a minute and queued: left to ntfy");
  assert.deepStrictEqual(rem.queuePlan({}, [a], close), { cancel: [], send: [a], queue: [] }, "due within a minute, not queued: sent at once");
  assert.deepStrictEqual(rem.queuePlan(saved, [], close), { cancel: ["x"], send: [], queue: [] }, "finished within its last minute");
});
/** A vault with one note, and runs of the whole program on it against a made-up ntfy that fails its call number `failAt`. */
function reminderRuns(note: string) {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "rem-run-")), file = path.join(vault, ".state.json");
  const edit = (t: string) => { fs.mkdirSync(path.join(vault, "Pages"), { recursive: true }); fs.writeFileSync(path.join(vault, "Pages/P.md"), t); };
  edit(note);
  fs.writeFileSync(file, JSON.stringify({ alerted: {}, testAlert: "2026-12-01" }));
  const ids = new Set<string>();
  /** The calls of a run at `now`, as "send", "cancel <id>" or "queue <vault time>"; the stall warning is "queue stall". */
  const run = async (now: string, failAt = 0) => {
    const calls: string[] = [];
    const ntfy = (async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (init.method === "DELETE") calls.push(`cancel ${url.split("/").at(-1)}`);
      else if (!body.delay) calls.push("send");
      else {
        assert.ok(!ids.has(body.sequence_id), "an id was used twice"); ids.add(body.sequence_id);
        calls.push(`queue ${/stopped/.test(body.title) ? "stall" : times([{ at: Number(body.delay) * 1000, keys: [], push: body }])[0]}`);
      }
      return new Response("", { status: calls.length === failAt ? 500 : 200 });
    }) as typeof fetch;
    await rem.main(["--vault", vault, "--state", file, "--now", new Date(la(now)).toISOString()], { NTFY_TOPIC: "made-up" }, ntfy);
    return calls;
  };
  return { edit, run, state: (): rem.State => JSON.parse(fs.readFileSync(file, "utf8")), ids };
}
test("reminders queue: runs GitHub skipped delay nothing, and nothing is sent twice", async () => {
  const v = reminderRuns("- [ ] A due: 2026-12-19\n");
  assert.deepStrictEqual(await v.run("2026-12-19 01:42"), ["queue 2026-12-19 09:00", "queue 2026-12-20 09:00", "queue 2026-12-21 09:00", "queue stall"]);
  const stall = Object.entries(v.state().queued!).find(([, q]) => q.keys[0] === "stall")![0];
  assert.deepStrictEqual(await v.run("2026-12-19 13:39"), [`cancel ${stall}`, "queue 2026-12-22 09:00", "queue stall"], "9:00 was ntfy's: not sent again");
  assert.deepStrictEqual(Object.values(v.state().alerted), ["2026-12-19"]);
  v.edit("- [x] A due: 2026-12-19\n");
  const last = await v.run("2026-12-19 20:23");
  assert.deepStrictEqual(last.map((c) => c.split(" ")[0]), ["cancel", "cancel", "cancel", "cancel", "queue"], "finished: only the stall warning is left");
  assert.equal(last.at(-1), "queue stall");
  assert.deepStrictEqual(v.state().alerted, {});
});
test("reminders queue: a moved task is cancelled before it is queued again; an overdue one found late goes out at once", async () => {
  const v = reminderRuns("- [ ] A due: 2026-12-20\n");
  await v.run("2026-12-19 10:00");
  v.edit("- [ ] A due: 2026-12-20 11:00\n- [ ] B due: 2026-12-18\n");
  const calls = await v.run("2026-12-19 12:00"), kinds = calls.map((c) => c.split(" ")[0]);
  assert.equal(kinds[0], "send");
  assert.ok(kinds.lastIndexOf("cancel") < kinds.indexOf("queue"), calls.join(", "));
  assert.deepStrictEqual(calls.filter((c) => c.startsWith("queue")), ["queue 2026-12-20 09:00", "queue 2026-12-20 11:00", "queue 2026-12-21 09:00", "queue 2026-12-21 11:00", "queue 2026-12-22 09:00", "queue stall"]);
});
test("reminders queue: a call that fails ends the run, and the state keeps what the earlier ones did", async () => {
  const v = reminderRuns("- [ ] A due: 2026-12-19\n");
  await assert.rejects(v.run("2026-12-19 01:42", 3), /HTTP 500/);
  assert.deepStrictEqual(times(Object.values(v.state().queued!)), ["2026-12-19 09:00", "2026-12-20 09:00"]);
  assert.deepStrictEqual(await v.run("2026-12-19 02:00"), ["queue 2026-12-21 09:00", "queue stall"], "the next run adds only what is missing");
});
test("reminders: alert text is generic; calendar titles drop amounts and numbers", () => {
  const rs = rem.remindersIn("- [ ] Pay $1,234.56 on card 4111-1111 conf ABC12345 due: 2026-12-19\n- [ ] B due: 2026-12-19", "Pages/Globex Bank.md");
  const a = rem.alertFor(rs);
  assert.equal(a.message, "2 reminders due. Tap to open.");
  assert.equal(a.title, "PKS reminder");
  assert.ok(!/\d{3}|Pay|Globex/.test(a.title + a.message), "no task text, amounts or page names");
  assert.equal(a.click, "obsidian://open?vault=pks&file=Pages%2FGlobex%20Bank");
  assert.equal(rem.scrubText("Pay $1,234.56 on card 4111-1111 conf ABC12345 to [[Globex Bank|Globex]] a@b.com https://x.y/z"), "Pay on card conf to Globex"); // privacy-ok: made-up address
  assert.equal(rem.scrubText("check 2 plans, 1500 USD fee"), "check 2 plans, fee");
});
test("reminders: calendar plan inserts, patches, deletes and dedupes by key", () => {
  const rs = rem.remindersIn("- [ ] A due: 2026-12-19\n- [ ] B due: 2026-12-20 10:00\n- [ ] C due: 2026-12-21", "Pages/P.md");
  const [a, b] = rs.map(rem.eventFor);
  assert.equal(a.start.dateTime, "2026-12-19T17:00:00.000Z");
  const tag = (k: string) => ({ private: { pksKey: k } });
  const ops = rem.calendarPlan(rs, [
    { id: "1", summary: a.summary, start: { dateTime: "2026-12-19T09:00:00-08:00" }, extendedProperties: tag(rs[0].key) }, // same instant: untouched
    { id: "2", summary: "old title", start: b.start, extendedProperties: tag(rs[1].key) }, // patched
    { id: "3", summary: "dupe", start: b.start, extendedProperties: tag(rs[1].key) }, // duplicate: deleted
    { id: "4", summary: "gone", start: b.start, extendedProperties: tag("checkedoff") }, // task gone: deleted
  ]);
  assert.deepStrictEqual(ops.map((o: any) => o.op + ":" + (o.id || o.event.summary)), ["patch:2", "delete:3", "delete:4", "insert:PKS: C"]);
});
test("reminders: the Action alerts on failure, keeps state off main, passes the vault's name and time zone", () => {
  const act = fs.readFileSync(path.join(root, "reminders/action.yml"), "utf8");
  assert.match(act, /using: composite/);
  assert.match(act, /reminders-state/);
  assert.match(act, /if: failure\(\)[\s\S]*ntfy\.sh/);
  assert.match(act, /reminders\.mts" --state [^\n]*--vault-name "\$\{\{ inputs\.vault-name \}\}" --time-zone "\$\{\{ inputs\.time-zone \}\}"/);
});
test("check-vault passes on the e2e vault", () => {
  const r = spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), path.join(root, "test/e2e-vault")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
test("check-vault allows links to pages not made yet, but not a near-miss of an existing page", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const page = path.join(tmp, "Pages/Ideas.md");
  fs.appendFileSync(page, "\n- [[An idea with no page yet]]\n");
  assert.equal(run().status, 0, "a link-only idea passes");
  fs.appendFileSync(page, "- [[sam rivera]]\n");
  const r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /sam rivera \(link \[\[Sam Rivera\]\] instead\)/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("check-vault: plugins match .obsidian/plugin-pins.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const obs = path.join(tmp, ".obsidian"), dir = path.join(obs, "plugins/made-up");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.js"), "module.exports = {};\n");
  fs.writeFileSync(path.join(dir, "manifest.json"), '{"id":"made-up"}\n');
  // "ours" is enabled too, so it needs its files for the mobile check, but no pin
  fs.mkdirSync(path.join(obs, "plugins/ours"));
  for (const f of ["main.js", "manifest.json"]) fs.copyFileSync(path.join(dir, f), path.join(obs, "plugins/ours", f));
  const hash = (f: string) => sha256(path.join(dir, f));
  const pin = { repo: "https://example.com/made-up", commit: "a".repeat(40), from: "https://example.com/made-up/raw", files: { "main.js": hash("main.js"), "manifest.json": hash("manifest.json") } };
  fs.writeFileSync(path.join(obs, "community-plugins.json"), JSON.stringify(["made-up", "ours"]));
  fs.writeFileSync(path.join(obs, "plugin-pins.json"), JSON.stringify({ "made-up": pin, ours: { unpinned: "ours" } }));
  assert.equal(run().status, 0, "matching files pass");
  fs.appendFileSync(path.join(dir, "main.js"), "fetch('https://example.com');\n");
  let r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /made-up: main\.js: sha256 [0-9a-f]{64}, pinned/);
  fs.writeFileSync(path.join(obs, "plugin-pins.json"), JSON.stringify({ "made-up": { ...pin, commit: "v1.0", files: { ...pin.files, "main.js": hash("main.js") } } }));
  r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /made-up: commit "v1\.0" is not a full git commit SHA/);
  assert.match(r.stdout + r.stderr, /ours: enabled, but not in \.obsidian\/plugin-pins\.json/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("check-vault: every enabled plugin is committed and runs on mobile", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const plugin = (id: string, manifest: object, js: string) => {
    fs.mkdirSync(path.join(tmp, ".obsidian/plugins", id), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".obsidian/plugins", id, "manifest.json"), JSON.stringify({ id, ...manifest }));
    fs.writeFileSync(path.join(tmp, ".obsidian/plugins", id, "main.js"), js);
  };
  const enable = (...ids: string[]) => fs.writeFileSync(path.join(tmp, ".obsidian/community-plugins.json"), JSON.stringify(ids));
  plugin("ok", { isDesktopOnly: false }, `var o=require("obsidian"),h=e.Platform.isDesktop?window.require("os"):null;`);
  enable("ok");
  assert.equal(run().status, 0, run().stdout);
  plugin("desk", { isDesktopOnly: true }, `require("obsidian")`);
  plugin("node", {}, `const fs = require("fs"), cp = require('node:child_process');`);
  enable("ok", "desk", "node", "missing");
  const r = run(), out = r.stdout + r.stderr;
  assert.notEqual(r.status, 0);
  assert.match(out, /desk: manifest says isDesktopOnly/);
  assert.match(out, /node: require\("fs"\) without a Platform\.isDesktop check/);
  assert.match(out, /node: require\("node:child_process"\) without/);
  assert.match(out, /missing: enabled but its main\.js\/manifest\.json isn't in the vault/);
  assert.doesNotMatch(out, /ok: /);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("check-vault: source page names follow <Author> – <Title> (<date>)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const src = (name: string, author: string, date: string) => fs.writeFileSync(path.join(tmp, `Pages/${name}.md`), `---\ntype: source\nparent: "[[Home]]"\ncreated: 2026-01-05\nauthor: ${author}\ndate: ${date}\n---\n`);
  src("Sam Rivera – Bike advice (2026-01-04)", '"[[Sam Rivera]]"', "2026-01-04T09:31:00-08:00");
  assert.equal(run().status, 0, "a well-named source passes");
  src("Bike advice from Sam (2026-01-04)", '"[[Sam Rivera]]"', "2026-01-04");
  let r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /Bike advice from Sam \(2026-01-04\)\.md: name must be/);
  fs.rmSync(path.join(tmp, "Pages/Bike advice from Sam (2026-01-04).md"));
  src("Globex – Memo (2026-01-02)", '"[[Globex]]"', "2026-01-03");
  r = run();
  assert.match(r.stdout + r.stderr, /name says Globex \/ 2026-01-02, frontmatter says author Globex \/ date 2026-01-03/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("check-vault: frontmatter must be YAML that Obsidian reads", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const page = (fm: string) => fs.writeFileSync(path.join(tmp, "Pages/Initech.md"), `---\n${fm}\n---\n- memo\n`);
  page('type: company\nparent:\n  - "[[Companies]]"\naliases: [Initech Corp]');
  assert.equal(run().status, 0, "a block list and a flow list both read");
  page('type: company\nparent: "[[Companies]]"\ntype: note');
  assert.match(run().stdout, /Initech\.md: frontmatter: Map keys must be unique/, "a key twice");
  page("type: company\nparent: [[Companies]]");
  assert.match(run().stdout, /Initech\.md: frontmatter parent: an unquoted \[\[link\]\]/, "an unquoted link");
  page('type: company\nparent: "[[Companies]]\naliases: x');
  assert.match(run().stdout, /Initech\.md: frontmatter: /, "an unclosed quote");
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("filterPages: best match first, then newest; an alias match says which alias", () => {
  const P = [
    { name: "Mercury (bank)", aliases: ["Mercury"], mtime: 1 },
    { name: "Mars", aliases: [], mtime: 3 },
    { name: "Acme", aliases: ["Road Runner Mercantile"], mtime: 2 },
  ];
  // a stand-in for Obsidian's fuzzy search: score = -(index of the first letter)
  const fuzzy = (q: string) => (t: string) => { const i = t.toLowerCase().indexOf(q); return i < 0 ? null : { score: -i, matches: [[i, i + q.length]] as [number, number][] }; };
  const out = core.filterPages(P, "mer", false, fuzzy);
  assert.deepStrictEqual(out.map((p: any) => [p.name, p.hit.text, p.hit.alias]), [["Mercury (bank)", "Mercury (bank)", false], ["Acme", "Road Runner Mercantile", true]]);
  assert.deepStrictEqual(out[1].hit.matches, [[12, 15]]);
  assert.deepStrictEqual(core.filterPages(P, "  ", false, fuzzy).map((p: any) => p.name), ["Mars", "Acme", "Mercury (bank)"], "a blank query lists all, newest first");
});
const SYN = { min: 2, ignoreHeadings: ["Filed by Claude"] };
test("synthesis: bodyLinks skips frontmatter, embeds and code, and knows each link's heading", () => {
  const t = '---\nparent: "[[Home]]"\n---\n- [[Sam Rivera]] and [[Globex|G]] and [[Globex#^b1|again]]\n![[Globex]]\n```\n[[Code]]\n```\n## Filed by Claude\n- [[Initech]]\n';
  assert.deepStrictEqual(core.bodyLinks(t).map(({ target, heading }) => ({ target, heading })), [
    { target: "Sam Rivera", heading: "" }, { target: "Globex", heading: "" }, { target: "Globex", heading: "" }, { target: "Initech", heading: "Filed by Claude" },
  ]);
});
const synthFile = (inputs: string[]) => `---\nupdated: 2026-01-05\ninputs:\n${inputs.map((i) => `  - "${i}"`).join("\n")}\n---\nSummary.\n`;
test("synthesis: fingerprint covers a note's linking bullets and their children, nothing else", () => {
  const t = "---\ntype: note\n---\n- [[Globex]] memo\n\t- due Friday\n- unrelated\n\nIntro mentions [[Globex]] too.\n";
  assert.deepStrictEqual(core.linkingBlocks(t, "Globex"), ["- [[Globex]] memo\n\t- due Friday", "Intro mentions [[Globex]] too."]);
  const fp = core.synthesisFingerprint(t, "Globex");
  assert.match(fp, /^[0-9a-f]{8}$/);
  assert.equal(core.synthesisFingerprint(t.replace("unrelated", "something else"), "Globex"), fp, "an edit elsewhere in the note keeps it");
  assert.equal(core.synthesisFingerprint(t.replace("---\ntype: note", "---\ntype: hub"), "Globex"), fp, "frontmatter doesn't count");
  assert.notEqual(core.synthesisFingerprint(t.replace("due Friday", "due Monday"), "Globex"), fp, "a child bullet edit changes it");
  assert.notEqual(core.synthesisFingerprint(t.replace("memo", "memo, signed"), "Globex"), fp, "a linking bullet edit changes it");
  assert.notEqual(core.synthesisFingerprint(t + "- [[Globex]] again\n", "Globex"), fp, "a new linking bullet changes it");
  assert.equal(core.synthesisFingerprint(t + "- [[Globex]] again\n", "Initech"), core.synthesisFingerprint("", "Initech"), "other pages' bullets don't count");
});
test("synthesis: a page linked from enough notes needs one; out-of-date ones are listed", () => {
  const note = (p: string, text: string) => ({ path: p, name: p.replace(/^.*\//, "").replace(/\.md$/, ""), text });
  const notes = [
    note("Pages/Globex.md", "- [[Globex]] itself, and [[Sam Rivera]]"),
    note("Pages/Memo.md", "- [[Globex]] memo"),
    note("Daily/2026-01-01.md", "## Journal\n- met [[Globex]]\n## Filed by Claude\n- [[Sam Rivera]] page\n- [[Initech]]"),
    note("Daily/2026-01-02.md", "## Filed by Claude\n- [[Initech]]"),
    note("Pages/Ideas.md", "- [[Caffeine]] one\n- [[Caffeine]] two"),
    note("Pages/Notes.md", "- [[Caffeine]] three"),
  ];
  const fp = (p: string, page: string) => `${p}#${core.synthesisFingerprint(notes.find((n) => n.path === p)!.text, page)}`;
  const pages = new Set(["Globex", "Memo", "Sam Rivera", "Initech", "Ideas", "Notes"]);
  assert.deepStrictEqual(core.synthesisProblems(notes, pages, new Map(), SYN), [
    "Caffeine: 2 notes link to it; make its page and its synthesis",
    "Globex: 2 notes link to it but it has no synthesis",
  ], "Globex: Memo + the daily Journal (not its own self-link); Sam Rivera and Initech only 1 counted note each; Caffeine twice in one note counts once");
  const all = new Set([...pages, "Caffeine"]);
  const caffeine: [string, string] = ["Caffeine", synthFile([fp("Pages/Ideas.md", "Caffeine"), fp("Pages/Notes.md", "Caffeine")])];
  const globex = (inputs: string[]) => new Map([caffeine, ["Globex", synthFile(inputs)]]);
  assert.deepStrictEqual(core.synthesisProblems(notes, all, globex([fp("Daily/2026-01-01.md", "Globex"), fp("Pages/Memo.md", "Globex")]), SYN), [], "a current synthesis passes");
  assert.deepStrictEqual(core.synthesisProblems(notes, all, globex([fp("Pages/Memo.md", "Globex"), "Pages/Old.md#00000000"]), SYN), [
    "Globex: synthesis out of date (+ Daily/2026-01-01.md, − Pages/Old.md)",
  ]);
  assert.deepStrictEqual(core.synthesisProblems(notes, all, globex([fp("Daily/2026-01-01.md", "Globex"), "Pages/Memo.md#00000000"]), SYN), [
    "Globex: synthesis out of date (~ Pages/Memo.md)",
  ], "an edited linking bullet in a listed note");
  assert.deepStrictEqual(core.synthesisProblems(notes, all, globex(["Daily/2026-01-01.md", fp("Pages/Memo.md", "Globex")]), SYN), [
    "Globex: synthesis out of date (no fingerprint: Daily/2026-01-01.md)",
  ]);
  assert.deepStrictEqual(core.synthesisProblems(notes, all, new Map([caffeine, ["Gone", synthFile([])]]), { ...SYN, min: 3 }), ["Gone: synthesis for a page that doesn't exist"], "min is a setting");
});
test("check-vault: enforces syntheses only in a vault with a .synthesis folder; synthesis-inputs writes them current", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  const inputs = () => spawnSync(process.execPath, [path.join(root, "scripts/synthesis-inputs.mts"), tmp, "Globex"], { encoding: "utf8" }).stdout;
  fs.appendFileSync(path.join(tmp, "Pages/Ideas.md"), "\n- [[Globex]] could sponsor\n");
  fs.appendFileSync(path.join(tmp, "Pages/Finance.md"), "\n- [[Globex]] invoice\n");
  assert.equal(run().status, 0, "no .synthesis folder: not checked");
  fs.mkdirSync(path.join(tmp, ".synthesis"));
  let r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /Globex: 2 notes link to it but it has no synthesis/);
  const block = inputs();
  assert.match(block, /^inputs:\n  - "Pages\/Finance\.md#[0-9a-f]{8}"\n  - "Pages\/Ideas\.md#[0-9a-f]{8}"\n$/);
  fs.writeFileSync(path.join(tmp, ".synthesis/Globex.md"), `---\nupdated: 2026-01-05\n${block}---\nSummary.\n`);
  r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  fs.appendFileSync(path.join(tmp, "Pages/Finance.md"), "\t- paid in full\n");
  r = run();
  assert.match(r.stdout + r.stderr, /Globex: synthesis out of date \(~ Pages\/Finance\.md\)/, "an edit under a linking bullet");
  fs.writeFileSync(path.join(tmp, "Pages/Globex note.md"), '---\ntype: note\nparent: "[[Globex]]"\ncreated: 2026-01-05\n---\n- [[Globex]] moved offices\n');
  r = run();
  assert.match(r.stdout + r.stderr, /Globex: synthesis out of date \(\+ Pages\/Globex note\.md, ~ Pages\/Finance\.md\)/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("check-vault: a topic page needs a synthesis from its first linking note", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  fs.mkdirSync(path.join(tmp, ".synthesis"));
  const run = () => spawnSync(process.execPath, [path.join(root, "scripts/check-vault.mts"), tmp], { encoding: "utf8" });
  fs.writeFileSync(path.join(tmp, "Pages/Composting.md"), '---\ntype: topic\nparent: "[[Home]]"\ncreated: 2026-01-05\n---\n');
  assert.equal(run().status, 0, "no note links to it yet");
  fs.appendFileSync(path.join(tmp, "Pages/Ideas.md"), "\n- [[Composting]] in the yard\n");
  const r = run();
  assert.match(r.stdout + r.stderr, /Composting: a topic page notes link to, with no synthesis/);
  const block = spawnSync(process.execPath, [path.join(root, "scripts/synthesis-inputs.mts"), tmp, "Composting"], { encoding: "utf8" }).stdout;
  fs.writeFileSync(path.join(tmp, ".synthesis/Composting.md"), `---\nupdated: 2026-01-05\n${block}---\nSummary.\n`);
  assert.equal(run().status, 0, "with its synthesis");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("index: the hierarchy's order, sections, other names, synthesis counts", () => {
  const page = (name: string, parent: string | null, summary = `about ${name}`, aliases: string[] = []) => ({ name, parents: parent ? [parent] : [], aliases, summary });
  const text = indexText([
    page("Home", null), page("Ideas", "Home"), page("Work", "Home"), page("Globex", "Work", "a client", ["Globex Corp", "GX"]),
    page("Sam Rivera", "Globex"), page("Admin", "Home"), page("Bills 10", "Admin"), page("Bills 9", "Admin"),
    page("Stray", null, ""), page("Loop A", "Loop B"), page("Loop B", "Loop A"), page("Orphan", "No such page", "two\n lines"),
  ], new Map([["Globex", { notes: 3, updated: "2026-01-05" }], ["Sam Rivera", { notes: 1, updated: "2026-01-06" }]]));
  assert.equal(text.split("\n").slice(3).join("\n"), `
## Home
- [[Home]] · about Home
- [[Ideas]] · about Ideas

## Admin
- [[Admin]] · about Admin
  - [[Bills 9]] · about Bills 9
  - [[Bills 10]] · about Bills 10

## Work
- [[Work]] · about Work
  - [[Globex]] · a client · also: Globex Corp, GX · 3 notes · 2026-01-05
    - [[Sam Rivera]] · about Sam Rivera · 1 note · 2026-01-06

## Unfiled
- [[Orphan]] · two lines
- [[Stray]] · (no summary)
- [[Loop A]] · about Loop A
  - [[Loop B]] · about Loop B
`);
  assert.match(indexText([page("A", null), page("B", null)]), /\n## Pages\n- \[\[A\]\] · about A\n- \[\[B\]\] · about B\n$/, "a vault without a hierarchy");
});
test("check-vault: with an index, every page needs a summary and the index must be what build-index makes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-"));
  fs.cpSync(path.join(root, "test/e2e-vault"), tmp, { recursive: true });
  const node = (script: string) => spawnSync(process.execPath, [path.join(root, "scripts", script), tmp], { encoding: "utf8" });
  const check = () => { const r = node("check-vault.mts"); return { status: r.status, out: r.stdout + r.stderr }; };
  assert.equal(check().status, 0, "no index: summaries aren't asked for");
  const first = node("build-index.mts");
  assert.equal(first.status, 1);
  assert.match(first.stderr, /Pages\/Globex\.md: no summary: in its frontmatter/);
  assert.match(check().out, /Pages\/Globex\.md: no summary/);
  const pages = fs.readdirSync(path.join(tmp, "Pages")).filter((f) => f.endsWith(".md")).map((f) => path.join(tmp, "Pages", f));
  for (const f of pages) fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^---\n/, `---\nsummary: "what ${path.basename(f, ".md")} is: here"\n`));
  assert.equal(node("build-index.mts").status, 0);
  assert.match(node("build-index.mts").stdout, /already current/);
  const ok = check();
  assert.equal(ok.status, 0, ok.out);
  const index = fs.readFileSync(path.join(tmp, ".synthesis/_index.md"), "utf8");
  assert.ok(pages.every((f) => index.split(`[[${path.basename(f, ".md")}]]`).length === 2), "every page once");
  fs.writeFileSync(pages[0], fs.readFileSync(pages[0], "utf8").replace(/^summary: .*$/m, 'summary: "something else"'));
  const stale = check();
  assert.equal(stale.status, 1);
  assert.match(stale.out, /the index is out of date: run node scripts\/build-index\.mts/);
  fs.rmSync(tmp, { recursive: true });
});
test("check-public: denylist keeps private names, leaves out hubs and one-word topic notes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-vault-"));
  fs.mkdirSync(path.join(tmp, "Pages"));
  const page = (name: string, type: string, extra = "") => fs.writeFileSync(path.join(tmp, `Pages/${name}.md`), `---\ntype: ${type}\n${extra}---\n`);
  page("Finance", "hub"); page("Sleep", "note", "aliases: [Insomnia]\n"); page("Caffeine", "topic"); page("Bike repair log", "note");
  page("Sam Rivera", "person", "aliases: [Sammy]\n"); page("Mars", "company");
  assert.deepStrictEqual(denylist(tmp), ["Bike repair log", "Mars", "Sam Rivera", "Sammy"]);
  fs.rmSync(tmp, { recursive: true, force: true });
});
test("media: audio chunks end at the quietest point and cover everything", () => {
  const sr = 100, x = new Float32Array(60 * sr).fill(0.5); // 60 s of loud signal
  x.fill(0, 20 * sr, 20 * sr + 20); // a 0.2 s gap at 20 s
  const c = media.chunks(x, sr);
  assert.equal(c[0][0], 0);
  assert.ok(c[0][1] >= 20 * sr && c[0][1] <= 20 * sr + 20, `first cut at ${c[0][1] / sr} s`);
  for (let i = 1; i < c.length; i++) assert.equal(c[i][0], c[i - 1][1], "chunks are contiguous");
  assert.equal(c.at(-1)![1], x.length); // chunks() always returns at least one chunk for non-empty audio
  assert.ok(c.every(([a, b]) => b - a <= 25 * sr), "no chunk over 25 s");
  assert.deepEqual(media.chunks(new Float32Array(5 * sr), sr), [[0, 5 * sr]], "short memo is one chunk");
});
test("media: timestamps, preview sources, PDF text layer", () => {
  assert.equal(media.stamp(0), "[00:00]");
  assert.equal(media.stamp(754.9), "[12:34]");
  assert.equal(media.previewSource("application/pdf"), "pdf");
  assert.equal(media.previewSource("video/quicktime"), "video");
  assert.equal(media.previewSource("image/heic"), "heic");
  assert.equal(media.previewSource("image/jpeg"), "image");
  assert.equal(media.hasTextLayer(" \n".repeat(500)), false);
  assert.equal(media.hasTextLayer("Invoice ".repeat(20)), true);
  assert.deepEqual(media.QUALITIES, [...media.QUALITIES].sort((a, b) => b - a), "qualities best first");
});

test("parseSynthesis reads updated, inputs and the body", () => {
  const s = core.parseSynthesis('---\nupdated: "2026-01-02T03:04:00Z"\ninputs:\n  - Pages/Sam Rivera – Spare key.md\n  - "Daily/2026-01-01.md"\nmodel: x\n---\n\n## Summary\nText.\n');
  assert.equal(s.updated, "2026-01-02T03:04:00Z");
  assert.deepStrictEqual(s.inputs, ["Pages/Sam Rivera – Spare key.md", "Daily/2026-01-01.md"]);
  assert.deepStrictEqual(core.parseSynthesis('---\ninputs:\n  - "Pages/A.md#0a1b2c3d"\n  - Pages/B.md\n---\n').hashes, { "Pages/A.md": "0a1b2c3d" });
  assert.equal(s.body, "## Summary\nText.");
  assert.deepStrictEqual(core.parseSynthesis("Just text"), { updated: "", inputs: [], hashes: {}, body: "Just text" });
});

test("synthesisDrift lists notes added and removed since", () => {
  assert.deepStrictEqual(core.synthesisDrift({ inputs: ["a", "b"], hashes: {} }, ["b", "c"]), { added: ["c"], removed: ["a"], changed: [] });
  assert.deepStrictEqual(core.synthesisDrift({ inputs: ["a"], hashes: {} }, ["a"]), { added: [], removed: [], changed: [] });
});

test("CI skips e2e only when nothing e2e loads changed", () => {
  assert.equal(needsE2e(["README.md", "scripts/check-vault.mts", "media/media.mts", "test/unit.mts", "reminders/action.yml", ""]), false);
  for (const f of ["plugin/src/main.ts", "manifest.json", "test/e2e.mts", "test/obsidian.mts", "plugin/src/core.ts", "reminders/reminders.mts", "template/Templates/Daily.md", "test/e2e-vault/Pages/Globex.md", "package-lock.json", "scripts/versions.json", ".github/workflows/ci.yml", "scripts/something-new.mts"])
    assert.equal(needsE2e(["README.md", f]), true, f);
});

// property-based tests (fast-check), after the build above
await import("./properties.mts");
