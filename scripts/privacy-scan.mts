/* Privacy scan: this repo is public, so nothing from a private vault may land in it.
 *   node scripts/privacy-scan.mts                  every git-tracked file
 *   node scripts/privacy-scan.mts --staged         the staged versions of staged files (the pre-commit hook)
 *   node scripts/privacy-scan.mts --denylist F     also fail on any line of F (one term per line, case-insensitive)
 *   node scripts/privacy-scan.mts --range A..B     every file changed in that commit range
 * Fast, fixed rules for what a pattern can catch: personal data shapes (emails, phone numbers,
 * SSNs, long digit runs, IBANs), secrets (keys, tokens, private keys), private links (Drive files,
 * calendar ids, ntfy topics, home paths), and vault-shaped files (notes, images, a vault's own
 * config). A vault's own names come in through --denylist: the vault builds that list from its
 * page names and aliases (see README › Privacy). gitleaks (CI and the hook) adds its secret rules;
 * the pii-scan agent reads the diff for what no pattern can catch.
 * A line holding `privacy-ok` is skipped: put it on a line that is a deliberate, fake example. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

export type Finding = { file: string; line: number; rule: string; text: string };
type Rule = { id: string; re: RegExp; allow?: RegExp };

/* Content rules. `allow` drops a match that is plainly not personal (a placeholder, a version). */
export const RULES: Rule[] = [
  { id: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    allow: /@(example\.(com|org|net)|users\.noreply\.github\.com|anthropic\.com|group\.calendar\.google\.com)$|^noreply@|^git@github\.com$|@[\d.]+$/i },
  { id: "phone", re: /(?<![\w.-])(\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\w.-])/g, allow: /555[ .-]?01\d\d/ },
  { id: "ssn", re: /(?<![\w-])\d{3}-\d{2}-\d{4}(?![\w-])/g },
  { id: "long-number", re: /(?<![\w.#-])\d(?:[ -]?\d){11,18}(?![\w.-])/g },
  { id: "iban", re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}\b/g },
  { id: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: "api-key", re: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abpr]-[A-Za-z0-9-]{10,})\b/g },
  { id: "google-calendar-id", re: /\b[a-z0-9]{20,}@group\.calendar\.google\.com\b/g },
  { id: "drive-link", re: /\b(?:drive|docs)\.google\.com\/[^\s)"'>]*[A-Za-z0-9_-]{25,}/g },
  { id: "ntfy-topic", re: /\bntfy\.sh\/[A-Za-z0-9_-]+/g, allow: /\/(your-topic|TOPIC|example)\b/i },
  { id: "home-path", re: /(?:\/Users\/|\/home\/)(?!user\b|runner\b|USER\b|you\b|me\b)[A-Za-z0-9._-]+\//g },
];

/* Path rules: what a vault holds and this repo never should. test/e2e-vault and template/ are the
 * only places pages may live; their pages are fake by design and still go through every rule. */
const VAULT_DIRS = /^(Pages|Daily|_attachments|attachments)\//;
const MEDIA = /\.(png|jpe?g|gif|heic|webp|pdf|mp3|m4a|wav|mp4|mov)$/i;
const VAULT_CONFIG = /(^|\/)\.obsidian\/(workspace(-mobile)?\.json|plugins\/[^/]+\/data\.json)$/;
const ALLOWED_CONFIG = /^template\/\.obsidian\/plugins\/(roam-backlinks|obsidian42-brat)\/data\.json$/;
const SKIP = /(^|\/)(package-lock\.json|LICENSE)$/;

export function pathFindings(file: string): Finding[] {
  const out: Finding[] = [];
  const add = (rule: string) => out.push({ file, line: 0, rule, text: file });
  if (VAULT_DIRS.test(file)) add("vault-folder");
  if (MEDIA.test(file) && !file.startsWith("docs/")) add("media-file"); // docs/: screenshots of the made-up demo vault (scripts/screenshots.mts)
  if (VAULT_CONFIG.test(file) && !ALLOWED_CONFIG.test(file)) add("vault-config");
  return out;
}

export function scanText(file: string, text: string, deny: string[] = []): Finding[] {
  const out: Finding[] = [];
  const lower = deny.map(d => d.toLowerCase());
  text.split("\n").forEach((line, i) => {
    if (line.includes("privacy-ok")) return;
    for (const r of RULES) {
      for (const m of line.matchAll(r.re)) {
        if (r.allow?.test(m[0])) continue;
        out.push({ file, line: i + 1, rule: r.id, text: m[0] });
      }
    }
    const l = line.toLowerCase();
    for (const [j, d] of lower.entries()) if (d && l.includes(d)) out.push({ file, line: i + 1, rule: "denylist", text: deny[j] });
  });
  return out;
}

/** Masks a finding's value to its first 4 characters, so a report never repeats the detail. */
export const mask = (s: string) => (s.length <= 4 ? s : s.slice(0, 4) + "…");

const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

function files(mode: { staged: boolean; range?: string }): string[] {
  const out = mode.staged ? git("diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z")
    : mode.range ? git("diff", "--name-only", "--diff-filter=ACMR", "-z", mode.range)
    : git("ls-files", "-z");
  return out.split("\0").filter(Boolean);
}

function read(file: string, staged: boolean): string | null {
  const buf = staged ? execFileSync("git", ["-C", root, "show", `:${file}`], { maxBuffer: 1 << 28 })
    : fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file)) : null;
  if (!buf || buf.includes(0)) return null; // binary: path rules only
  return buf.toString("utf8");
}

export function scan(opts: { staged?: boolean; range?: string; deny?: string[] } = {}): Finding[] {
  const staged = !!opts.staged;
  const out: Finding[] = [];
  for (const f of files({ staged, range: opts.range })) {
    out.push(...pathFindings(f));
    if (SKIP.test(f)) continue;
    const text = read(f, staged);
    if (text !== null) out.push(...scanText(f, text, opts.deny));
  }
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const denyFile = opt("--denylist");
  const deny = denyFile ? fs.readFileSync(denyFile, "utf8").split("\n").map(s => s.trim()).filter(s => s && !s.startsWith("#")) : [];
  const found = scan({ staged: argv.includes("--staged"), range: opt("--range"), deny });
  for (const f of found) console.log(`${f.file}${f.line ? ":" + f.line : ""}  ${f.rule}  ${mask(f.text)}`);
  if (found.length) {
    console.error(`privacy-scan: ${found.length} finding(s). Remove them, or mark a deliberate fake example with privacy-ok on its line.`);
    process.exit(1);
  }
  console.log(`privacy-scan: clean${deny.length ? ` (with ${deny.length} denylist terms)` : ""}`);
}
