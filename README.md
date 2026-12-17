# pks-app

**PKS Hierarchy**, an Obsidian plugin for a Roam-style personal knowledge vault: a virtual
hierarchy from `parent:` links (Tree sidebar, breadcrumbs, new child / move, new-page wizard,
name-collision prompt), a Roam-style Daily stream, Shortcuts (starred pages), All pages, block
refs, and `pks-children` / `pks-due` / `pks-tasks` blocks. Plus the vault template it is built for.

This repo holds only the app. Notes live in each vault's own private repo; nothing from a vault
belongs here (see Privacy).

## Install

- **New vault**: `node scripts/new-vault.mts ~/my-vault` copies `template/` (folders, Obsidian
  settings, Templates, a Home hub) and installs PKS Hierarchy, Roam Backlinks and BRAT. Open the
  folder as a vault in Obsidian and trust its plugins.
- **Existing vault**: install the BRAT community plugin and add `jasonjckn/pks-app`, or copy
  `main.js`, `manifest.json` and `styles.css` from the latest release into
  `.obsidian/plugins/pks-hierarchy/`.

BRAT checks for a new release each time Obsidian starts, on desktop and phone.

## Develop

```sh
.claude/setup.sh      # npm packages, pinned tools in .tools/, xvfb, the pre-commit hook
npm test              # type check, build dist/, unit tests
npm run e2e           # the plugin in the real Obsidian desktop app, under xvfb
```

- `plugin/src/main.ts` is the plugin: strict TypeScript, bundled by esbuild (`scripts/build.mts`)
  into `dist/main.js`, unminified so errors on a phone point at readable code.
- Tests are TypeScript run directly by Node 22 (type stripping: erasable syntax only).
- Tool versions (Obsidian, Roam Backlinks, BRAT, gitleaks) are pinned in `scripts/versions.json`;
  `scripts/tools.sh` downloads them into `.tools/`.

## Release

Bump `version` in `manifest.json` and push to `main`. CI (`.github/workflows/ci.yml`) runs the
checks and e2e in parallel; when both pass and no release has that version, it publishes one
(tag = version, no `v`) with the `dist/` the checks built and notes from the commits since the
previous release (`scripts/release-notes.sh`). Without a version bump, a push releases nothing.

## Privacy

This repo is public. Guards, fastest first:

1. `scripts/privacy-scan.mts`: fixed rules for personal data (emails, phone numbers, SSNs, card
   and account numbers), secrets, private links (Drive, calendar ids, ntfy topics, home paths)
   and vault-shaped files (`Pages/`, `Daily/`, images, a vault's workspace or plugin settings).
   `--denylist F` adds a vault's own names; mark a deliberate fake example with `privacy-ok`.
2. gitleaks (pinned), for secrets.
3. The pre-commit hook (`.githooks/`, turned on by setup) runs both on staged files, with
   `.privacy-denylist` (git-ignored) when present. CI runs both on every push.
4. A vault can scan this repo against its own page names before pushing to it; Claude also runs
   the `pii-scan` agent on the commits before pushing, for what no pattern can catch.

Test pages (`test/e2e-vault/`) and examples use made-up people and companies.
