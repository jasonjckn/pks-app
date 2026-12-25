/* Build the two plugins, each into the files an Obsidian vault loads (main.js, manifest.json, styles.css):
 *   node scripts/build.mts
 * PKS Hierarchy: plugin/src -> dist/, what a release ships. Sealed Sync: sealed/plugin -> dist-sealed/, which
 * a vault gets from a chosen commit of this repo (scripts/install-plugin.mts), not from a release.
 * main.js is CommonJS, not minified and without source maps, so errors on a phone point at readable code. */
import { build, type BuildOptions } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
export const dist = path.join(root, "dist"), distSealed = path.join(root, "dist-sealed");

async function bundleOf(entry: string, name: string, more: BuildOptions = {}): Promise<string> {
  const r = await build({
    absWorkingDir: root, entryPoints: [path.join(root, entry)],
    bundle: true, write: false, format: "cjs", platform: "browser", target: "es2020",
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    banner: { js: `/* ${name}, built from ${path.dirname(entry)} by scripts/build.mts (https://github.com/jasonjckn/pks-app). */` },
    legalComments: "none", logLevel: "warning", ...more,
  });
  return r.outputFiles![0].text;
}
export const bundle = () => bundleOf("plugin/src/main.ts", "PKS Hierarchy");
/** The engine is shared with Node: a phone gets stand-ins for the two things it takes from there. */
export const bundleSealed = () => bundleOf("sealed/plugin/main.mts", "Sealed Sync", {
  inject: [path.join(root, "sealed/plugin/buffer.mts")], alias: { "node:path/posix": "path-browserify" },
});

/** How a plugin is built: its main.js, its other files (name -> path from the repo root), and the folder this script
 * writes them to. */
export type PluginRow = { dist: string, main: () => Promise<string>, files: { "manifest.json": string } & Record<string, string> };
/** Every plugin of this repo, by id: a new one is its source plus a row here. */
export const PLUGINS: Record<string, PluginRow> = {
  // PKS Hierarchy's manifest is at the root, where BRAT and Obsidian look
  "pks-hierarchy": { dist, main: bundle, files: { "manifest.json": "manifest.json", "styles.css": "plugin/styles.css" } },
  "sealed-sync": { dist: distSealed, main: bundleSealed, files: { "manifest.json": "sealed/plugin/manifest.json" } },
};

export function pluginRow(id: string): PluginRow {
  if (!Object.hasOwn(PLUGINS, id)) throw new Error(`no plugin "${id}" here; there is ${Object.keys(PLUGINS).join(", ")}`);
  return PLUGINS[id];
}
/** Build a plugin: every file a vault needs, name -> content. */
export async function pluginFiles(id: string): Promise<Record<string, string>> {
  const row = pluginRow(id), out: Record<string, string> = { "main.js": await row.main() };
  for (const [f, from] of Object.entries(row.files)) out[f] = fs.readFileSync(path.join(root, from), "utf8");
  return out;
}

if (import.meta.main) {
  for (const [id, { dist: dir }] of Object.entries(PLUGINS)) {
    const files = await pluginFiles(id);
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    console.log(`built ${path.basename(dir)}/ (version ${JSON.parse(files["manifest.json"]).version})`);
  }
}
