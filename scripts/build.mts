/* Build the two plugins, each into the files an Obsidian vault loads (main.js, manifest.json, styles.css):
 *   node scripts/build.mts
 * PKS Hierarchy: plugin/src -> dist/, what a release ships. Sealed Sync: sealed/plugin -> dist-sealed/, which
 * a vault gets from a chosen commit of this repo, not from a release.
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

if (import.meta.main) {
  const put = (dir: string, js: string, manifest: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "main.js"), js);
    fs.copyFileSync(path.join(root, manifest), path.join(dir, "manifest.json"));
    console.log(`built ${path.basename(dir)}/ (version ${JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8")).version})`);
  };
  put(dist, await bundle(), "manifest.json"); // at the root, where BRAT and Obsidian look
  fs.copyFileSync(path.join(root, "plugin/styles.css"), path.join(dist, "styles.css"));
  put(distSealed, await bundleSealed(), "sealed/plugin/manifest.json");
}
