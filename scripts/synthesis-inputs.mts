/* Print the `inputs:` block for a page's synthesis: every note whose body links to the page, each
 * with the fingerprint of its linking bullets, in the format the plugin and check-vault read.
 *   node scripts/synthesis-inputs.mts <vault> <page name> [--plugin main.js]
 * Run it right before writing the synthesis, from the same notes the synthesis is written from. */
import { loadCore, readNotes } from "./plugin-core.mts";

const args = process.argv.slice(2);
const pi = args.indexOf("--plugin");
const pluginJs = pi >= 0 ? args[pi + 1] : undefined;
const [vault, page] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--plugin");
if (!vault || !page) { console.error("usage: node scripts/synthesis-inputs.mts <vault> <page name> [--plugin main.js]"); process.exit(2); }
const core = loadCore(vault, pluginJs);
const notes = readNotes(vault);
const linking = core.synthesisLinkIndex(notes, { min: 0, ignoreHeadings: [] }).get(page)?.all || [];
const byPath = new Map(notes.map((n) => [n.path, n]));
console.log("inputs:");
for (const p of linking) console.log(`  - "${p}#${core.synthesisFingerprint(byPath.get(p)!.text, page)}"`);
