/* The pre-commit hook (.githooks/pre-commit runs this; .claude/setup.sh turns the hook on). This repo
 * is public: scan what is about to be committed with scripts/privacy-scan.mts (and the git-ignored
 * .privacy-denylist when present), then gitleaks when scripts/tools.mts has installed it. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const deny = path.join(root, ".privacy-denylist");
const steps: [string, string[]][] = [[process.execPath, [path.join(root, "scripts/privacy-scan.mts"), "--staged", ...(fs.existsSync(deny) ? ["--denylist", deny] : [])]]];
const gitleaks = path.join(root, ".tools/gitleaks");
if (fs.existsSync(gitleaks)) steps.push([gitleaks, ["git", "--staged", "--no-banner", "--redact", root]]);
for (const [cmd, args] of steps) if (spawnSync(cmd, args, { stdio: "inherit" }).status !== 0) process.exit(1);
