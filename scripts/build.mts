/* Build the PKS Hierarchy plugin: bundle plugin/src (TypeScript) into dist/, the three files a
 * release ships and an Obsidian vault loads: main.js, manifest.json, styles.css.
 *   node scripts/build.mts
 * main.js is CommonJS, not minified and without source maps, so errors on a phone point at readable code. */
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
export const dist = path.join(root, "dist");

export async function bundle(): Promise<string> {
  const r = await build({
    absWorkingDir: root, entryPoints: [path.join(root, "plugin/src/main.ts")],
    bundle: true, write: false, format: "cjs", platform: "browser", target: "es2020",
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    banner: { js: "/* PKS Hierarchy, built from plugin/src by scripts/build.mts (https://github.com/jasonjckn/pks-app). */" },
    legalComments: "none", logLevel: "warning",
  });
  return r.outputFiles[0].text;
}

if (import.meta.main) {
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "main.js"), await bundle());
  fs.copyFileSync(path.join(root, "manifest.json"), path.join(dist, "manifest.json")); // at the root, where BRAT and Obsidian look
  fs.copyFileSync(path.join(root, "plugin/styles.css"), path.join(dist, "styles.css"));
  console.log(`built dist/ (version ${JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).version})`);
}
