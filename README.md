# PKS Hierarchy

[![ci](https://github.com/jasonjckn/pks-app/actions/workflows/ci.yml/badge.svg)](https://github.com/jasonjckn/pks-app/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/jasonjckn/pks-app?label=release)](https://github.com/jasonjckn/pks-app/releases/latest)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

An Obsidian plugin that turns a flat folder of Markdown notes into a **Roam-style personal
knowledge base with a real hierarchy**, built phone-first.

![PKS Hierarchy on a phone: the Tree, a project page with breadcrumbs and children, and the Daily stream](docs/hero.jpg)

Every page names its parent in frontmatter (`parent: "[[Projects]]"`, or several). The plugin
builds a tree from those links, so pages can live in more than one place, and moving a page means
editing one line, never moving a file.

## Features

| | |
|---|---|
| **Tree sidebar.** The whole hierarchy with indent guides, pinned Today / Daily stream / All pages rows, and Shortcuts for starred pages. Long-press a row to add a child, move it or give it a second parent. | <img src="docs/screenshots/tree.png" width="260" alt="Tree sidebar"> |
| **Breadcrumbs and children.** Every page shows where it sits and what hangs under it, plus a ☆ to star it. `pks-children` blocks list children as a table with chosen fields. | <img src="docs/screenshots/page.png" width="260" alt="A project page"> |
| **Daily stream.** Roam's daily notes page: today on top, older days below, loaded as you scroll, each editable in place. `pks-tasks` gathers open tasks from every other note, `pks-due` shows deadlines and `due:` dates. | <img src="docs/screenshots/stream.png" width="260" alt="Daily stream"> |
| **Name collisions, handled.** Creating a page whose name already exists asks: same thing, or something different? Different gives both pages Wikipedia-style qualifiers and rewrites links: `[[Mercury (bank)\|Mercury]]`. | <img src="docs/screenshots/name-clash.png" width="260" alt="Name-collision prompt"> |
| **All pages.** Newest edit first, fuzzy filter by name or alias with the matched letters highlighted, and an Unfiled chip for pages that still need a parent. | <img src="docs/screenshots/all-pages.png" width="260" alt="All pages"> |
| **Synthesis.** An agent (Claude) can keep a summary of what the notes linking to a page say in `.synthesis/<page>.md`; the plugin shows it read-only above linked references, marks it when notes linking to the page have come, gone or changed their linking bullets since, and moves it when the page is renamed. | |

All screenshots are of a made-up demo vault, taken in real Obsidian at iPhone size by
`scripts/screenshots.mts`.

## How it's built

```mermaid
flowchart LR
  src["plugin/src/main.ts<br/>strict TypeScript"] --> build["esbuild<br/>dist/main.js"]
  build --> unit["unit tests<br/>Node test runner"]
  build --> e2e["e2e: real Obsidian<br/>under xvfb, iPhone size"]
  scan["privacy scan<br/>+ gitleaks"] --> rel
  unit --> rel["GitHub release<br/>on a version bump"]
  e2e --> rel
  rel --> brat["BRAT updates every<br/>desktop and phone"]
```

- **One TypeScript file in numbered sections**, bundled by esbuild into readable CommonJS (no
  minifying, so an error on a phone points at real code). Mobile-safe: the plugin's type check has
  no Node types, so a desktop-only API is a compile error.
- **Tests run what the phone runs.** Unit tests load the built `main.js`, plus property-based tests
  (fast-check) that try hundreds of generated inputs on every parser and date rule; end-to-end checks drive
  the real Obsidian desktop app in mobile mode over the Chrome DevTools Protocol, on a throwaway
  vault of made-up pages.
- **Releases are automatic.** CI runs checks and e2e in parallel, with npm and pinned tools cached;
  a version bump in `manifest.json` publishes a release with notes from the commits since the last
  one, and [BRAT](https://github.com/TfTHacker/obsidian42-brat) installs it on every device.
- **Privacy by default.** The notes live in a separate private repo; this public one is guarded by a
  pattern scan, gitleaks, a pre-commit hook and CI (see Privacy).

## Getting started

You need [Obsidian](https://obsidian.md) (desktop or phone). Pick one:

**A. A new vault with the whole PKS layout** (needs a computer with git and Node 26+):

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

**Updates:** with BRAT installed, the plugin asks it for new releases 10 seconds after Obsidian
starts and whenever you come back to the app (at most every 5 minutes). BRAT on its own checks only
once, a minute after start, which a quick visit on a phone never reaches. Nothing to set up.
A vault that syncs its own plugins can carry this one without BRAT, pinned to a commit you reviewed: both ways, and
what each one trusts, are in [`docs/plugin-updates.md`](docs/plugin-updates.md).

## Develop

```sh
.claude/setup.sh      # npm packages, pinned tools in .tools/, xvfb, the pre-commit hook
npm test              # type check, build dist/, unit and property tests, then the encrypted sync's tests
npm run coverage      # the same, with a line/branch coverage table
npm run e2e           # the plugins in the real Obsidian desktop app: 5 apps side by side (Linux: under xvfb)
npm run e2e:serial    # the same checks in one app, in order
node scripts/screenshots.mts   # the README's screenshots, from a made-up demo vault
```

- `plugin/src/main.ts` is the plugin: strict TypeScript, bundled by esbuild (`scripts/build.mts`)
  into `dist/main.js`, unminified so errors on a phone point at readable code.
- `plugin/src/core.ts` holds its rules that need no Obsidian (the hierarchy, tasks and due dates,
  name clashes, what counts as a note, synthesis fingerprints). The plugin bundles it, and the vault
  checks and the reminders import the same file, so a vault is judged by one set of rules everywhere.
- Tests are TypeScript run directly by Node 26 (type stripping: erasable syntax only). Node 26 is
  needed for Temporal (reminders); in a cloud session `.claude/setup.sh` puts a pinned one on PATH.
- On a Mac, e2e uses a background copy of the installed Obsidian, which must be the version in `scripts/versions.json`.
  It never takes the keyboard focus, and your own Obsidian, its settings and vaults are not touched.
- e2e steps are in 4 groups, each starting from a fresh vault (`test/e2e.mts` › Sharding);
  `scripts/e2e-parallel.mts` runs one Obsidian per group, so a step may only use what earlier
  steps of its own group made. Waits are `settle()`: until the app is idle, never a fixed sleep.
- Dependencies are pinned exactly. Outside tests and builds, only `yaml` (check-vault) and `isomorphic-git` (the
  encrypted sync) run. PKS Hierarchy bundles no package; Sealed Sync bundles `isomorphic-git` and what it needs.
- Tool versions (Obsidian, gitleaks, Node) are pinned in `scripts/versions.json`, and the plugins we
  don't own (Roam Backlinks, BRAT) in `scripts/plugin-pins.json`: repo, full commit SHA, download URL
  and each file's SHA-256. `scripts/tools.mts` downloads them into `.tools/` and fails on a hash
  mismatch. To bump one, use the `plugin-upgrade` skill (`.claude/skills/`): `scripts/upgrade-plugin.mts` gathers the
  diff to audit, and installs only the files that were read.

## Vault tools

Everything a vault runs is code here, so a vault repo holds only notes and settings.

- **Reminders** (`reminders/`): a GitHub composite action. A task line ending in
  `due: YYYY-MM-DD [HH:MM]` sends an [ntfy](https://ntfy.sh) push on that day, then daily until
  it is checked off, and can mirror to a Google Calendar. A vault's workflow pins a release
  (`<release>` below is a tag from this repo's Releases page, such as `0.17.2`):

  ```yaml
  - uses: actions/checkout@v4
  - uses: jasonjckn/pks-app/reminders@<release>
    with:
      ntfy-topic: ${{ secrets.NTFY_TOPIC }}
      vault-name: my-vault
      time-zone: Europe/Berlin
  ```

  It reads the notes in `vault` (default: the workspace). For an encrypted vault, open it first with the
  action in `sealed/`, and pin both by full commit SHA, since they see the notes:

  ```yaml
  - uses: actions/checkout@<commit>
  - id: open
    uses: jasonjckn/pks-app/sealed@<commit>
    with:
      password: ${{ secrets.PKS_SEALED_PASSWORD }}
  - uses: jasonjckn/pks-app/reminders@<commit>
    with:
      vault: ${{ steps.open.outputs.vault }}
      ntfy-topic: ${{ secrets.NTFY_TOPIC }}
      vault-name: my-vault
      time-zone: Europe/Berlin
  ```

  Each run queues the alerts of the next 70 hours in ntfy with their exact times and cancels those whose task was
  finished or moved, so three scheduled runs a day are enough, and a run GitHub drops delays nothing.
  Dry run: `node reminders/reminders.mts --vault <vault> --dry-run`.
- **Media** (`media/media.mts`): tools for filing attachments, each installed on first use
  (cache `~/.cache/pks-media`): `ocr <file>` (Tesseract; PDFs with a text layer skip OCR),
  `preview <original> <out.jpg>` (JPEG, 800 px, under 150 KB; PDF page 1, HEIC, video frame) and
  `transcribe <audio> [--timestamps]` (English speech, NVIDIA Parakeet TDT 0.6B v2 through
  sherpa-onnx's Node addon, about 18x real time on 4 CPU cores). Needs ffmpeg, ImageMagick and
  poppler. `npm run media-selftest` runs them on real files (downloads the 480 MB model; not in CI).
- **`scripts/check-vault.mts <vault>`**: the vault's own rules (frontmatter is YAML Obsidian reads, every page has a parent, only
  Home is a root, no two pages share a name or alias, links name pages exactly (a link to a page that doesn't
  exist yet is allowed: Obsidian creates it when tapped), attachments exist, Routing table matches
  CLAUDE.md when the vault has one, source pages named `<Author> – <Title> (<date>)`, and, in a vault
  with a `.synthesis/` folder, a synthesis for every page that 2+ notes link to (`--synthesis-min`),
  each current: the same notes link to the page and their linking bullets match the fingerprints
  `scripts/synthesis-inputs.mts <vault> <page>` wrote; and, when there is a `.synthesis/_index.md`,
  that every page has a `summary:` and the index is what `build-index` makes).
- **`scripts/build-index.mts <vault>`**: writes `.synthesis/_index.md`, the catalog an agent reads
  first: every page on one line, in the hierarchy's order, as `- [[Page]] · summary · also: aliases
  · N notes · date`. It is made from each page's frontmatter (`summary:`, `aliases:`, `parent:`) and
  its synthesis file, so it can't drift from the pages; run it after adding, renaming or
  re-describing a page.
- **`scripts/install-plugin.mts --plugin <id> --vault <vault>`**: puts one of this repo's plugins into a vault that
  carries its own, and pins it to the commit it was built from. It lists what changed since the pinned commit, and
  installs only the commit you name as reviewed ([`docs/plugin-updates.md`](docs/plugin-updates.md)).
- **`scripts/check-public.mts <vault>`**: the privacy scan on this repo with the vault's page
  names as a denylist; run it before pushing here.

## Encrypted sync

`sealed/` keeps a vault in step through a repo that holds only encrypted files, so its host can't read the notes,
their names or the commit messages. Each device has its own readable Git history; what travels is `sealed/`, a folder
of encrypted Git packs that are only ever added or removed, so carrying it never needs a merge. How it works, and
what a killed or half-finished run leaves: the top of `sealed/engine.mts`. The key, the file format and what the
encryption doesn't protect: [`sealed/ENCRYPTION.md`](sealed/ENCRYPTION.md).
Turning an existing vault into an encrypted one, step by step: [`sealed/CONVERT.md`](sealed/CONVERT.md).

- **On a computer or in a cloud session**, `sealed/cli.mts`: `init` makes the password and the key file, `sync` runs
  from a timer, `open` unpacks a repo into a readable folder. Options and exit codes are at the top of the file.
  `sync --skip-ci-unless-due` marks a push that changes no open due task `[skip ci]`, so that GitHub starts no run for it.
- **In a GitHub Actions run**, the action `sealed/action.yml` opens a checkout of the encrypted repo into a folder of
  readable notes for the steps after it, such as Reminders above; the run's machine holds them until the job ends.
- **On a phone or tablet**, the Obsidian plugin Sealed Sync (`sealed/plugin/`, built into `dist-sealed/`; no release:
  `scripts/install-plugin.mts` puts it in the vault from a commit you reviewed). It makes no network request: another app, such as Working Copy, carries
  `sealed/`. On a computer it does nothing.
- **Tests**: `npm test` runs the rules and a short round of the scenarios (three devices, offline edits, kills at any
  point); `npm run sealed-scenarios` is the long round, several minutes, to run after any change to the engine or to
  `sealed/plugin/vault-fs.mts`; `npm run e2e` includes the plugin in the real Obsidian.
- Losing the password loses the encrypted copy for good. What remains is each device's own readable notes.

## Release

Bump `version` in `manifest.json` and push to `main`. CI (`.github/workflows/ci.yml`) runs the
checks and e2e in parallel; when both pass and no release has that version, it publishes one
(tag = version, no `v`) with the `dist/` the checks built and notes from the commits since the
previous release (`scripts/release-notes.mts`). Without a version bump, a push releases nothing. A push that changes nothing e2e loads (vault scripts, docs, unit tests) passes e2e at once
(`scripts/e2e-needed.mts` compares it with the last passing run).

## Privacy

This repo is public. Guards, fastest first:

1. `scripts/privacy-scan.mts`: fixed rules for personal data (emails, phone numbers, SSNs, card
   and account numbers), secrets, private links (Drive, calendar ids, ntfy topics, home paths)
   and vault-shaped files (`Pages/`, `Daily/`, images outside `docs/`, a vault's workspace or plugin
   settings).
   `--denylist F` adds a vault's own names; mark a deliberate fake example with `privacy-ok`.
2. gitleaks (pinned), for secrets.
3. The pre-commit hook (`.githooks/`, turned on by setup) runs both on staged files, with
   `.privacy-denylist` (git-ignored) when present. CI runs both on every push.
4. A vault can scan this repo against its own page names before pushing to it; Claude also runs
   the `pii-scan` agent on the commits before pushing, for what no pattern can catch.

Test pages (`test/e2e-vault/`) and examples use made-up people and companies.
