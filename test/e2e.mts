/* End-to-end check of the pks-hierarchy plugin inside real (desktop) Obsidian,
 * emulating mobile at iPhone size. Run after `.claude/setup.sh`:
 *   node test/e2e.mts           -> screenshots in test/e2e-out/, exit 1 on failure
 * Builds first, then works on a throwaway vault: template/ (the setup every PKS vault starts from) with
 * the built plugin, Roam Backlinks (fetched by .claude/setup.sh) and the made-up pages in test/e2e-vault/.
 * Type-checked (`node scripts/typecheck.mts`); page-side globals are declared in test/e2e-globals.d.ts.
 *
 * Node's built-in test runner: `before` starts one Obsidian, `after` stops it, and each `step(...)`
 * is a named test that runs in file order on that same app (later steps build on earlier state).
 * Every `check(ok, msg)` is reported as its own named subtest and doesn't stop the step, so one
 * run lists every broken behaviour. New checks: add `check(...)` lines to a step, or a new step.
 * TypeScript that Node runs directly (it strips the types; no build step). Callbacks passed to
 * page.evaluate() run inside Obsidian from their source text, which Node has already stripped. */
import { test, before, after as afterAll, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { launch, settle, sleep, ROOT, type App } from "./obsidian.mts";
import { loadCore } from "../scripts/plugin-core.mts";
import type { MarkdownView, TFile } from "obsidian";

const __dirname = import.meta.dirname;

/**
 * Sharding: E2E_SHARD="i/n" runs only the steps of group g where (g - 1) % n == i - 1, on its own
 * Obsidian (E2E_PORT picks its debugging port), so n machines or processes split the run. Each
 * group starts from a fresh vault, so a step may only use what earlier steps of its own group made.
 * Group 0 steps run in every shard. Unset: one Obsidian runs every step, in file order.
 */
const [SHARD, SHARDS] = (process.env.E2E_SHARD || "1/1").split("/").map(Number);
const OUT = path.join(__dirname, "e2e-out", SHARDS > 1 ? `shard-${SHARD}` : "");

/** the step currently running */
let current: TestContext | null = null;
/** checks of the current step, awaited when it ends */
let pending: Promise<void>[] = [];
/** Soft assertion: reported as a named subtest of the current step; the step carries on either way. */
const check = (ok: unknown, msg: string) => {
  if (!current) throw new Error(`check outside a step: ${msg}`);
  pending.push(current.test(msg, () => { assert.ok(ok, msg); }));
};
/** One named, sequential e2e test on the shared app, in group `group` (see Sharding). */
const step = (name: string, group: number, fn: () => Promise<void>) => test(name, { skip: group > 0 && (group - 1) % SHARDS !== SHARD - 1 }, async (t) => {
  current = t; pending = [];
  try { await fn(); } finally { await Promise.all(pending); current = null; }
});

// ---- shared app: started once before the steps, stopped after ----
let obsidian: App | null = null;
let page: Page;
const errors: string[] = []; // console + page errors seen in the app
const setup: { loaded: boolean, mobile: boolean } = { loaded: false, mobile: false };
const watch = (p: Page) => {
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
};
/** Wait until the app settles after an action, at most `ms` (the fixed wait this used to be). */
const quiet = (ms: number) => settle(page, ms);
const shot = async (name: string) => { await quiet(800); await page.screenshot({ path: path.join(OUT, `${name}.png`) }); console.log("     screenshot", name); };
/** file text at vault path `f`, or null if missing */
const read = (f: string): Promise<string | null> => page.evaluate((f) => app.vault.adapter.read(f).catch(() => null), f);
const exists = (f: string): Promise<boolean> => page.evaluate((f) => !!app.vault.getAbstractFileByPath(f), f);
const plugin = "app.plugins.plugins['pks-hierarchy']";
/** today's date in the app (YYYY-MM-DD) */
let today = "";
/**
 * Dates for fixture daily notes that no other note uses: odd days back from today past the Daily
 * stream's seeded days (today − 2…40, even), skipping notes other steps made, and within the 12 months
 * Roam Backlinks keeps expanded. Fixed dates broke as the calendar moved (seeded over, or folded away).
 */
const freeDays = (n: number): Promise<string[]> => page.evaluate(([t, n]) => {
  const out: string[] = [];
  for (let k = 41; out.length < n && k < 100; k += 2) {
    const d = (window as any).moment(t).subtract(k, "days").format("YYYY-MM-DD");
    if (!app.vault.getAbstractFileByPath(`Daily/${d}.md`)) out.push(d);
  }
  return out;
}, ([today, n] as [string, number]));

before(async () => {
  if (!process.env.E2E_NO_BUILD) { // scripts/e2e-parallel.mts builds once for all shards
    const b = spawnSync(process.execPath, [path.join(ROOT, "scripts/build.mts")], { stdio: "inherit" });
    if (b.status !== 0) throw new Error("build failed");
  }
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  obsidian = await launch({ pages: path.join(__dirname, "e2e-vault"), log: path.join(OUT, "obsidian.log"), port: Number(process.env.E2E_PORT) || undefined });
  console.log("test vault:", obsidian.vault);
  page = obsidian.page;
  watch(page);
  setup.loaded = obsidian.loaded;
  // emulate the phone (reloads the window)
  const p = await obsidian.toMobile();
  setup.mobile = !!p;
  if (p) { page = p; watch(page); }
  today = await page.evaluate(() => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); });
});

afterAll(async () => {
  if (fs.existsSync(OUT)) fs.writeFileSync(path.join(OUT, "console-errors.txt"), errors.join("\n"));
  await obsidian?.stop();
});


step("Obsidian starts with the plugin at iPhone size", 0, async () => {
  check(setup.loaded, "plugin loaded");
  check(setup.mobile, "mobile emulation on");
});

step("Home page and breadcrumbs", 1, async () => {
  // Home page: breadcrumbs, children block, due soon
  await page.evaluate(() => app.workspace.openLinkText("Home", "", false));
  await quiet(1500);
  check(await page.locator(".workspace-leaf.mod-active .pks-crumbs").count() > 0, "breadcrumb bar on Home");
  check(await page.locator(".workspace-leaf.mod-active .pks-crumb-line").count() === 0, "Home shows no breadcrumb line");
  check(await page.locator(".workspace-leaf.mod-active .pks-crumbs .pks-kids .pks-chip").count() >= 4, "Home shows child chips");
  check(await page.locator(".pks-block li").count() >= 3, "pks-children lists Home's branches");
  await shot("01-home");

  // a deep page: breadcrumb chain
  await page.evaluate(() => app.workspace.openLinkText("Globex – Doe v. Globex", "", false));
  await quiet(1500);
  const crumbs = await page.locator(".workspace-leaf.mod-active .pks-crumb-line").first().innerText().catch(() => "");
  const flat = crumbs.replace(/\s+/g, " ").trim();
  check(flat === "Home › Finance › Settlements", `breadcrumb chain is ancestors only (got: ${flat})`);
  await shot("02-settlement");
});

step("Tree view and new child page", 1, async () => {
  // Tree view in the sidebar
  await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand && app.workspace.leftSplit.expand(); });
  await quiet(1500);
  check(await page.locator(".pks-tree .pks-row").count() >= 4, "Tree shows rows");
  const guides = await page.evaluate(() => {
    const act = document.querySelector(".pks-tree-list .pks-row.is-active");
    const rows = [...document.querySelectorAll(".pks-tree-list .pks-row")];
    const bad = rows.filter((r) => r.querySelectorAll(".pks-guide").length !== Number(r.dataset.depth)).length;
    return { act: act ? act.dataset.depth : null, onActive: act ? act.querySelectorAll(".pks-guide.is-path").length : -1, path: document.querySelectorAll(".pks-tree-list .pks-guide.is-path").length, bad };
  });
  check(guides.bad === 0, `every Tree row has one indent guide per level (${guides.bad} rows off)`);
  check(guides.act === "3" && guides.onActive === 1 && guides.path === 1, `only the innermost guide to the open page is highlighted (${JSON.stringify(guides)})`);
  await shot("03-tree");

  // create a child page through the plugin API (same path as the + button)
  await page.evaluate(async () => {
    const p = app.plugins.plugins["pks-hierarchy"];
    await p.createChild("Pages/Taxes.md", "2022 Tax Return");
  });
  await quiet(1500);
  const created = await page.evaluate(() => app.vault.adapter.read("Pages/2022 Tax Return.md").catch(() => ""));
  check(/parent: "\[\[Taxes\]\]"/.test(created), "new child page has parent: [[Taxes]]");
  await shot("04-new-child");
});

step("Daily stream", 2, async () => {
  // ---- Daily stream ----
  if (!(await page.locator(".pks-tree").count())) { // first step of its shard: a page and the Tree open, as after the steps before
    await page.evaluate(async () => { await app.workspace.openLinkText("Home", "", false); await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand(); });
    await quiet(1500);
  }
  const firstRows = await page.locator(".pks-tree .pks-pinned .pks-row .pks-name").evaluateAll((els) => els.map((e) => e.textContent));
  const firstTree = await page.locator(".pks-tree .pks-tree-list .pks-row .pks-name").first().textContent();
  check(JSON.stringify(firstRows) === JSON.stringify(["Today", "Daily stream", "All pages"]) && firstTree === "Home", `Tree starts with pinned Today, Daily stream, All pages rows above Home (got ${JSON.stringify(firstRows)}, then ${firstTree})`);
  check(await page.locator(".pks-tree .pks-pin.is-active").count() === 0, "pinned rows not highlighted while a page is open");
  check(today === await page.evaluate(async () => {
    const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const now = new Date();
    const t = iso(now);
    // throwaway vault only: no today file (tests create-from-template), plus 20 older days to scroll through
    const tf = app.vault.getAbstractFileByPath(`Daily/${t}.md`);
    if (tf) await app.vault.delete(tf);
    for (let i = 2; i <= 40; i += 2) {
      const d = iso(new Date(now.getTime() - i * 86400000));
      if (app.vault.getAbstractFileByPath(`Daily/${d}.md`)) continue;
      // long enough that 8 days fill more than the screen, like real days (a short page loads more at once)
      const filler = [1, 2, 3, 4, 5, 6].map((k) => `- seed line ${k}\n\t- detail ${k}\n`).join("");
      // the newest seeded day also carries a pks-due block, so an older day's blocks are checked
      const block = i === 2 ? "\n```pks-due\ndays: 30\n```\n" : "";
      await app.vault.create(`Daily/${d}.md`, `---\ntype: daily\ncreated: ${d}\n---\n\n## Journal\n- seed note for ${d}\n${filler}- [ ] seed task ${d}\n${block}`);
    }
    return t;
  }), "the day didn't change during the run");
  await quiet(800);
  await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand(); });
  await quiet(800);
  await page.evaluate(() => document.querySelector(".pks-tree .pks-stream-row").click());
  await quiet(2500);
  check(await page.locator(".pks-tree .pks-stream-row.is-active").count() === 1, "Daily stream row opens the stream and is highlighted while it is open");
  const where = await page.evaluate(() => { const l = app.workspace.getLeavesOfType("pks-stream")[0]; return l ? { main: l.getRoot() === app.workspace.rootSplit, active: app.workspace.activeLeaf === l } : null; });
  check(!!where && where.main && where.active, `"Open daily stream" opens a main-area tab (got ${JSON.stringify(where)})`);
  const days = () => page.locator(".pks-stream .pks-day").evaluateAll((els) => els.map((e) => e.dataset.date));
  let shown = await days();
  check(shown[0] === today, `stream starts with today (${shown[0]})`);
  check(shown.length >= 2 && shown.every((d, i) => !i || d < shown[i - 1]), `older days follow, newest first (${shown.length} days)`);
  check(shown.length === 8, `first load is today + 7 days (got ${shown.length})`);
  const title = await page.locator(".pks-day.is-today .pks-day-title").innerText();
  check(/^[A-Z][a-z]+day, [A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(title), `date header like "Friday, Dec 12, 2026" (got ${title})`);
  check(await page.locator(".pks-day.is-today .pks-day-badge").count() === 1, "today has a Today badge");
  check(await page.locator(".pks-day.is-today .pks-day-empty").count() === 1, "today shows even without a file");
  const twoDaysAgo = await page.evaluate(() => { const d = new Date(Date.now() - 2 * 86400000); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); });
  check(await page.locator(`.pks-day[data-date="${twoDaysAgo}"] .pks-block`).count() >= 1, `older day renders its pks-due block (${twoDaysAgo})`);
  await shot("05-stream-top");

  // lazy load
  const loadMore = async () => {
    await page.evaluate(() => { const el = document.querySelector(".pks-stream"); el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
    await quiet(1500);
  };
  await loadMore();
  const after = await days();
  check(after.length > shown.length, `scrolling near the bottom loads more days (${shown.length} -> ${after.length})`);
  check(after.every((d, i) => !i || d < after[i - 1]), "still newest first after loading more");
  await shot("06-stream-scrolled");

  // tick a task inside a rendered day
  const seedDay = after[after.length - 1];
  await page.locator(`.pks-day[data-date="${seedDay}"] .pks-day-md input.task-list-item-checkbox`).first().click();
  await quiet(1000);
  const seedTxt = await page.evaluate((d) => app.vault.adapter.read(`Daily/${d}.md`), seedDay);
  check(/- \[x\] seed task/.test(seedTxt), "ticking a checkbox in the stream saves [x] to that day's file");

  // edit today inline: file is created from Templates/Daily.md on first edit
  await page.evaluate(() => { document.querySelector(".pks-stream").scrollTop = 0; });
  await quiet(500);
  await page.locator(".pks-day.is-today .pks-day-body").click();
  await quiet(500);
  check(await page.evaluate(() => document.activeElement && document.activeElement.matches(".pks-day.is-today textarea.pks-day-editor")), "tapping today opens an inline editor with focus");
  await page.keyboard.type("typed in the stream by e2e");
  await quiet(1200);
  const todayTxt = await page.evaluate((t) => app.vault.adapter.read(`Daily/${t}.md`).catch(() => ""), today);
  check(todayTxt.includes("- typed in the stream by e2e"), "typing into today saves to Daily/<today>.md (in the Journal bullet)");
  check(/type: daily/.test(todayTxt) && /## Filed by Claude/.test(todayTxt) && /```pks-due/.test(todayTxt) && todayTxt.includes(`created: ${today}`), "new today note comes from Templates/Daily.md with the date filled in");
  await shot("07-stream-editing-today");
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await quiet(1200);
  check(await page.locator(".pks-day.is-today .pks-day-md").innerText().then((t) => t.includes("typed in the stream by e2e")), "leaving the editor shows today rendered again");
  check(await page.locator(".pks-day.is-today .pks-block").count() >= 2, "today renders its pks-tasks and pks-due blocks");
  await shot("08-stream-today-rendered");

  // edit an older day inline
  const older = after[1];
  await page.locator(`.pks-day[data-date="${older}"] .pks-day-md h2`).first().click();
  await quiet(400);
  await page.keyboard.type("\n- older day edit");
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await quiet(1200);
  const olderTxt = await page.evaluate((d) => app.vault.adapter.read(`Daily/${d}.md`), older);
  check(olderTxt.includes("- older day edit") && /^---\ntype: daily/.test(olderTxt), `older day (${older}) is editable inline and keeps its frontmatter`);

  // tap a date header -> opens that note; Back returns to the stream at the same scroll
  await page.evaluate(() => { const el = document.querySelector(".pks-stream"); el.scrollTop = 600; });
  await quiet(500);
  const y0 = await page.evaluate(() => document.querySelector(".pks-stream").scrollTop);
  const target = await page.evaluate(() => { const el = document.querySelector(".pks-stream"); const top = el.getBoundingClientRect().top;
    const t = [...document.querySelectorAll(".pks-day")].find((d) => d.querySelector(".pks-day-title").getBoundingClientRect().top > top + 10); return t && t.dataset.date; });
  // a tap that doesn't scroll first (Playwright's click() scrolls the target into view)
  await page.evaluate((t) => document.querySelector(`.pks-day[data-date="${t}"] .pks-day-title`).click(), target);
  await quiet(1500);
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path), `tapping a date opens that day's note (${target})`);
  check(await page.evaluate((t) => app.workspace.getActiveFile()?.path === `Daily/${t}.md`, target), "…the right file");
  await shot("09-stream-opened-day");
  await page.evaluate(() => app.commands.executeCommandById("app:go-back"));
  await quiet(2000);
  const back = await page.evaluate(() => ({ type: app.workspace.activeLeaf.view.getViewType(), y: document.querySelector(".pks-stream")?.scrollTop }));
  check(back.type === "pks-stream" && Math.abs(back.y - y0) < 60, `Back returns to the stream at the same place (y ${y0} -> ${back.y})`);
  await shot("10-stream-back");
});

step("Today row", 2, async () => {
  // ---- Today row: opens today's note itself in the editor ----
  await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand(); });
  await quiet(800);
  await page.evaluate(() => document.querySelector(".pks-tree .pks-today-row").click());
  await quiet(2000);
  const todayOpen = await page.evaluate(() => { const v = (app.workspace.getMostRecentLeaf(app.workspace.rootSplit).view as MarkdownView); return { type: v.getViewType(), path: v.file && v.file.path }; });
  check(todayOpen.type === "markdown" && todayOpen.path === `Daily/${today}.md`, `Today row opens Daily/<today>.md in the editor (got ${JSON.stringify(todayOpen)})`);
  check(await page.locator(".pks-tree .pks-today-row.is-active").count() === 1 && await page.locator(".pks-tree .pks-stream-row.is-active").count() === 0, "Today row is highlighted while today's note is open");
  await page.evaluate(() => { app.workspace.leftSplit.expand(); window.__pksTheme = document.body.className.match(/theme-\w+/g) || []; document.body.classList.remove("theme-light"); document.body.classList.add("theme-dark"); });
  await shot("10b-tree-pinned-dark");
  await page.evaluate(() => { app.workspace.leftSplit.collapse(); document.body.classList.remove("theme-dark"); document.body.classList.add(...window.__pksTheme); });
  await shot("10c-today-note-dark-off");
  // fresh day: the Today row creates the note from the template
  await page.evaluate(async (t) => { const f = app.vault.getAbstractFileByPath(`Daily/${t}.md`); if (f) await app.vault.delete(f); await app.plugins.plugins["pks-hierarchy"].openToday(); }, today);
  await quiet(1200);
  const fresh = await page.evaluate((t) => app.vault.adapter.read(`Daily/${t}.md`).catch(() => ""), today);
  check(/## Journal/.test(fresh), "Today creates a missing daily note from Templates/Daily.md");
});

step("Empty days are deleted, like Roam", 2, async () => {
  const r = await page.evaluate(async (t) => {
    const p = app.plugins.plugins["pks-hierarchy"];
    const tpl = await p.templateText(await p.dailyConfig());
    const iso = (n: number) => (window as any).moment(t).subtract(n, "days").format("YYYY-MM-DD");
    const [empty, written] = [iso(101), iso(103)]; // days nothing else uses (the vault's real notes stay)
    const at = (d: string) => app.vault.getAbstractFileByPath(`Daily/${d}.md`);
    await app.vault.create(`Daily/${empty}.md`, p.newDayText(empty, tpl));
    await app.vault.create(`Daily/${written}.md`, p.newDayText(written, tpl).replace("## Journal\n- ", "## Journal\n- wrote this"));
    // today: untouched and open in the editor
    const tf = at(t);
    if (tf) await app.vault.delete(tf);
    await p.openToday();
    const timed = await p.cleanEmptyDays(); // the startup/hourly run
    const has = { empty: !!at(empty), written: !!at(written), today: !!at(t) };
    await p.onHide();                       // leaving the app
    const hidden = !!at(t);
    await p.onShow();                       // coming back
    await new Promise((res) => setTimeout(res, 500));
    const v = (app.workspace.getMostRecentLeaf(app.workspace.rootSplit).view as MarkdownView);
    return { timed, has, hidden, back: !!at(t), openPath: v.file && v.file.path, emptyPath: `Daily/${empty}.md` };
  }, today);
  check(!r.has.empty && r.timed.includes(r.emptyPath), `an untouched past day is deleted (removed ${JSON.stringify(r.timed)})`);
  check(r.has.written, "a past day with writing is kept");
  const ver = await page.evaluate(() => ({ shown: document.querySelector(".pks-tree .pks-tree-toolbar .pks-version")?.textContent, want: "v" + app.plugins.plugins["pks-hierarchy"].manifest.version }));
  check(ver.shown === ver.want, `Tree toolbar shows the plugin version (got ${ver.shown})`);
  check(r.has.today, "today is kept while the app is in use");
  check(!r.hidden, "an untouched today is deleted when the app is hidden (before the phone commits)");
  check(r.back && r.openPath === `Daily/${today}.md`, `coming back reopens today in its tab (got ${r.openPath})`);
  // today with writing survives hiding
  const kept = await page.evaluate(async (t) => {
    const p = app.plugins.plugins["pks-hierarchy"];
    const f = (app.vault.getAbstractFileByPath(`Daily/${t}.md`) as TFile);
    await app.vault.process(f, (s) => s.replace("## Journal\n- ", "## Journal\n- did a thing"));
    await p.onHide(); await p.onShow();
    return !!app.vault.getAbstractFileByPath(`Daily/${t}.md`);
  }, today);
  check(kept, "a today with writing is kept when the app is hidden");
  // real visibilitychange events: leave, come back, leave again quickly (the phone's open-quit-open-quit)
  const flip = await page.evaluate(async (t) => {
    const p = app.plugins.plugins["pks-hierarchy"];
    const at = () => !!app.vault.getAbstractFileByPath(`Daily/${t}.md`);
    const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
    let state = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    const set = async (s: string) => { state = s; document.dispatchEvent(new Event("visibilitychange")); await p.dayOps; };
    const f = (app.vault.getAbstractFileByPath(`Daily/${t}.md`) as TFile);
    await app.vault.modify(f, p.newDayText(t, await p.templateText(await p.dailyConfig()))); // untouched again, still open
    await set("hidden"); const a = at();
    await set("visible"); await wait(500); await set("hidden"); const b = at();
    await set("visible"); await wait(3500); await p.dayOps; const c = at();
    delete ((document as any)).visibilityState;
    return { a, b, c };
  }, today);
  check(!flip.a, "leaving deletes an untouched today (visibilitychange)");
  check(!flip.b, "a quick come-back-and-leave doesn't recreate it before the next commit");
  check(flip.c, "staying back a few seconds reopens today");
  // the fast path: the delete starts inside the visibilitychange handler, before anything awaits
  const fast = await page.evaluate(async (t) => {
    const p = app.plugins.plugins["pks-hierarchy"];
    await p.refreshTodayState();
    const before = p.todayState && p.todayState.untouched;
    const started = p.hideToday();
    await new Promise((res) => setTimeout(res, 300));
    const gone = !app.vault.getAbstractFileByPath(`Daily/${t}.md`);
    await p.onShow();
    // unsaved typing in the open editor keeps it
    const v = (app.workspace.getMostRecentLeaf(app.workspace.rootSplit).view as MarkdownView);
    await p.refreshTodayState();
    v.editor.setValue(v.editor.getValue().replace("## Journal\n- ", "## Journal\n- typing"));
    const keptTyping = !p.hideToday();
    return { before, started, gone, keptTyping };
  }, today);
  check(fast.before && fast.started && fast.gone, `hideToday deletes an untouched today with no await first (${JSON.stringify(fast)})`);
  check(fast.keptTyping, "hideToday keeps today when the open editor has unsaved typing");
  // today opened moments before leaving (the phone's "open daily note" Shortcut, Obsidian's own
  // Daily notes plugin): the refresh from its create event hasn't landed when the app is hidden
  const late = await page.evaluate(async (t) => {
    const p = app.plugins.plugins["pks-hierarchy"];
    const path = `Daily/${t}.md`;
    const old = app.vault.getAbstractFileByPath(path);
    if (old) await app.vault.delete(old);
    await p.refreshTodayState(); // settled: no file
    const filled = p.todayState.filled;
    const f = await app.vault.create(path, filled); // made by something else, not createDaily
    await app.workspace.getLeaf(false).openFile(f);
    p.todayState = { ...p.todayState, exists: false, untouched: false }; // what it still says while
    p.todayGen = p.todaySettled + 1; //                                     the refresh is in flight
    const started = p.hideToday();
    await new Promise((res) => setTimeout(res, 300));
    const gone = !app.vault.getAbstractFileByPath(path);
    // the same, with no editor showing it: nothing synchronous to judge by, so it is left to onHide
    const g = app.vault.getAbstractFileByPath(path) || await app.vault.create(path, filled); // still there if the fast path missed it
    app.workspace.getLeavesOfType("markdown").forEach((l) => { if ((l.view as MarkdownView).file?.path === path) l.detach(); });
    p.todayState = { ...p.todayState, exists: false, untouched: false };
    p.todayGen = p.todaySettled + 1;
    const leftClosed = !p.hideToday() && !!app.vault.getAbstractFileByPath(path);
    await app.vault.delete(g);
    // createDaily records the note it wrote at once, so no refresh is needed before a hide
    await p.createDaily(t);
    const s = p.todayState;
    const recorded = !!s && s.exists && s.untouched && p.todaySettled === p.todayGen;
    await p.onShow();
    await p.refreshTodayState();
    return { started, gone, leftClosed, recorded };
  }, today);
  check(late.started && late.gone, `hideToday deletes a today opened just before leaving, before its state is read (${JSON.stringify(late)})`);
  check(late.leftClosed, "hideToday leaves an unread, unopened today to onHide");
  check(late.recorded, "createDaily records today's state without waiting for a refresh");
});

step("Name collisions", 3, async () => {
  // ---- Name collisions (New child / + and the new-page wizard) ----
  await page.evaluate(async () => {
    await app.vault.create("Pages/Mercury.md", `---\ntype: company\nparent: "[[Companies]]"\ncreated: 2026-12-01\n---\n\nBank.\n`);
    await app.vault.create("Pages/Mercury notes.md", `---\ntype: note\nparent: "[[Finance]]"\ncreated: 2026-12-01\n---\n\nChecking account at [[Mercury]].\n`);
  });
  await quiet(1500);
  const modal = page.locator(".modal .pks-collision");

  // same thing -> opens the existing page and adds the new parent
  await page.evaluate((js) => eval(js).createChild("Pages/Finance.md", "mercury"), plugin);
  await quiet(800);
  const q = await modal.locator(".pks-collision-q").innerText().catch(() => "");
  check(q === "“mercury” already exists (type: company, under Companies). Same thing, or something different?", `collision prompt asks same/different (got: ${q})`);
  check(!(await exists("Pages/mercury.md")), "nothing created before answering");
  await shot("11-collision-prompt");
  await modal.locator("button.pks-same").click();
  await quiet(1200);
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path) === "Pages/Mercury.md", "Same → opens the existing Mercury");
  check(/\[\[Finance\]\]/.test(await read("Pages/Mercury.md")), "…and adds Finance as another parent");
  check((await page.evaluate(() => app.vault.getMarkdownFiles().filter((f) => /^mercury$/i.test(f.basename)).length)) === 1, "…and no duplicate page");

  // something different -> qualified new page + existing page renamed, links kept
  await page.evaluate((js) => eval(js).createChild("Pages/Home.md", "Mercury"), plugin);
  await quiet(800);
  await modal.locator("button.pks-different").click();
  await quiet(500);
  const suggested = await modal.locator("input.pks-new-name").inputValue();
  check(/^Mercury \(.+\)$/.test(suggested), `Different suggests a qualified name (got: ${suggested})`);
  check(await modal.locator("input.pks-rename").inputValue() === "Mercury (company)", "…and offers to qualify the existing page as Mercury (company)");
  await modal.locator("input.pks-new-name").fill("Mercury (company)");
  await quiet(300);
  check((await modal.locator(".pks-error").innerText()).length > 0 && await modal.locator("button.pks-create").isDisabled(), "a name that would still clash is refused");
  await modal.locator("input.pks-new-name").fill("Mercury (planet)");
  await quiet(300);
  await shot("12-collision-different");
  await modal.locator("button.pks-create").click();
  await quiet(2500);
  const planet = await read("Pages/Mercury (planet).md");
  const bank = await read("Pages/Mercury (company).md");
  check(!!planet && /parent: "\[\[Home\]\]"/.test(planet) && /aliases: \[Mercury\]/.test(planet), "Different → creates Mercury (planet) under Home with alias Mercury");
  check(!!bank && /aliases:\s*\n\s*- Mercury/.test(bank) && !(await exists("Pages/Mercury.md")), "…renames the existing page to Mercury (company) with alias Mercury");
  // Obsidian rewrites links after the rename, in the background: slower on a CI runner, so wait up to 15 s
  for (let i = 0; i < 60 && !(await read("Pages/Mercury notes.md")).includes("[[Mercury (company)|Mercury]]"); i++) await sleep(250);
  const notes = await read("Pages/Mercury notes.md");
  check(notes.includes("[[Mercury (company)|Mercury]]"), `…and links to it now read [[Mercury (company)|Mercury]] (got ${JSON.stringify((notes.match(/\[\[Mercury[^\]]*\]\]/g) || []).join(" "))})`);
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path) === "Pages/Mercury (planet).md", "…and opens the new page");
  await shot("13-collision-created");
  const clashes = await page.evaluate(() => { const p = app.plugins.plugins["pks-hierarchy"]; return p.collisionError("x", "x-unique", []); });
  check(clashes === null, `vault has no name/alias clashes afterwards (${clashes})`);

  // plain name now matches both siblings by alias
  await page.evaluate((js) => eval(js).createChild("Pages/Home.md", "Mercury"), plugin);
  await quiet(800);
  check(await modal.locator("button.pks-same").count() === 2, "typing plain Mercury again offers both qualified pages");
  await shot("14-collision-two-matches");
  await page.keyboard.press("Escape");
  await quiet(400);

  // wizard: an empty page made from a [[link]] whose name is another page's alias
  await page.evaluate(async () => {
    const f = (app.vault.getAbstractFileByPath("Pages/Mercury (planet).md") as TFile);
    await app.fileManager.processFrontMatter(f, (fm) => { fm.aliases = ["Mercury", "Quicksilver"]; });
    await app.vault.create("Pages/Element notes.md", `---\ntype: note\nparent: "[[Home]]"\ncreated: 2026-12-01\n---\n\nSee [[Quicksilver]].\n`);
    await app.vault.create("Pages/Quicksilver.md", "");
  });
  await quiet(1500);
  await page.evaluate(() => { const p = app.plugins.plugins["pks-hierarchy"]; p.finishWizard(app.vault.getAbstractFileByPath("Pages/Quicksilver.md"), null, "note"); });
  await quiet(800);
  check(await modal.count() === 1, "wizard asks same/different when the name is an existing alias");
  await modal.locator("button.pks-same").click();
  await quiet(1500);
  check(!(await exists("Pages/Quicksilver.md")), "wizard Same → drops the empty duplicate");
  check((await read("Pages/Element notes.md")).includes("[[Mercury (planet)|Quicksilver]]"), "…and points its link at Mercury (planet)");
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path) === "Pages/Mercury (planet).md", "…and opens Mercury (planet)");
});

step("Linked references", 4, async () => {
  // ---- Linked references: Roam Backlinks plugin + our parent: filter ----
  const [lunchDay, ideasDay] = await freeDays(2);
  await page.evaluate(async ([a, b]) => {
    if (!app.plugins.enabledPlugins.has("roam-backlinks")) await app.plugins.enablePluginAndSave("roam-backlinks");
    await app.vault.create(`Daily/${a}.md`, `---\ntype: daily\ncreated: ${a}\n---\n\n## Journal\n- Lunch with [[Sam Rivera]]\n\t- he is moving to Denver\n\t- owes me $40\n- [[Ideas]]: build a shed\n\t- with a loft\n`);
    await app.vault.create(`Daily/${b}.md`, `---\ntype: daily\ncreated: ${b}\n---\n\n## Journal\n- [[Ideas]] for e2e\n\t- learn a faster keyboard\n`);
  }, [lunchDay, ideasDay]);
  await quiet(2000);
  check(await page.evaluate(() => !!app.plugins.plugins["roam-backlinks"]), "Roam Backlinks plugin loaded");
  const bl = page.locator(".workspace-leaf.mod-active .embedded-backlinks");
  const toEnd = () => page.evaluate(() => { const s = document.querySelector(".workspace-leaf.mod-active .cm-scroller, .workspace-leaf.mod-active .markdown-preview-view"); if (s) s.scrollTop = s.scrollHeight; });
  const visibleMatches = () => bl.evaluate((e) => (Array.from(e.querySelectorAll(".search-result-file-match")) as HTMLElement[]).filter((m) => m.offsetParent).map((m) => m.innerText.trim()));
  await page.evaluate(() => app.workspace.openLinkText("Sam Rivera", "", false));
  await quiet(3000); await toEnd(); await quiet(1000);
  let vis = await visibleMatches();
  check(vis.some((t) => /moving to Denver/.test(t)), "Sam Rivera shows the daily-note bullet with its children");
  check(!vis.some((t) => /^parent/.test(t)), `parent: lines are hidden (visible: ${vis.map((t) => t.slice(0, 30)).join(" | ")})`);
  // non-vacuous: the Spare key page's `parent: [[Sam Rivera]]` match must be in the panel, and hidden
  check(await bl.evaluate((e) => Array.from(e.querySelectorAll(".search-result-file-match.pks-hidden")).some((m) => /^\s*parent/.test(m.textContent || ""))), "the parent: match is in the panel and hidden by pks-hierarchy (catches Roam Backlinks markup changes)");
  await shot("15-backlinks-person");
  await bl.locator(".search-result-file-match").filter({ hasText: "moving to Denver" }).first().click();
  await quiet(1000);
  const ta = page.locator(".bd-edit-input").first();
  check(await ta.count() === 1, "tapping a reference opens an in-place editor");
  await shot("16-backlinks-editing");
  if (await ta.count()) {
    await ta.evaluate((e: HTMLTextAreaElement) => { e.focus(); e.setSelectionRange(e.value.length, e.value.length); });
    await page.keyboard.type("\n\t- back in March");
    await page.locator(".bd-edit button").filter({ hasText: /^Save$/ }).first().click();
    await quiet(1500);
    check((await read(`Daily/${lunchDay}.md`)).includes("\t- owes me $40\n\t- back in March"), "in-place edit saved into the daily note, nested correctly");
  }
  await page.evaluate(() => app.workspace.openLinkText("People", "", false));
  await quiet(3000); await toEnd(); await quiet(1000);
  vis = await visibleMatches();
  check(vis.length === 0, `People: children via parent: aren't repeated as mentions (visible: ${vis.join(" | ")})`);
  check(await bl.evaluate((e) => (Array.from(e.querySelectorAll(".bd-heads")) as HTMLElement[]).every((h) => !h.offsetParent)), "People: no empty section header left");
  await page.evaluate(() => app.workspace.openLinkText("Ideas", "", false));
  await quiet(3000); await toEnd(); await quiet(1000);
  const it = await bl.innerText();
  check(/build a shed/.test(it) && /keyboard/.test(it), "Ideas lists the ideas bullets from both daily notes");
  await shot("16b-backlinks-ideas");

  // Roam Backlinks wraps the result list's changed(), a debounce whose cancel() Obsidian calls when it
  // stops a running backlink search (opening another page does that: loadFile → recomputeBacklink).
  // With Roam Backlinks 1.3.1 that threw "this.changed.cancel is not a function" in loadFile and left
  // "Failed to open" (CI, 2026-12-21). Stopped in the same task the search started in, so it is still
  // running: opening a page instead awaits a file read, and a small vault's search is done by then.
  const mid = await page.evaluate(() => {
    const view: any = app.workspace.getMostRecentLeaf()?.view, bx = view?.backlinks, dom = bx?.backlinkDom;
    const hooked = !!dom?.__bdHooked;
    bx.recomputeBacklink(view.file);
    const running = !!bx.backlinkQueue?.runnable?.isRunning();
    let threw = "";
    try { bx.stopBacklinkSearch(); } catch (e: any) { threw = String(e?.message ?? e); }
    return { hooked, running, threw, loading: dom.el.classList.contains("is-loading") };
  });
  check(mid.hooked && mid.running, `a backlink search hooked by Roam Backlinks is running (${JSON.stringify({ hooked: mid.hooked, running: mid.running })})`);
  check(mid.threw === "" && !mid.loading, `stopping it mid-search, as opening another page does, doesn't throw (${JSON.stringify({ threw: mid.threw, loading: mid.loading })})`);
});

step("Synthesis panel", 4, async () => {
  // an agent's synthesis file for Sam Rivera, written from every note that links to the page now
  const inputs: string[] = await page.evaluate((js) => { const p = eval(js); return p.linkingNotes(app.vault.getAbstractFileByPath("Pages/Sam Rivera.md")); }, plugin);
  check(inputs.length >= 2, `linkingNotes finds the notes that link to the page (${inputs.join(", ")})`);
  // with each note's fingerprint, as scripts/synthesis-inputs.mts writes them
  const core = loadCore(ROOT, path.join(ROOT, "dist/main.js"));
  for (let i = 0; i < inputs.length; i++) inputs[i] += "#" + core.synthesisFingerprint((await read(inputs[i])) ?? "", "Sam Rivera");
  await page.evaluate(async (inputs) => {
    const a = app.vault.adapter;
    if (!(await a.exists(".synthesis"))) await a.mkdir(".synthesis");
    await a.write(".synthesis/Sam Rivera.md", `---\nupdated: 2026-01-02T03:04:00Z\ninputs:\n${inputs.map((i) => `  - "${i}"`).join("\n")}\n---\n\n## Summary\nSam is moving to Denver and works with [[Globex]].\n\n## Gaps\n- When he moves.\n`);
  }, inputs);
  await page.evaluate(() => app.workspace.openLinkText("Sam Rivera", "", false));
  await quiet(2000);
  const box = page.locator(".workspace-leaf.mod-active .pks-synthesis:visible");
  check(await box.count() === 1, "the page shows its synthesis");
  check(/Synthesis/.test(await box.first().innerText()) && /moving to Denver/.test(await box.first().innerText()), "…with title and rendered text");
  check(await box.first().locator(".pks-synthesis-stale").count() === 0, "…not marked out of date while its inputs match");
  const where = await page.evaluate(() => { const b = document.querySelector(".workspace-leaf.mod-active .pks-synthesis"); return { inEditor: !!b?.closest(".cm-content"), beforeRefs: !!b?.nextElementSibling?.matches(".embedded-backlinks"), refs: !!b?.parentElement?.querySelector(":scope > .embedded-backlinks") }; });
  check(!where.inEditor, "it is outside the editable text (read-only)");
  check(!where.refs || where.beforeRefs, `it sits right above linked references (${JSON.stringify(where)})`);
  await page.evaluate(() => { const s = document.querySelector(".workspace-leaf.mod-active .cm-scroller, .workspace-leaf.mod-active .markdown-preview-view"); const b = document.querySelector(".workspace-leaf.mod-active .pks-synthesis"); if (s && b) s.scrollTop = (b as HTMLElement).offsetTop - 80; });
  await shot("26-synthesis");
  // editing a linked bullet in a note it was written from marks it out of date…
  const listed = inputs.map((i) => i.replace(/#[0-9a-f]{8}$/, "")).find((p) => p.startsWith("Pages/"))!;
  const before = (await read(listed))!;
  await page.evaluate(async (p) => { const f = app.vault.getAbstractFileByPath(p); await app.vault.process((f as any), (t) => t.replace(/^(?![a-z_]+:)(.*\[\[Sam Rivera\]\].*)$/m, "$1 (edited)")); }, listed);
  await quiet(2500);
  check(/1 note changed since/.test(await box.first().innerText()), `editing a linked bullet in ${listed} marks it out of date`);
  // …and an edit elsewhere in that note doesn't
  await page.evaluate(async ([p, t]) => { const f = app.vault.getAbstractFileByPath(p); await app.vault.modify((f as any), t + "\nUnrelated line.\n"); }, [listed, before]);
  await quiet(2500);
  check(await box.first().locator(".pks-synthesis-stale").count() === 0, "an edit elsewhere in the note leaves it current");
  await page.evaluate(async ([p, t]) => { const f = app.vault.getAbstractFileByPath(p); await app.vault.modify((f as any), t); }, [listed, before]);
  // a new note linking to the page marks the synthesis out of date
  await page.evaluate(async () => { await app.vault.create("Pages/Sam Rivera – Bike.md", "---\ntype: note\nparent: \"[[Sam Rivera]]\"\ncreated: 2026-01-03\n---\n\n- [[Sam Rivera]] lent me his bike\n"); });
  await quiet(2500);
  check(/1 note changed since/.test(await box.first().innerText()), "a new note linking to the page marks it out of date");
  // tapping its title folds it
  await box.first().locator(".pks-synthesis-head").click();
  check(await page.locator(".workspace-leaf.mod-active .pks-synthesis.is-folded .pks-synthesis-body:visible").count() === 0, "tapping the title folds it");
  await box.first().locator(".pks-synthesis-head").click();
  // a link in it opens the page
  await box.first().locator("a.internal-link", { hasText: "Globex" }).click();
  await quiet(1000);
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path) === "Pages/Globex.md", "a link in the synthesis opens its page");
  check(await page.locator(".workspace-leaf.mod-active .pks-synthesis").count() === 0, "a page without a synthesis file shows none");
  // renaming a page takes its synthesis file along
  const moved = await page.evaluate(async () => {
    const a = app.vault.adapter;
    const f = await app.vault.create("Pages/Initech.md", "---\ntype: company\nparent: \"[[Companies]]\"\ncreated: 2026-01-03\n---\n");
    await a.write(".synthesis/Initech.md", "---\nupdated: 2026-01-03\ninputs:\n---\nA company.\n");
    await app.fileManager.renameFile(f, "Pages/Initech (software).md");
    await new Promise((r) => setTimeout(r, 1000));
    const r = { old: await a.exists(".synthesis/Initech.md"), now: await a.exists(".synthesis/Initech (software).md") };
    await app.vault.delete(app.vault.getAbstractFileByPath("Pages/Initech (software).md")!);
    await app.vault.delete(app.vault.getAbstractFileByPath("Pages/Sam Rivera – Bike.md")!);
    return r;
  });
  check(!moved.old && moved.now, "renaming a page moves its synthesis file");
});

step("Shortcuts and All pages", 3, async () => {
  // ---- Shortcuts (starred pages) + All pages ---- (dark theme, as on the owner's phone)
  await page.evaluate(() => { app.changeTheme("obsidian"); });
  const star = (sel) => page.locator(sel).first();
  await page.evaluate(() => app.workspace.openLinkText("Taxes", "", false));
  await quiet(1500);
  const pageStar = ".workspace-leaf.mod-active .pks-crumbs .pks-page-star";
  check(await page.locator(pageStar).count() >= 1, "page has a star next to its breadcrumbs");
  const box = await star(pageStar).boundingBox();
  check(!!box && box.width >= 36 && box.height >= 36, `star is a comfortable tap target (${box && Math.round(box.width)}x${box && Math.round(box.height)})`);
  check(!(await star(pageStar).evaluate((e) => e.classList.contains("is-starred"))), "star starts empty");
  await shot("17-star-off");
  await star(pageStar).click();
  await quiet(1500);
  check(/^starred: true$/m.test(await read("Pages/Taxes.md")), "tapping the star writes starred: true into the page");
  check(await star(pageStar).evaluate((e) => e.classList.contains("is-starred") && getComputedStyle(e.querySelector("svg")).fill !== "none"), "star turns filled (yellow)");
  await shot("18-star-on");
  await page.evaluate(async () => {
    const f = (app.vault.getAbstractFileByPath("Pages/Finance.md") as TFile);
    await app.fileManager.processFrontMatter(f, (fm) => { fm.starred = true; });
  });
  await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand && app.workspace.leftSplit.expand(); });
  await quiet(1500);
  const top = await page.evaluate(() => {
    const tree = document.querySelector(".pks-tree");
    const order = [...tree.children].map((c) => c.className.split(" ")[0]);
    return { order, shortcuts: [...tree.querySelectorAll(".pks-shortcut .pks-name")].map((e) => e.textContent), all: !!tree.querySelector(".pks-pinned .pks-all-pages-link") };
  });
  check(top.all, "Tree has a pinned All pages row");
  check(JSON.stringify(top.shortcuts) === JSON.stringify(["Finance", "Taxes"]), `Shortcuts list the starred pages A–Z (got ${top.shortcuts.join(", ")})`);
  check(top.order.indexOf("pks-pinned") < top.order.indexOf("pks-shortcuts") && top.order.indexOf("pks-shortcuts") < top.order.indexOf("pks-tree-list"), `top area order: pinned, Shortcuts, then the tree (${top.order.join(" ")})`);
  await shot("19-tree-shortcuts");
  // rename keeps the star (it lives in the page's frontmatter)
  await page.evaluate(async () => { await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Pages/Taxes.md"), "Pages/Tax returns.md"); });
  await quiet(1500);
  check((await page.locator(".pks-tree .pks-shortcut .pks-name").allInnerTexts()).includes("Tax returns"), "a renamed page stays in Shortcuts under its new name");
  // un-star straight from the Shortcuts row
  await page.locator('.pks-tree .pks-shortcut[data-path="Pages/Finance.md"] .pks-row-star').click();
  await quiet(1500);
  check(!/starred/.test(await read("Pages/Finance.md")), "tapping the yellow star on a Shortcut row un-stars it");
  check(!(await page.locator(".pks-tree .pks-shortcut .pks-name").allInnerTexts()).includes("Finance"), "…and it leaves Shortcuts");

  // All pages: every page, newest edit first, filter, Unfiled
  await page.evaluate(async () => {
    await app.vault.create("Pages/Loose thought.md", "---\ntype: note\ncreated: 2026-12-13\n---\n\nNo parent yet.\n");
  });
  await quiet(1200);
  await page.locator(".pks-tree .pks-all-pages-link").click();
  await quiet(1500);
  const allLeaf = await page.evaluate(() => { const l = app.workspace.getLeavesOfType("pks-all-pages")[0]; return l ? { main: l.getRoot() === app.workspace.rootSplit, active: app.workspace.activeLeaf === l } : null; });
  check(!!allLeaf && allLeaf.main && allLeaf.active, `All pages opens as a main-area tab (${JSON.stringify(allLeaf)})`);
  const allRows = () => page.locator(".pks-all .pks-all-row .pks-all-name").allInnerTexts();
  const pageCount = await page.evaluate(() => app.plugins.plugins["pks-hierarchy"].pages().length);
  let names = await allRows();
  check(names.length === pageCount, `All pages lists every page (${names.length}/${pageCount})`);
  check(names[0] === "Loose thought", `newest edit first (top: ${names[0]})`);
  check(await page.locator('.pks-all-row[data-path="Pages/Loose thought.md"] .pks-all-unfiled').count() === 1, "a page with no parent is marked Unfiled");
  await shot("20-all-pages");
  await page.locator(".pks-all .pks-chip-unfiled").click();
  await quiet(500);
  names = await allRows();
  check(names.length >= 1 && names.includes("Loose thought") && !names.includes("Home"), `Unfiled chip shows only parentless pages (${names.join(", ")})`);
  await page.locator(".pks-all .pks-chip-all").click();
  await page.locator(".pks-all .pks-all-filter").fill("mrcy plnt"); // fuzzy: letters in order, any gaps
  await quiet(500);
  names = await allRows();
  const marks = await page.locator(".pks-all .pks-all-row .pks-all-name .suggestion-highlight").count();
  check(names[0] === "Mercury (planet)" && marks > 0, `fuzzy filter puts the best match first and highlights the letters (${names.join(", ")}; ${marks} marks)`);
  await page.locator(".pks-all .pks-all-filter").fill("merc");
  await quiet(500);
  names = await allRows();
  check(names.length >= 2 && names.every((n) => /mercury/i.test(n)), `filter matches names and aliases (${names.join(", ")})`);
  await shot("21-all-pages-filter");
  await page.locator('.pks-all-row[data-path="Pages/Mercury (planet).md"] .pks-all-star').click();
  await quiet(1500);
  check(/^starred: true$/m.test(await read("Pages/Mercury (planet).md")), "starring from All pages works too");
  await page.locator('.pks-all-row[data-path="Pages/Mercury (planet).md"] .pks-all-main').click();
  await quiet(1500);
  check(await page.evaluate(() => app.workspace.getActiveFile()?.path) === "Pages/Mercury (planet).md", "tapping a row opens the page");
  await page.evaluate(() => app.commands.executeCommandById("app:go-back"));
  await quiet(1500);
  check(await page.evaluate(() => app.workspace.activeLeaf.view.getViewType() === "pks-all-pages" && document.querySelector(".pks-all-filter").value === "merc"), "Back returns to All pages with the filter kept");
});

step("Tasks block: edit a task in place", 1, async () => {
  // ---- pks-tasks: tap a task's text to edit it in place (writes back to the source note) ----
  await page.evaluate(async () => { app.workspace.leftSplit.collapse(); await app.plugins.plugins["pks-hierarchy"].openToday(); });
  await quiet(2000);
  await page.evaluate(() => { const v = (app.workspace.activeLeaf.view as MarkdownView); if (v.getMode && v.getMode() !== "source") v.setState({ ...v.getState(), mode: "source", source: false }, { history: false }); window.__pksTheme2 = document.body.className.match(/theme-\w+/g) || []; document.body.classList.remove("theme-light"); document.body.classList.add("theme-dark"); });
  await quiet(1500);
  // own fixture note, so the step doesn't depend on which of the vault's real tasks are still open
  const [taskDay] = await freeDays(1);
  const srcPath = `Daily/${taskDay}.md`;
  await page.evaluate(async ([f, d]) => { await app.vault.create(f, `---\ntype: daily\ncreated: ${d}\n---\n\n## Journal\n- e2e errands\n\t- [ ] e2e plan meals\n\t- [ ] e2e mail forwarding\n`); }, [srcPath, taskDay]);
  await quiet(1500);
  const row = page.locator(".workspace-leaf.mod-active .pks-block .pks-task", { hasText: "e2e plan meals" }).first();
  await row.scrollIntoViewIfNeeded();
  check(await row.count() === 1, "today's Tasks block lists 'e2e plan meals'");
  // the note's own tasks are already on the page, so the block leaves them out
  const ownPath = await page.evaluate(() => app.workspace.getActiveFile()?.path);
  const ownTxt = await read(ownPath);
  await page.evaluate(async (f) => { await app.vault.process((app.vault.getAbstractFileByPath(f) as any), (t) => t.replace("## Journal\n", "## Journal\n- [ ] e2e own task\n")); }, ownPath);
  await quiet(1500);
  check((await read(ownPath)).includes("- [ ] e2e own task") && await page.evaluate((f) => app.metadataCache.getCache(f)?.listItems?.some((li) => li.task === " "), ownPath), "today's note has an open task of its own");
  check(await page.locator(".workspace-leaf.mod-active .pks-block .pks-task", { hasText: "e2e own task" }).count() === 0, "today's Tasks block doesn't repeat today's own tasks");
  check(await row.count() === 1, "…and still lists the other day's");
  await page.evaluate(async ([f, was]) => { await app.vault.process((app.vault.getAbstractFileByPath(f) as any), () => was); }, [ownPath, ownTxt]);
  await quiet(1500);
  await row.locator(".pks-task-text").click();
  await quiet(600);
  check(await page.evaluate(() => document.activeElement && document.activeElement.matches(".pks-task.is-editing textarea.pks-task-input")), "tapping a task's text opens an in-place editor with focus");
  check(await row.locator("textarea").inputValue() === "e2e plan meals", "editor holds the task's raw text");
  check(await page.locator(".workspace-leaf.mod-active .cm-line", { hasText: "```pks-tasks" }).count() === 0, "tapping doesn't drop the editor into the code block source");
  await page.keyboard.press("End");
  await page.keyboard.type(" + see [[Sam Rivera]]");
  await shot("22-task-editing-dark");
  await page.keyboard.press("Enter");
  await quiet(1200);
  let srcTxt = await read(srcPath);
  check(srcTxt.includes("\n\t- [ ] e2e plan meals + see [[Sam Rivera]]\n"), "Return saves the new text to the original line, indent and checkbox kept");
  check(await page.locator(".pks-task.is-editing").count() === 0, "editor closes after saving");
  const row2 = page.locator(".workspace-leaf.mod-active .pks-block .pks-task", { hasText: "e2e plan meals + see Sam Rivera" }).first();
  check(await row2.count() === 1, "row shows the saved text (links as plain names)");
  await shot("23-task-saved-dark");
  // Cancel leaves the file alone; the Save button works too
  await row2.locator(".pks-task-text").click();
  await quiet(400);
  await row2.locator("textarea").fill("should not be saved");
  await row2.locator("button", { hasText: "Cancel" }).click();
  await quiet(800);
  check(await read(srcPath) === srcTxt, "Cancel leaves the source note unchanged");
  const row3 = page.locator(".workspace-leaf.mod-active .pks-block .pks-task", { hasText: "e2e mail forwarding" }).first();
  await row3.locator(".pks-task-text").click();
  await quiet(400);
  await row3.locator("textarea").fill("e2e mail forwarding to new address");
  await row3.locator("button", { hasText: "Save" }).click();
  await quiet(1200);
  srcTxt = await read(srcPath);
  check(srcTxt.includes("\n\t- [ ] e2e mail forwarding to new address"), "Save button writes the edit");
  // checkbox still just ticks
  await row3.locator("input.task-list-item-checkbox").click();
  await quiet(1000);
  check((await read(srcPath)).includes("\n\t- [x] e2e mail forwarding to new address"), "ticking the checkbox still marks the task done");
  await page.evaluate(() => { document.body.classList.remove("theme-dark"); document.body.classList.add(...window.__pksTheme2); });
});

step("Blocks and views stay current", 1, async () => {
  // pks-children redraws when a child is added from somewhere else, while the hub is open
  await page.evaluate(() => app.workspace.openLinkText("Settlements", "", false));
  await quiet(1500);
  await page.evaluate(async () => { await app.vault.create("Pages/Acme refund.md", "---\ntype: settlement\nparent: \"[[Settlements]]\"\ncreated: 2026-12-13\n---\n"); });
  await quiet(1500);
  check(await page.locator(".workspace-leaf.mod-active .pks-block tr", { hasText: "Acme refund" }).count() === 1, "Children block on the open hub picks up a child created elsewhere");
  // pks-due redraws when another page gets a deadline, while today's note is open
  await page.evaluate(async () => { await app.plugins.plugins["pks-hierarchy"].openToday(); });
  await quiet(1500);
  await page.evaluate(async (d) => {
    const f = app.vault.getAbstractFileByPath("Pages/Acme refund.md");
    await app.fileManager.processFrontMatter((f as any), (fm) => { fm.claim_deadline = d; });
  }, today || new Date().toISOString().slice(0, 10));
  await quiet(1500);
  check(await page.locator(".workspace-leaf.mod-active .pks-block li", { hasText: "Acme refund" }).count() >= 1, "Due soon on today's note picks up a deadline set on another page");
  // a task with `due:` shows in Due soon (the same tasks a vault's reminders workflow pushes) and leaves when checked off
  await page.evaluate(async (d) => { const f = app.vault.getAbstractFileByPath("Pages/Acme refund.md"); await app.vault.process((f as any), (t) => t + `\n- [ ] Call Acme about the refund due: ${d} 14:30\n`); }, today || new Date().toISOString().slice(0, 10));
  await quiet(1500);
  const dueRow = page.locator(".workspace-leaf.mod-active .pks-block li", { hasText: "Call Acme about the refund at 14:30" });
  check(await dueRow.count() === 1 && /today/.test(await dueRow.first().innerText()), "Due soon lists an open task with due: (text without the date, time shown, 'today')");
  await shot("25-due-soon-task");
  await page.evaluate(async () => { const f = app.vault.getAbstractFileByPath("Pages/Acme refund.md"); await app.vault.process((f as any), (t) => t.replace("- [ ] Call Acme", "- [x] Call Acme")); });
  await quiet(1500);
  check(await page.locator(".workspace-leaf.mod-active .pks-block li", { hasText: "Call Acme about the refund" }).count() === 0, "a checked-off task leaves Due soon");
  // editing a note's body (no hierarchy change) doesn't rebuild the Tree
  await page.evaluate(() => { const l = document.querySelector(".pks-tree .pks-tree-list"); if (l) l.setAttribute("data-mark", "1"); });
  await page.evaluate(async () => { const f = app.vault.getAbstractFileByPath("Pages/Acme refund.md"); await app.vault.process((f as any), (t) => t + "\nNotes.\n"); });
  await quiet(1500);
  check(await page.locator(".pks-tree .pks-tree-list[data-mark='1']").count() === 1, "a body-only edit leaves the Tree alone (no redraw)");
  // ...but a parent change still redraws it
  await page.evaluate(async () => { const f = app.vault.getAbstractFileByPath("Pages/Acme refund.md"); await app.fileManager.processFrontMatter((f as any), (fm) => { fm.parent = "[[Finance]]"; }); });
  await quiet(1500);
  check(await page.locator(".pks-tree .pks-tree-list[data-mark='1']").count() === 0, "a parent change redraws the Tree");
});

step("Updates sooner through BRAT", 0, async () => {
  // a stand-in for BRAT's update call (the test vault doesn't load BRAT)
  const r = await page.evaluate((js) => {
    const p = eval(js);
    const calls: any[][] = [];
    app.plugins.plugins["obsidian42-brat"] = { betaPlugins: { checkForPluginUpdatesAndInstallUpdates: (...a: any[]) => { calls.push(a); return Promise.resolve(); } } };
    const t = Date.now();
    p.lastUpdateCheck = 0;
    const first = p.checkUpdates(t), again = p.checkUpdates(t + 60000), later = p.checkUpdates(t + 300001);
    p.lastUpdateCheck = 0;
    p.onVisibility(); // the app coming back (visible)
    const onReturn = calls.length;
    delete app.plugins.plugins["obsidian42-brat"];
    const without = (p.lastUpdateCheck = 0, p.checkUpdates());
    return { first, again, later, onReturn, args: calls[0], without };
  }, plugin);
  check(r.first && r.args && r.args.length === 1 && r.args[0] === false, `asks BRAT to install updates quietly (${JSON.stringify(r.args)})`);
  check(!r.again && r.later, "at most every 5 minutes");
  check(r.onReturn === 3, "coming back to the app asks again");
  check(r.without === false, "does nothing without BRAT");
});

step("No plugin errors in the console", 0, async () => {
  const ours = errors.filter((e) => /pks|hierarchy/i.test(e));
  check(ours.length === 0, `no plugin errors in console${ours.length ? ": " + ours.join(" | ") : ""}`);
});
