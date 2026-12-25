/* Print the `inputs:` block for a page's synthesis: every note whose body links to the page, each
 * with the fingerprint of its linking bullets, in the format the plugin and check-vault read.
 *   node scripts/synthesis-inputs.mts <vault> <page name>
 * Run it right before writing the synthesis, from the same notes the synthesis is written from. */
import { synthesisFingerprint, synthesisLinkIndex } from "../plugin/src/core.ts";
import { readNotes } from "./vault.mts";

const [vault, page] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!vault || !page) { console.error("usage: node scripts/synthesis-inputs.mts <vault> <page name>"); process.exit(2); }
const notes = readNotes(vault);
const linking = synthesisLinkIndex(notes, { min: 0, ignoreHeadings: [] }).get(page)?.all || [];
const byPath = new Map(notes.map((n) => [n.path, n]));
console.log("inputs:");
for (const p of linking) console.log(`  - "${p}#${synthesisFingerprint(byPath.get(p)!.text, page)}"`);
