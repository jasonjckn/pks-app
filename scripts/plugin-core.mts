/* Load the plugin's pure helpers (`_core`) from a built main.js outside Obsidian, for scripts that
 * must judge a vault exactly as the phone's plugin does. */
import Module, { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import type * as Plugin from "../plugin/src/main.ts";
import { noteFiles } from "../reminders/reminders.mts";

export type Core = typeof Plugin._core;

const require = createRequire(import.meta.url);
// main.js requires "obsidian", which only exists inside the app: stub what it touches at load time.
const M: any = Module;
const origLoad = M._load;
class Base {}
M._load = function (req: string, ...rest: any[]) {
  if (req === "obsidian") return { Plugin: Base, ItemView: Base, Menu: Base, Modal: Base, FuzzySuggestModal: Base, Notice: Base, MarkdownView: Base, MarkdownRenderer: Base, MarkdownRenderChild: Base, Component: Base, TFile: Base, Platform: {}, moment: () => null, setIcon(){} };
  return origLoad.call(this, req, ...rest);
};

/** `_core` of the plugin at `pluginJs`, or of the vault's installed copy (what the phone runs). */
export function loadCore(vault: string, pluginJs?: string): Core {
  return require(path.resolve(pluginJs ?? path.join(vault, ".obsidian/plugins/pks-hierarchy/main.js")))._core;
}

/** Every note (pages and daily notes) with its name and text, as synthesis checks read them. */
export function readNotes(vault: string): { path: string, name: string, text: string }[] {
  return noteFiles(vault).map((p) => ({ path: p, name: path.basename(p, ".md"), text: fs.readFileSync(path.join(vault, p), "utf8") }));
}
