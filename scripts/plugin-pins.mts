/* Pins for the Obsidian plugins a vault runs but we don't own: where each one's files come from
 * (repo, full commit SHA, download URL) and the SHA-256 of each file, so a changed or swapped file
 * fails a check instead of loading on the phone and the Mac. A plugin we own is listed with
 * `unpinned` saying how it updates instead. One format, two files:
 *   scripts/plugin-pins.json       what tools.mts and new-vault.mts download (checked on download)
 *   <vault>/.obsidian/plugin-pins.json   what a vault has installed (check-vault.mts)
 * A new vault starts with a copy of the first. */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export type Pin = { repo: string, commit: string, from: string, files: Record<string, string> };
export type Pins = Record<string, Pin | { unpinned: string }>;

export const isPin = (p: Pin | { unpinned: string }): p is Pin => "files" in p;
export const readPins = (file: string): Pins => JSON.parse(fs.readFileSync(file, "utf8"));
export const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Write a plugin's files (name -> content) into `dir` and pin them, as from `source`, in `pinsFile`. Other files in the
 * folder (its data.json) and other pins stay as they are. */
export function installPinned({ dir, pinsFile, id, source, files }: { dir: string, pinsFile: string, id: string, source: Omit<Pin, "files">, files: Record<string, string | Buffer> }): void {
  const pins = fs.existsSync(pinsFile) ? readPins(pinsFile) : {};
  const pin: Pin = { repo: source.repo, commit: source.commit, from: source.from, files: {} };
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, f), content);
    pin.files[f] = sha256(path.join(dir, f));
  }
  pins[id] = pin; // last, so an install cut short leaves files that don't match their pin, and the check fails
  fs.writeFileSync(pinsFile, JSON.stringify(pins, null, 2) + "\n");
}

/** What's wrong with the plugin files in `dir` against `pin`, one line each; [] when they match. */
export function pinProblems(dir: string, pin: Pin): string[] {
  const out: string[] = [];
  // a tag or branch name can be moved to other code; only a full commit SHA names one tree
  if (!/^[0-9a-f]{40}$/.test(pin.commit)) out.push(`commit "${pin.commit}" is not a full git commit SHA`);
  for (const f of ["main.js", "manifest.json"]) if (!(f in pin.files)) out.push(`${f}: not pinned`);
  for (const [f, want] of Object.entries(pin.files)) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) { out.push(`${f}: missing`); continue; }
    const got = sha256(p);
    if (got !== want) out.push(`${f}: sha256 ${got}, pinned ${want}`);
  }
  return out;
}
