/* Sealed Sync inside the real Obsidian, on a computer (where it must do nothing) and in mobile mode.
 *   node --test-reporter=spec test/sealed/e2e.mts      (part of `npm run e2e`)
 * The Mac's side is the same engine in Node; carry() copies sealed/ between the two, as git and Working Copy
 * would. Steps run in order on one app, each on what the ones before left. Made-up notes only. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { createKey, POLICY, SealedRepo } from "../../sealed/engine.mts";
import { launch, ROOT, sleep, type App } from "../obsidian.mts";

const PW = "made-up-test-password", SECRET = "sealed-sync-password", ID = "sealed-sync";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pks-sealed-e2e-")));
const mac = path.join(tmp, "vault"), macSealed = path.join(tmp, "sealed");
const OUT = path.join(ROOT, "test/e2e-out/sealed"); // CI uploads test/e2e-out when a run fails
let ob: App, vault = "", macKey: CryptoKey;
const put = (dir: string, p: string, text: string) => { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const get = (dir: string, p: string) => { try { return fs.readFileSync(path.join(dir, p), "utf8"); } catch { return null; } };
const macSync = () => new SealedRepo({ fs, posix: true, dir: mac, gitdir: path.join(tmp, "git"), sealed: macSealed, key: macKey, now: Date.now, ...POLICY }).sync();
const sealedNow = () => fs.readdirSync(path.join(vault, "sealed")).sort();
/** New files only: neither side rewrites one. A file still being written has another name first, as with git. */
function carry(from: string, to: string): void {
  for (const n of fs.readdirSync(from)) if (!fs.existsSync(path.join(to, n))) { fs.copyFileSync(path.join(from, n), path.join(tmp, "part")); fs.renameSync(path.join(tmp, "part"), path.join(to, n)); }
}
const toPhone = () => carry(macSealed, path.join(vault, "sealed")), toMac = async () => { carry(path.join(vault, "sealed"), macSealed); return macSync(); };
async function until(what: string, ok: () => unknown, ms = 10_000): Promise<number> {
  const t = performance.now();
  while (!(await ok())) { if (performance.now() - t > ms) assert.fail(`not within ${ms} ms: ${what}`); await sleep(50); }
  return Math.round(performance.now() - t);
}
/** Every file of the vault with its hash, without what Obsidian itself rewrites. */
function snapshot(): Record<string, string> {
  const all = fs.readdirSync(vault, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(vault, path.join(e.parentPath, e.name)));
  return Object.fromEntries(all.filter((p) => !/^\.obsidian\/[^/]+\.json$/.test(p)).sort().map((p) => [p, crypto.hash("sha1", fs.readFileSync(path.join(vault, p)))]));
}
const notices = () => ob.page.locator(".notice").allInnerTexts().then((t) => t.join(" | "));
const shows = (p: string) => ob.page.evaluate((p) => !!app.vault.getAbstractFileByPath(p), p);
const settings = async () => { await ob.page.evaluate((id) => { app.setting.open(); app.setting.openTabById(id); }, ID); await sleep(300); };
const settingsText = () => ob.page.evaluate((id) => app.setting.pluginTabs.find((t: { id: string }) => t.id === id).containerEl.innerText as string, ID);
/** Types into the settings as a person would. */
async function enterPassword(text: string): Promise<void> {
  await settings();
  await ob.page.locator("input[type=password]").fill(text);
  await ob.page.getByRole("button", { name: "Save" }).click();
}
/** What iOS does on the way to the home screen. The app is not really hidden, so say so and tell it. */
const hide = (hidden: boolean) => ob.page.evaluate((h) => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
/** Reports what happens to the window. The tests share it, so when it reloads or dies unasked they all fail, for no reason they can name. */
function watch(p: Page): void {
  const say = (what: string) => console.log(`     ${new Date().toISOString()} window: ${what}`);
  p.on("crash", () => say("crashed"));
  p.on("close", () => say("closed"));
  p.on("framenavigated", (f) => { if (f === p.mainFrame()) say(`loaded ${f.url()}`); });
  p.on("pageerror", (e) => say(`error: ${e.stack ?? e}`));
  p.on("console", (m) => { if (m.type() === "error") say(`console error: ${m.text()}`); });
}
/** Waits out the timers our own last writes started. */
const calm = () => sleep(4000);

before(async () => {
  if (!process.env.E2E_NO_BUILD) assert.equal(spawnSync(process.execPath, [path.join(ROOT, "scripts/build.mts")], { stdio: "inherit" }).status, 0);
  macKey = await createKey(fs, macSealed, PW, 100_000);
  const ignored = ".obsidian/workspace*.json\n";
  put(mac, ".gitignore", ignored); put(mac, "Pages/From Mac.md", "# From Mac\n\nfirst\n\nmiddle\n\nlast\n"); put(mac, "Daily/2026-03-01.md", "- from the Mac\n");
  await macSync();
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  ob = await launch({ pages: path.join(ROOT, "test/e2e-vault"), log: path.join(OUT, "obsidian.log"), port: Number(process.env.E2E_PORT) || undefined, prepare: (v) => {
    vault = v; put(v, ".gitignore", ignored);
    fs.cpSync(path.join(ROOT, "dist-sealed"), path.join(v, `.obsidian/plugins/${ID}`), { recursive: true });
    fs.mkdirSync(path.join(v, "sealed")); toPhone();
  } });
  for (const c of ob.browser.contexts()) { c.pages().forEach(watch); c.on("page", watch); }
  ob.browser.on("disconnected", () => console.log(`     ${new Date().toISOString()} Obsidian: disconnected`));
  await ob.page.evaluate(([id, s, pw]) => { app.secretStorage.setSecret(s, pw); return app.plugins.enablePluginAndSave(id); }, [ID, SECRET, PW]);
  // Obsidian saves the list of enabled plugins a moment later; a reload before that (toMobile) comes back without this one.
  // In CI the first call after enabling has also died with "promise was garbage collected", so a failed look means look again.
  await until("Sealed Sync is on, and saved as on", async () => get(vault, ".obsidian/community-plugins.json")?.includes(`"${ID}"`)
    && await ob.page.evaluate((id) => !!app.plugins.plugins[id], ID).catch((e) => { console.log(`     looking again: ${e}`); return false; }));
});
after(async () => { await ob?.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("on a computer it does nothing, even with the right password", async () => {
  assert.ok(await ob.page.evaluate((id) => !!app.plugins.plugins[id], ID), "loaded");
  await ob.page.evaluate(async () => { await app.vault.create("Pages/Desk note.md", "typed on a computer\n"); });
  const was = snapshot();
  await hide(true); await hide(false); await sleep(5000);
  assert.deepEqual(snapshot(), was);
  assert.equal(await ob.page.evaluate((id) => Object.keys(app.commands.commands).filter((c) => c.startsWith(`${id}:`)).length, ID), 0);
});

test("without a password, and with a wrong one: a notice, and no file changes", async () => {
  await ob.page.evaluate((s) => app.secretStorage.setSecret(s, ""), SECRET);
  const was = snapshot();
  assert.ok(await ob.toMobile(), "mobile mode");
  await until("the notice", async () => /no password/.test(await notices()));
  await sleep(2500); assert.deepEqual(snapshot(), was);
  await enterPassword("not the password");
  await until("the notice", async () => /wrong password/.test(await notices()));
  await sleep(2500); assert.deepEqual(snapshot(), was);
});

test("the right password brings the other device's notes in and sends this one's", async () => {
  await enterPassword(PW);
  await until("the Mac's note is in Obsidian", () => shows("Pages/From Mac.md"));
  await until("the first sync is over", async () => /took \d+ ms/.test(await settingsText()));
  console.log("    ", (await settingsText()).match(/took \d+ ms/)?.[0], `for ${Object.keys(snapshot()).length} files`);
  await toMac();
  assert.equal(get(mac, "Pages/Desk note.md"), "typed on a computer\n"); assert.ok(get(mac, "Pages/Home.md") ?? get(mac, "Home.md"));
  assert.ok(!Object.keys(Object.fromEntries((await fs.promises.readdir(mac, { recursive: true })).map((p) => [p, 1]))).some((p) => /plugins\/sealed-sync\/repo|^sealed|workspace\.json/.test(p)), "its own files must not sync");
});

test("an edit is sealed 3 s after the last one", async () => {
  await calm(); const had = sealedNow();
  await ob.page.evaluate(async () => { await app.vault.create("Pages/Phone.md", "one\n"); });
  await sleep(2000); assert.deepEqual(sealedNow(), had, "too early");
  await until("a sealed file", () => sealedNow().length > had.length);
  await toMac(); assert.equal(get(mac, "Pages/Phone.md"), "one\n");
});

test("text still in the editor is sealed when the app is hidden", async () => {
  await ob.page.evaluate(async () => { app.setting.close(); await app.workspace.openLinkText("Phone", "", false, { state: { mode: "source" } }); });
  await calm(); const had = sealedNow();
  await ob.page.evaluate(() => { const e = app.workspace.activeEditor!.editor!; e.replaceRange("typed just now\n", { line: e.lastLine(), ch: 0 }); });
  await hide(true);
  const ms = await until("a sealed file", () => sealedNow().length > had.length, 2500); // sooner than the 3 s timer
  console.log(`     sealed ${ms} ms after hiding`);
  await toMac(); assert.equal(get(mac, "Pages/Phone.md"), "one\ntyped just now\n");
  await hide(false);
});

test("what arrives while the app is open shows up, in the open note too", async () => {
  await calm();
  put(mac, "Pages/Phone.md", "from the Mac\none\ntyped just now\n"); put(mac, "Pages/New/Arrived.md", "new\n"); await macSync(); toPhone();
  const ms = await until("the new note", () => shows("Pages/New/Arrived.md"));
  await until("the open editor", () => ob.page.evaluate(() => app.workspace.activeEditor!.editor!.getValue().startsWith("from the Mac")));
  console.log(`     shown ${ms} ms after arriving`);
});

test("offline edits on both sides merge; the same line gives a conflict copy, shown in the settings", async () => {
  await calm(); const note = "Pages/From Mac.md", text = get(vault, note)!;
  put(mac, note, text.replace("first", "first, Mac")); put(mac, "Pages/Phone.md", "Mac's line\n"); await macSync();
  await ob.page.evaluate(async ([note, text]) => { await app.vault.adapter.write(note, text); await app.vault.adapter.write("Pages/Phone.md", "phone's line\n"); }, [note, text.replace("last", "last, phone")]);
  await calm(); toPhone();
  await until("the merge", () => /first, Mac[^]*last, phone/.test(get(vault, note)!));
  const copy = (dir: string) => fs.readdirSync(path.join(dir, "Pages")).filter((n) => /^Phone \(conflict [0-9a-f]{7}\)\.md$/.test(n));
  await until("the conflict copy", () => copy(vault).length === 1);
  assert.deepEqual([get(vault, "Pages/Phone.md"), get(vault, `Pages/${copy(vault)[0]}`)].sort(), ["Mac's line\n", "phone's line\n"]);
  await until("Obsidian knows it", () => shows(`Pages/${copy(vault)[0]}`)); await settings();
  assert.ok((await settingsText()).includes(copy(vault)[0]));
  await calm(); await toMac(); assert.deepEqual(copy(mac), copy(vault)); assert.equal(get(mac, note), get(vault, note));
});

test("a note deleted elsewhere goes to .trash, and Obsidian lets go of it", async () => {
  await ob.page.evaluate(async () => { app.setting.close(); await app.workspace.openLinkText("Arrived", "", false); });
  await calm(); fs.rmSync(path.join(mac, "Pages/New"), { recursive: true }); await macSync(); toPhone();
  await until("it is gone", async () => !(await shows("Pages/New/Arrived.md")) && !(await shows("Pages/New")));
  assert.equal(get(vault, ".trash/Arrived.md"), "new\n");
  assert.deepEqual(await ob.page.evaluate(() => app.vault.getFiles().map((f) => f.path).filter((p) => p.startsWith(".trash"))), []);
});

test("an unreadable file is left aside and named; both sides end up the same", async () => {
  await calm(); const bad = `${"0".repeat(32)}.sgb`;
  fs.writeFileSync(path.join(vault, "sealed", bad), "not a sealed file"); await settings();
  await until("its name in the settings", async () => (await settingsText()).includes(bad));
  fs.rmSync(path.join(vault, "sealed", bad));
  await calm(); await toMac(); toPhone(); await calm();
  const synced = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).filter((p) => !/^(sealed|\.trash)\/|\/repo\/|workspace.*\.json$/.test(p)).sort();
  assert.deepEqual(synced(mac), synced(vault));
  for (const p of synced(mac)) assert.ok(fs.readFileSync(path.join(mac, p)).equals(fs.readFileSync(path.join(vault, p))), p);
});
