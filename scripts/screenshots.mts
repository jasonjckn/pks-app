/* README screenshots: the plugin in real Obsidian at iPhone size, on a made-up demo vault, at 2x.
 *   node scripts/screenshots.mts      -> docs/screenshots/*.png and docs/hero.jpg (tree, page, stream)
 * Needs what e2e needs (.claude/setup.sh). The demo vault is written here, with dates relative to
 * today, so the Daily stream and Due soon always look current. Every name in it is made up. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { launch, sleep, ROOT } from "../test/obsidian.mts";

const OUT = path.join(ROOT, "docs", "screenshots");

/** YYYY-MM-DD, `days` from today (local time). */
const day = (days: number) => { const d = new Date(Date.now() + days * 86400000); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

type Page = { name: string, type: string, parent?: string | string[], extra?: string, body: string };
const fm = (p: Page) => {
  const parents = p.parent === undefined ? [] : Array.isArray(p.parent) ? p.parent : [p.parent];
  const parent = parents.length === 0 ? "" : parents.length === 1 ? `parent: "[[${parents[0]}]]"\n` : `parent:\n${parents.map(x => `  - "[[${x}]]"\n`).join("")}`;
  return `---\ntype: ${p.type}\n${parent}created: ${day(-30)}\n${p.extra ?? ""}---\n\n${p.body}\n`;
};

/** The demo vault: a small life-admin and projects tree, a few people, recent daily notes. */
export function demoVault(dir: string) {
  const hub = (name: string, parent: string | undefined, text: string, fields = ""): Page =>
    ({ name, type: "hub", parent, body: `${text}\n\n\`\`\`pks-children\n${fields}\`\`\`` });
  const pages: Page[] = [
    { name: "Home", type: "hub", body: "Everything hangs off this page through `parent:` links.\n\n## Branches\n```pks-children\n```\n\n## Due soon\n```pks-due\ndays: 30\n```" },
    hub("Projects", "Home", "Things with an end date.", "fields: status, deadline\n"),
    hub("People", "Home", "Friends, family, and the people who fix things."),
    hub("Home & Life", "Home", "Running the household."),
    hub("Reading", "Home", "Books and articles worth remembering."),
    hub("Science", "Reading", "Notes from reading about how things work."),
    { name: "Kitchen renovation", type: "project", parent: ["Projects", "Home & Life"], extra: `status: active\ndeadline: ${day(12)}\nstarred: true\n`,
      body: "New counters, open shelving, and moving the sink under the window.\n\n## Children\n```pks-children\n```\n\n## Tasks\n- [ ] Pick a countertop sample with [[Maya Chen]] due: " + day(3) + "\n- [ ] Confirm the electrician for the island outlets\n- [x] Measure the window wall" },
    { name: "Kitchen – Contractor quotes", type: "note", parent: "Kitchen renovation", body: "Three quotes so far; [[Maya Chen]]'s is the most detailed." },
    { name: "Kitchen – Appliance list", type: "note", parent: "Kitchen renovation", body: "- Induction range, 30 in\n- Quiet dishwasher (≤ 44 dB)" },
    { name: "Garden redesign", type: "project", parent: ["Projects", "Home & Life"], extra: "status: idea\n", body: "Native plants along the fence; a small herb bed by the door." },
    { name: "Learn Rust", type: "project", parent: "Projects", extra: `status: active\ndeadline: ${day(40)}\nstarred: true\n`, body: "Work through the book, then port a small CLI." },
    { name: "Maya Chen", type: "person", parent: "People", extra: "aliases: [Maya]\n", body: "Contractor. Did the bathroom in the spring; careful and on budget." },
    { name: "Leo Park", type: "person", parent: "People", body: "College friend. Into climbing and sourdough." },
    { name: "Car", type: "note", parent: "Home & Life", extra: `registration_due: ${day(20)}\n`, body: "- [ ] Book the 30k-mile service due: " + day(6) },
    { name: "Mercury (bank)", type: "company", parent: "Home & Life", extra: "aliases: [Mercury]\n", body: "Checking account." },
    { name: "Solar system", type: "note", parent: "Science", body: "Eight planets, one star, a lot of empty space." },
    { name: "The Design of Everyday Things", type: "note", parent: "Reading", extra: "starred: true\n", body: "Affordances, signifiers, and why doors are hard." },
  ];
  fs.mkdirSync(path.join(dir, "Pages"), { recursive: true });
  for (const p of pages) fs.writeFileSync(path.join(dir, "Pages", `${p.name}.md`), fm(p));
  const daily: Record<number, string> = {
    [-1]: "- Coffee with [[Leo Park]]\n\t- he's training for a climbing trip in spring\n- Read two chapters of [[The Design of Everyday Things]]\n\t- doors with flat plates say *push*",
    [-2]: "- Walked the kitchen with [[Maya Chen]] for [[Kitchen renovation]]\n\t- the sink can move; the vent can't\n\t- quote by Friday\n- [[Learn Rust]]: finished the ownership chapter",
    [-4]: "- Sketched beds for [[Garden redesign]]\n- [ ] Return library books due: " + day(2),
  };
  fs.mkdirSync(path.join(dir, "Daily"), { recursive: true });
  for (const [k, log] of Object.entries(daily)) {
    const d = day(Number(k));
    fs.writeFileSync(path.join(dir, "Daily", `${d}.md`), `---\ntype: daily\ncreated: ${d}\n---\n\n## Journal\n${log}\n`);
  }
}

if (import.meta.main) {
  const b = spawnSync(process.execPath, [path.join(ROOT, "scripts/build.mts")], { stdio: "inherit" });
  if (b.status !== 0) process.exit(1);
  const demo = fs.mkdtempSync(path.join(os.tmpdir(), "pks-demo-"));
  demoVault(demo);
  fs.mkdirSync(OUT, { recursive: true });
  const ob = await launch({ pages: demo });
  try {
    if (!(await ob.toMobile())) throw new Error("mobile mode did not start");
    const page = ob.page;
    // 2x pixels: a window twice the size, zoomed 2x, still lays out at 393 x 852 CSS pixels
    // (Electron ignores --force-device-scale-factor and CDP's device-metrics override here)
    const metrics = async (width: number, height: number) => {
      await page.setViewportSize({ width: width * 2, height: height * 2 });
      await page.evaluate(() => (window as any).require("electron").webFrame.setZoomFactor(2));
      await sleep(1000);
    };
    await metrics(393, 852);
    const clean = () => page.evaluate(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
    const shot = async (name: string) => { await sleep(1200); await clean(); await page.screenshot({ path: path.join(OUT, `${name}.png`) }); console.log("screenshot", name); };
    const open = async (name: string) => { await page.evaluate((n) => { app.workspace.leftSplit.collapse(); return app.workspace.openLinkText(n, "", false); }, name); await sleep(1500); };

    // today's note, so the stream and the Tree's Today row have it
    await page.evaluate(async () => { await app.plugins.plugins["pks-hierarchy"].openToday(); });
    await sleep(1500);
    await page.evaluate(async (d) => {
      const f = app.vault.getAbstractFileByPath(`Daily/${d}.md`);
      if (f) await app.vault.process(f as any, (t: string) => t.replace("## Journal\n- \n", "## Journal\n- Countertop samples arrived for [[Kitchen renovation]]\n\t- the honed one hides fingerprints\n- Idea: a shared tool library for the street\n"));
    }, day(0));
    await sleep(800);

    await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-tree"); app.workspace.leftSplit.expand(); });
    await sleep(1000);
    await page.evaluate(() => app.plugins.plugins["pks-hierarchy"].setBranch(null, true));
    await shot("tree");

    await open("Kitchen renovation");
    await shot("page");

    await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-daily-stream"); });
    await sleep(2000);
    await page.evaluate(() => app.workspace.leftSplit.collapse());
    await shot("stream");

    await page.evaluate(async () => { await app.commands.executeCommandById("pks-hierarchy:open-all-pages"); });
    await sleep(1500);
    await shot("all-pages");

    await open("Solar system");
    await page.evaluate(() => app.plugins.plugins["pks-hierarchy"].createChild("Pages/Solar system.md", "Mercury"));
    await sleep(1000);
    await shot("name-clash");
    await page.keyboard.press("Escape");

    // hero: three phones side by side, drawn in the same window once the app shots are done
    const img = (n: string) => `data:image/png;base64,${fs.readFileSync(path.join(OUT, `${n}.png`)).toString("base64")}`;
    await metrics(1200, 760);
    await page.setContent(`<html><body style="margin:0;width:1200px;height:760px;display:flex;align-items:center;justify-content:center;gap:44px;background:linear-gradient(135deg,#ede9fe,#e0f2fe);font-family:system-ui">
      ${["tree", "page", "stream"].map((n) => `<img src="${img(n)}" style="width:300px;border-radius:36px;border:9px solid #111;box-shadow:0 24px 60px rgba(30,20,80,.28)">`).join("")}
    </body></html>`);
    await sleep(500);
    await page.screenshot({ path: path.join(ROOT, "docs", "hero.jpg"), type: "jpeg", quality: 88 });
    console.log("screenshot hero");
  } finally {
    await ob.stop();
  }
}
