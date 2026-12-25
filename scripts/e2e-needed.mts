/* Does this CI run need the e2e tests? Only when something e2e exercises changed since the last
 * commit CI passed on main, so a push that only touches vault scripts, docs or unit tests skips the
 * slow real-Obsidian run. Comparing with the last *passing* run, not the previous push, keeps a
 * commit from going untested when a newer push cancelled its run.
 *   node scripts/e2e-needed.mts      (in CI: writes run=true|false to $GITHUB_OUTPUT)
 * Anything not listed in SKIP counts, so a new file runs e2e until it is added here. When in doubt
 * (no base found, base not in history, a manual run) it says true. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

/** Files e2e never loads: test/e2e.mts imports obsidian.mts and plugin/src/core.ts (and through the scripts
 * reminders/reminders.mts), and the build reads plugin/; nothing here is on that path. */
const SKIP = /^([^/]+\.md|LICENSE|docs\/.*|media\/.*|reminders\/action\.yml|test\/unit\.mts|\.githooks\/.*|\.claude\/.*|\.gitignore|scripts\/(build-index|check-public|check-vault|install-plugin|new-vault|pre-commit|privacy-scan|release-notes|screenshots|setup|synthesis-inputs|typecheck|e2e-needed|vault)\.mts)$/;

/** Whether any of `files` (paths from the repo root) can change what e2e does. */
export function needsE2e(files: string[]): boolean {
  return files.some((f) => f && !SKIP.test(f));
}

/** The head commit of the newest passing ci run on main, or null. */
async function lastPassingMain(): Promise<string | null> {
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GH_TOKEN;
  if (!repo || !token) return null;
  const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=1`,
    { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
  if (!r.ok) return null;
  const j = await r.json() as { workflow_runs?: { head_sha: string }[] };
  return j.workflow_runs?.[0]?.head_sha ?? null;
}

async function decide(): Promise<{ run: boolean, why: string }> {
  const event = process.env.GITHUB_EVENT_NAME;
  if (event !== "push" && event !== "pull_request") return { run: true, why: `event ${event ?? "none"}` };
  const base = event === "pull_request" ? process.env.PR_BASE_SHA || null : await lastPassingMain();
  if (!base) return { run: true, why: "no base to compare with" };
  let files: string[];
  try { files = execFileSync("git", ["diff", "--name-only", base, "HEAD"], { encoding: "utf8" }).split("\n"); }
  catch { return { run: true, why: `base ${base.slice(0, 7)} not in history` }; }
  const hit = files.filter((f) => f && !SKIP.test(f));
  return { run: hit.length > 0, why: hit.length ? `changed since ${base.slice(0, 7)}: ${hit.slice(0, 5).join(", ")}` : `nothing e2e loads changed since ${base.slice(0, 7)}` };
}

if (import.meta.main) {
  const { run, why } = await decide();
  console.log(`e2e ${run ? "runs" : "skipped"}: ${why}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
}
