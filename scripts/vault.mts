/* Reading a vault from Node, for the scripts that judge one (check-vault, build-index,
 * synthesis-inputs). The rules themselves are the plugin's: plugin/src/core.ts. */
import path from "node:path";
import fs from "node:fs";
import { noteFiles } from "../reminders/reminders.mts";

/** Every note (pages and daily notes) with its name and text, as synthesis checks read them. */
export function readNotes(vault: string): { path: string, name: string, text: string }[] {
  return noteFiles(vault).map((p) => ({ path: p, name: path.basename(p, ".md"), text: fs.readFileSync(path.join(vault, p), "utf8") }));
}
