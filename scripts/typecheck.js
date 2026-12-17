// @ts-check
/* Type check (no output files): TypeScript checks the plugin source, the tests and the JavaScript
 * tooling (JSDoc comments) against Obsidian's official API types (npm "obsidian").
 *   node scripts/typecheck.js     -> exit 1 on any type error
 * plugin/tsconfig.json: the plugin source (strict; browser + Obsidian only, so a Node API is a type error, keeping it mobile-safe).
 * tsconfig.json: the .dev tooling and tests (Node). test/unit.mts runs this first. */
"use strict";
const { spawnSync } = require("child_process");
const path = require("path"), fs = require("fs");

const root = path.join(__dirname, "..");
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
if (!fs.existsSync(tsc)) {
  console.error("typecheck: TypeScript is not installed. Run: npm install");
  process.exit(1);
}
let failed = false;
for (const cfg of ["plugin/tsconfig.json", "tsconfig.json"]) {
  const r = spawnSync(process.execPath, [tsc, "-p", path.join(root, cfg), "--pretty", "false"], { cwd: root, encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  if (r.status === 0) console.log(`ok - typecheck ${cfg}`);
  else { failed = true; console.error(`not ok - typecheck ${cfg}\n${out.trim()}`); }
}
if (failed) process.exit(1);
