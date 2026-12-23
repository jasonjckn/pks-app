/* Type check (no output files):
 *   node scripts/typecheck.mts     -> exit 1 on any type error
 * plugin/tsconfig.json: the plugin source (strict; browser + Obsidian only, so a Node API is a type
 * error, keeping it mobile-safe). sealed/plugin/tsconfig.json: the sync plugin (strict; it shares the
 * engine with Node, so there a Node module fails the build instead). tsconfig.json: the scripts, reminders and tests (Node).
 * test/unit.mts runs this first. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
if (!fs.existsSync(tsc)) { console.error("typecheck: TypeScript is not installed. Run: npm install"); process.exit(1); }
let failed = false;
for (const cfg of ["plugin/tsconfig.json", "sealed/plugin/tsconfig.json", "tsconfig.json"]) {
  const r = spawnSync(process.execPath, [tsc, "-p", path.join(root, cfg), "--pretty", "false"], { cwd: root, encoding: "utf8" });
  if (r.status === 0) console.log(`ok - typecheck ${cfg}`);
  else { failed = true; console.error(`not ok - typecheck ${cfg}\n${(r.stdout + r.stderr).trim()}`); }
}
if (failed) process.exit(1);
