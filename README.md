# pks-app

**PKS Hierarchy**, an Obsidian plugin for a Roam-style personal knowledge vault: a virtual
hierarchy from `parent:` links (Tree sidebar, breadcrumbs, new child / move, new-page wizard,
name-collision prompt), a Roam-style Daily stream, Shortcuts (starred pages), All pages, block
refs, and `pks-children` / `pks-due` / `pks-tasks` blocks. Plus the vault template it is built for.

This repo holds only the app. Notes live in each vault's own private repo; nothing from a vault
belongs here (see Privacy).

## Getting started

You need [Obsidian](https://obsidian.md) (desktop or phone). Pick one:

**A. A new vault with the whole PKS layout** (needs a computer with git and Node 22+):

```sh
git clone https://github.com/jasonjckn/pks-app && cd pks-app
node scripts/new-vault.mts ~/my-vault
```

Then in Obsidian: *Open folder as vault* › `~/my-vault` › *Trust author and enable plugins*. You get
`Pages/`, `Daily/`, `Templates/`, a Home hub, and three plugins already installed: PKS Hierarchy,
Roam Backlinks (Roam-style linked references) and BRAT (keeps PKS Hierarchy up to date).

**B. Your own vault, or no terminal** (works on a phone too):

1. Settings › Community plugins › turn on community plugins › Browse › install and enable **BRAT**.
2. BRAT's settings › *Add beta plugin* › `jasonjckn/pks-app` › Add. PKS Hierarchy installs and turns on.
3. Optional: *Add beta plugin* › `matsurimw/roam-backlinks` for Roam-style linked references.
4. Settings › Daily notes: folder `Daily`, date format `YYYY-MM-DD`. Make a `Home` page.

**Using it:** give every page a parent in its frontmatter (`parent: "[[Home]]"`, or a list for
several). The Tree view (left sidebar) shows the hierarchy; pages without a parent show as Unfiled.
`Templates/Page.md` in `template/` is a starting point for new pages. Star a page with the ☆ in its
breadcrumb bar to add it to Shortcuts.

**Updates:** BRAT checks for a new release each time Obsidian starts, on desktop and phone. Nothing
else to do.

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
