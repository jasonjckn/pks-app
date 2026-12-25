/* Drive the real Obsidian desktop app through Playwright over CDP, on a throwaway vault: on Linux the copy from
 * scripts/tools.mts under xvfb, on a Mac a background copy of the
 * installed app, when that is the pinned version (macBinary). Shared by the e2e tests (test/e2e.mts) and the README screenshots
 * (scripts/screenshots.mts).
 *   const app = await launch({ pages: "test/e2e-vault" });  ...  await app.stop();
 * The vault is template/ (what every PKS vault starts from) plus the built plugin, Roam Backlinks
 * and the made-up pages in `pages`. No real notes are ever used. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { chromium, type Browser, type Page } from "playwright-core";

export const ROOT = path.resolve(import.meta.dirname, "..");
const TOOLS = path.join(ROOT, ".tools");
const MAC = process.platform === "darwin", MAC_APP = "/Applications/Obsidian.app";
export const BIN = path.join(TOOLS, "obsidian-app", "obsidian"); // Linux
const DEFAULT_PORT = 9333;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function prepVault(pages: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-e2e-"));
  const vault = path.join(tmp, "pks");
  fs.cpSync(path.join(ROOT, "template"), vault, { recursive: true });
  fs.cpSync(path.join(ROOT, "dist"), path.join(vault, ".obsidian/plugins/pks-hierarchy"), { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) fs.copyFileSync(path.join(TOOLS, "roam-backlinks", f), path.join(vault, ".obsidian/plugins/roam-backlinks", f));
  fs.cpSync(pages, vault, { recursive: true });
  fs.mkdirSync(path.join(vault, "Daily"), { recursive: true });
  const cfg = path.join(tmp, "config", "obsidian");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "obsidian.json"), JSON.stringify({ updateDisabled: true, vaults: { e2e: { path: vault, ts: Date.now(), open: true } } }));
  return { tmp, vault, configHome: path.join(tmp, "config") };
}

export function waitForCDP(timeoutMs: number, port = DEFAULT_PORT) {
  const end = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const tryOnce = () => http.get(`http://127.0.0.1:${port}/json/version`, (res) => { res.resume(); resolve(); })
      .on("error", () => (Date.now() > end ? reject(new Error("Obsidian did not start (no CDP)")) : setTimeout(tryOnce, 500)));
    tryOnce();
  });
}

export async function appPage(browser: Browser, timeoutMs = 30000): Promise<Page> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().startsWith("app://")) return p;
    await sleep(500);
  }
  throw new Error("Obsidian window not found");
}

export async function waitReady(page: Page) {
  await page.waitForFunction(() => window.app && app.workspace && app.workspace.layoutReady, null, { timeout: 30000 });
  await settle(page, 1500);
}

/** Start watching for activity in the app window: DOM changes, vault and metadata events, and
 * pending short timers (the debounces of the plugin, Obsidian and Roam Backlinks). Installed again
 * after every reload. */
async function watchActivity(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    if (w.__pksActivity) return;
    const st: { timers: Set<number>, last: number } = w.__pksActivity = { timers: new Set<number>(), last: performance.now() };
    const bump = () => { st.last = performance.now(); };
    const setT = window.setTimeout, clearT = window.clearTimeout;
    // debounces are short; long timers (hourly cleanup, minute ticks, 3 s delays) aren't work in flight
    w.setTimeout = (fn: any, ms?: number, ...args: any[]) => {
      if (typeof fn !== "function" || (ms ?? 0) > 1000) return setT(fn, ms, ...args);
      const id: number = setT(() => { st.timers.delete(id); bump(); fn(...args); }, ms);
      st.timers.add(id);
      return id;
    };
    w.clearTimeout = (id?: number) => { if (id !== undefined) st.timers.delete(id); clearT(id); };
    new MutationObserver(bump).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    for (const ev of ["create", "modify", "delete", "rename"]) app.vault.on(ev as any, bump);
    for (const ev of ["changed", "resolve", "resolved"]) app.metadataCache.on(ev as any, bump);
  });
}

/**
 * Wait until the app has settled after an action: no short timer pending and no DOM change, vault
 * or metadata event for `quietMs`. Never longer than `maxMs`, the fixed sleep it replaced, so a
 * run is never slower than with fixed sleeps and usually much faster.
 */
export async function settle(page: Page, maxMs: number, quietMs = 150) {
  const end = Date.now() + maxMs;
  await sleep(Math.min(50, maxMs)); // let what the action started begin
  while (Date.now() < end) {
    const s = await page.evaluate(() => { const st = (window as any).__pksActivity; return st ? { busy: st.timers.size, idle: performance.now() - st.last } : null; }).catch(() => null);
    if (!s) await watchActivity(page).catch(() => {}); // first use, or the window reloaded
    else if (s.busy === 0 && s.idle >= quietMs) return;
    await sleep(50);
  }
}

/** Wait (through the reload) until the app is ready again in mobile mode; returns the new window, or null. */
export async function waitMobile(b: Browser): Promise<Page | null> {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    await sleep(1000);
    try {
      const p = await appPage(b, 5000);
      const ok = await p.evaluate(() => !!(window.app && app.workspace && app.workspace.layoutReady && document.body.classList.contains("is-mobile")));
      if (ok) { await settle(p, 1500); return p; }
    } catch (e) { /* mid-reload: the old context is gone, try again */ }
  }
  return null;
}

export type App = {
  browser: Browser, page: Page, vault: string,
  /** the plugin loaded after trusting the vault */ loaded: boolean,
  /** switch to iPhone size and mobile mode; returns the reloaded window, or null if it never came back */
  toMobile(): Promise<Page | null>,
  stop(): Promise<void>,
};

/**
 * A Mac's copy of the installed Obsidian, for tests that leave its owner alone. Background-only: macOS never gives it the
 * keyboard focus or a Dock icon. It claims no links or files, and keeps the bundle id, or Obsidian would make this copy
 * the Mac's handler for obsidian:// links. Made once per version (a copy-on-write clone, signed again for this Mac only).
 */
function macBinary(): string {
  const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/versions.json"), "utf8")).obsidian as string;
  const run = (cmd: string, ...args: string[]) => { const r = spawnSync(cmd, args, { encoding: "utf8" }); if (r.status !== 0) throw new Error(`${cmd} ${args[0]}: ${r.stderr}`); return r.stdout.trim(); };
  const dir = path.join(TOOLS, `obsidian-mac-${pinned}`), bin = path.join(dir, "Obsidian.app/Contents/MacOS/Obsidian");
  if (fs.existsSync(bin)) return bin;
  const have = run("plutil", "-extract", "CFBundleShortVersionString", "raw", path.join(MAC_APP, "Contents/Info.plist"));
  if (have !== pinned) throw new Error(`${MAC_APP} is ${have}; the tests are pinned to ${pinned} (scripts/versions.json)`);
  fs.mkdirSync(TOOLS, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(TOOLS, "obsidian-mac-new-")), app = path.join(tmp, "Obsidian.app"), plist = path.join(app, "Contents/Info.plist");
  run("cp", "-cR", MAC_APP, app);
  run("plutil", "-replace", "LSBackgroundOnly", "-bool", "true", plist);
  for (const key of ["CFBundleURLTypes", "CFBundleDocumentTypes"]) spawnSync("plutil", ["-remove", key, plist]); // may not be there
  run("codesign", "--force", "--deep", "--sign", "-", app);
  try { fs.renameSync(tmp, dir); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); if (!fs.existsSync(bin)) throw e; } // another shard was first
  return bin;
}

/** Start Obsidian on a fresh vault with `pages` copied in; Obsidian's stderr goes to `log`. `prepare` can add to the vault first. */
export async function launch(opts: { pages: string, log?: string, port?: number, prepare?: (vault: string) => void }): Promise<App> {
  const PORT = opts.port ?? DEFAULT_PORT;
  if (!MAC && !fs.existsSync(BIN)) throw new Error("Obsidian not installed — run: .claude/setup.sh");
  if (await waitForCDP(0, PORT).then(() => true, () => false)) throw new Error(`port ${PORT} is already in use — a previous Obsidian is still running`);
  const { vault, configHome } = prepVault(opts.pages);
  opts.prepare?.(vault);
  const port = `--remote-debugging-port=${PORT}`, home = path.join(configHome, "home");
  fs.mkdirSync(home);
  // On a Mac: its own settings folder, and its own HOME, since every Obsidian replaces ~/.obsidian-cli.sock when it starts
  // and deletes it when it quits. A window behind others would count as hidden, hence the last two switches.
  const [cmd, args, own]: [string, string[], Record<string, string>] = MAC
    ? [macBinary(), [`--user-data-dir=${path.join(configHome, "obsidian")}`, "--use-mock-keychain", port, "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"], { HOME: home }]
    : ["xvfb-run", ["-a", "-s", "-screen 0 1280x1000x24", BIN, "--no-sandbox", "--disable-gpu", port], { XDG_CONFIG_HOME: configHome }];
  const proc: ChildProcess = spawn(cmd, args, { env: { ...process.env, ...own }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  if (opts.log) proc.stderr?.on("data", (d) => fs.appendFileSync(opts.log!, d));
  const stop = async () => {
    if (ob.browser) await ob.browser.close().catch(() => {});
    // kill the whole group: signalling only xvfb-run leaves Obsidian holding the CDP port,
    // and the next run would silently attach to that stale instance (old plugin code).
    if (proc.pid) { try { process.kill(-proc.pid, "SIGTERM"); } catch (e) { proc.kill("SIGTERM"); } }
    proc.stdout?.destroy(); proc.stderr?.destroy();
  };
  const ob = { vault, stop } as App;
  await waitForCDP(60000, PORT);
  ob.browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  ob.page = await appPage(ob.browser);
  await waitReady(ob.page);

  // Trust the vault's community plugins (first-open dialog), then make sure ours is on. Once trusted, Obsidian loads
  // the plugins and then opens its settings, in a window of their own. While that window opens the app stands still
  // inside window.open, and a call that reaches it then is run there and its answer thrown away ("Resulting promise
  // was garbage collected"). So nothing is asked of the app until that window is there.
  const trust = ob.page.getByText(/trust author/i).first();
  if (await trust.isVisible().catch(() => false)) {
    const settings = ob.page.context().waitForEvent("page", { timeout: 30000 }).then(() => true, () => false);
    await trust.click();
    if (!await settings) throw new Error("Obsidian did not open its settings after the vault was trusted");
  }
  await ob.page.evaluate(async () => {
    if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
    if (!app.plugins.enabledPlugins.has("pks-hierarchy")) await app.plugins.enablePluginAndSave("pks-hierarchy");
  });
  ob.loaded = await ob.page.waitForFunction(() => !!app.plugins.plugins["pks-hierarchy"], null, { timeout: 15000 }).then(() => true, () => false);

  ob.toMobile = async () => {
    await ob.page.setViewportSize({ width: 393, height: 852 });
    // emulateMobile reloads the window. Calling it inside evaluate() makes the reload happen while
    // Playwright still waits for the call to return ("Execution context was destroyed" / "Page
    // crashed"), so schedule it and let evaluate() return first, then wait for the reloaded app.
    // On a busy machine the reload can still win the race and reject this call; waitMobile
    // checks the result either way.
    await ob.page.evaluate(() => { setTimeout(() => app.emulateMobile && app.emulateMobile(true), 500); }).catch(() => {});
    const p = await waitMobile(ob.browser);
    if (p) ob.page = p;
    return p;
  };
  return ob;
}
