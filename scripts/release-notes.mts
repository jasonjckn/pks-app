/* Markdown notes for a release, from the commits since the previous release (all commits when
 * there is none). Each commit subject with its short SHA; commits that touched the plugin, the
 * template, new-vault or the reminders are "Changes", the rest (docs, tests, CI) "Other".
 *   node scripts/release-notes.mts <prev tag or ""> <new version>     (CI writes notes.md with it) */
import { execFileSync } from "node:child_process";

const SHIPPED = /^(plugin\/|manifest\.json$|template\/|scripts\/new-vault|reminders\/)/;

export function releaseNotes(prev: string, version: string, repo = process.env.GITHUB_REPOSITORY || "jasonjckn/pks-app"): string {
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" });
  const log = git("log", "--no-merges", "--format=%H%x09%s", prev ? `${prev}..HEAD` : "HEAD").trim();
  const app: string[] = [], other: string[] = [];
  for (const line of log ? log.split("\n") : []) {
    const [sha, subject] = line.split("\t");
    const files = git("diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha).split("\n");
    (files.some(f => SHIPPED.test(f)) ? app : other).push(`- ${subject} ([${sha.slice(0, 7)}](https://github.com/${repo}/commit/${sha}))`);
  }
  const out = [`PKS Hierarchy ${version}. Install or update with BRAT (\`jasonjckn/pks-app\`), or copy main.js, manifest.json and styles.css into \`.obsidian/plugins/pks-hierarchy/\`.`, ""];
  if (app.length) out.push("## Changes", ...app, "");
  if (other.length) out.push("## Other", ...other, "");
  if (prev) out.push(`**Full changelog**: https://github.com/${repo}/compare/${prev}...${version}`);
  return out.join("\n") + "\n";
}

if (import.meta.main) {
  const [prev = "", version] = process.argv.slice(2);
  if (!version) { console.error("usage: node scripts/release-notes.mts <prev tag or \"\"> <version>"); process.exit(2); }
  process.stdout.write(releaseNotes(prev, version));
}
