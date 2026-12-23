/* Sealed Sync, the phone's side of the encrypted vault (sealed/engine.mts). It turns edits into encrypted files in
 * sealed/ and brings in what arrives there. Another app (Working Copy) carries that folder; this makes no network request.
 *
 * It runs only on a phone or tablet: on a computer the command line (sealed/cli.mts) syncs, and two programs must
 * not write the same history. The readable history is in repo/ beside this plugin and never leaves the device. */
import { MarkdownView, normalizePath, Notice, Platform, Plugin, PluginSettingTab, Setting, type App, type TAbstractFile } from "obsidian";
import { openKey, POLICY, SealedRepo, WrongPassword, type Fs, type Report } from "../engine.mts";
import { Scheduler } from "./scheduler.mts";
import { vaultFs } from "./vault-fs.mts";

const SEALED = "sealed", PASSWORD = "sealed-sync-password", LOOK_MS = 2000;
const COPY = / \(conflict [0-9a-f]{7}(?: \d+)?\)(?:\.[^./]+)?$/; // the engine's copyName

/** Something the user has to do first. Nothing was read into the vault, written to sealed/ or deleted. */
class Blocked extends Error {}

export default class SealedSync extends Plugin {
  private fs!: Fs;
  private scheduler!: Scheduler;
  private key: { password: string; file: string; key: CryptoKey } | null = null;
  private seen = new Set<string>();
  private tab!: Tab;
  /** The last sync that finished, and why the latest one didn't. */
  last: { at: Date; ms: number; report: Report } | null = null;
  problem: string | null = null;

  async onload(): Promise<void> {
    this.tab = new Tab(this.app, this);
    this.addSettingTab(this.tab);
    if (!Platform.isMobile) return;
    this.fs = vaultFs(this.app.vault.adapter, normalizePath);
    this.scheduler = new Scheduler(() => this.sync());
    this.register(() => this.scheduler.stop());
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.syncNow() });
    this.app.workspace.onLayoutReady(() => {
      const { vault } = this.app;
      const edited = (f: TAbstractFile) => { if (!f.path.startsWith(`${SEALED}/`)) this.scheduler.edited(); }; // our own writes too: that run finds nothing to do
      this.registerEvent(vault.on("create", edited));
      this.registerEvent(vault.on("modify", edited));
      this.registerEvent(vault.on("delete", edited));
      this.registerEvent(vault.on("rename", edited));
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") this.problem = null; // say it again
        void this.scheduler.now(); // hidden: iOS stops the app within seconds
      });
      this.registerInterval(window.setInterval(() => void this.look(), LOOK_MS));
      void this.scheduler.now();
    });
  }

  syncNow(): Promise<void> { this.problem = null; return this.scheduler.now(); }
  hasPassword(): boolean { return !!this.app.secretStorage.getSecret(PASSWORD); }
  setPassword(password: string): Promise<void> { this.app.secretStorage.setSecret(PASSWORD, password.trim()); return this.syncNow(); }
  conflictCopies(): string[] { return this.app.vault.getFiles().map((f) => f.path).filter((p) => COPY.test(p)).sort(); }

  private async sync(): Promise<void> {
    const start = performance.now();
    try {
      const key = await this.openKey();
      // text still in an editor is on disk only after Obsidian's own delay, too late when the app is being hidden
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) if (leaf.view instanceof MarkdownView) await leaf.view.save();
      const names = await this.names();
      const report = await new SealedRepo({
        fs: this.fs, posix: false, dir: "/", gitdir: `/${this.app.vault.configDir}/plugins/${this.manifest.id}/repo`,
        sealed: `/${SEALED}`, key, now: Date.now, ...POLICY,
      }).sync();
      this.seen = new Set(await this.marks([...names, ...(report.sealed ? [report.sealed] : [])], report.unreadable));
      this.last = { at: new Date(), ms: Math.round(performance.now() - start), report };
      this.problem = null;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!(e instanceof Blocked)) console.error("sealed-sync:", e);
      if (why !== this.problem) new Notice(`Sealed Sync: ${why}`, 10_000);
      this.problem = why;
    }
    this.tab.refresh();
  }
  private async openKey(): Promise<CryptoKey> {
    const password = this.app.secretStorage.getSecret(PASSWORD), at = `${SEALED}/key.json`;
    if (!password) throw new Blocked("no password yet. Enter it in this plugin's settings.");
    if (!(await this.app.vault.adapter.exists(at))) throw new Blocked(`no ${at} yet. Link the encrypted repo to the ${SEALED} folder.`);
    const file = await this.app.vault.adapter.read(at);
    if (this.key?.password !== password || this.key.file !== file) { // deriving it takes a good part of a second
      try { this.key = { password, file, key: await openKey(this.fs, `/${SEALED}`, password) }; } catch (e) {
        if (e instanceof WrongPassword) throw new Blocked("wrong password. Enter it again in this plugin's settings.");
        throw e;
      }
    }
    return this.key.key;
  }

  // ---- noticing what another app put in sealed/: Obsidian doesn't always report that

  private async names(): Promise<string[]> {
    const { adapter } = this.app.vault;
    return (await adapter.exists(SEALED)) ? (await adapter.list(SEALED)).files : [];
  }
  /** What identifies each sealed file. One that couldn't be read may still have been arriving: its size and time count too. */
  private async marks(names: string[], unreadable: string[]): Promise<string[]> {
    const bad = new Set(unreadable);
    return Promise.all(names.map(async (n) => {
      const name = n.slice(n.lastIndexOf("/") + 1);
      if (!bad.has(name)) return name;
      const s = await this.app.vault.adapter.stat(`${SEALED}/${name}`);
      return `${name} ${s?.size} ${s?.mtime}`;
    }));
  }
  private async look(): Promise<void> {
    if (document.visibilityState !== "visible") return;
    const marks = await this.marks(await this.names(), this.last?.report.unreadable ?? []);
    if (marks.some((m) => !this.seen.has(m))) { marks.forEach((m) => this.seen.add(m)); await this.scheduler.now(); }
  }
}

class Tab extends PluginSettingTab {
  private plugin: SealedSync;
  constructor(app: App, plugin: SealedSync) { super(app, plugin); this.plugin = plugin; }

  /** Redraws an open tab, unless a password is being typed into it. */
  refresh(): void { if (this.containerEl.isShown() && !this.containerEl.querySelector<HTMLInputElement>("input")?.value) this.display(); }
  display(): void {
    const { containerEl: el, plugin: p } = this;
    el.empty();
    if (!Platform.isMobile) { el.createEl("p", { text: "This plugin works on phones and tablets only. On a computer, the command line syncs the vault." }); return; }
    const list = (name: string, items: string[]) => { if (items.length) new Setting(el).setName(name).setDesc(items.join(", ")); };

    const last = p.last ? `${p.last.at.toLocaleString()}, took ${p.last.ms} ms` : "Not since Obsidian started";
    new Setting(el).setName("Last sync").setDesc(p.problem ? `${last}. Now stopped: ${p.problem}` : last)
      .addButton((b) => b.setButtonText("Sync now").onClick(() => void p.syncNow()));
    let typed = "";
    new Setting(el).setName("Password").setDesc(p.hasPassword() ? "Set. Kept in this device's secret storage." : "Not set.")
      .addText((t) => { t.inputEl.type = "password"; t.inputEl.autocomplete = "off"; t.onChange((v) => { typed = v; }); })
      .addButton((b) => b.setButtonText("Save").onClick(() => { if (typed.trim()) { const v = typed; el.empty(); void p.setPassword(v); this.display(); } }));
    list("Encrypted files that can't be read", p.last?.report.unreadable ?? []);
    list("Encrypted files waiting for earlier ones", p.last?.report.waiting ?? []);
    list("Conflict copies to look at", p.conflictCopies());
  }
}
