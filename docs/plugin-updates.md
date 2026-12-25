# How plugin updates reach a vault

Two ways to keep PKS Hierarchy up to date. Use one, not both: BRAT would overwrite what the vault carries.

| | BRAT | Through the vault |
|---|---|---|
| Who decides a version runs | whoever can publish a release here | whoever can write to the vault, one commit at a time |
| How it reaches a device | each device downloads the newest GitHub release | the vault's own sync, like a note |
| When it runs | within minutes of opening Obsidian, no restart | after the sync, at Obsidian's next restart |
| What checks the files | nothing | SHA-256 pins, by `scripts/check-vault.mts` |
| Work per update | none | review the changes, then install |
| Good for | most vaults; what `new-vault` sets up | a vault that syncs `.obsidian/plugins` and holds notes you'd rather guard |

An Obsidian plugin isn't sandboxed: it can read every note and use the network, and on a computer also read
other files and run programs. So the question behind both is who can put code on your devices.

## BRAT

[BRAT](https://github.com/TfTHacker/obsidian42-brat) is a community plugin that installs plugins from GitHub releases.

1. A new `version` in `manifest.json` on `main` makes CI publish a release (README › Release).
2. BRAT on each device sees the newer release, downloads its files over the installed ones and reloads the plugin.

BRAT itself checks once, a minute after Obsidian starts. PKS Hierarchy asks it sooner: 10 seconds after start and
on each return to the app, at most every 5 minutes (`checkUpdates()` in `plugin/src/main.ts`).

What you trust: everyone who can push or publish here, the CI run and its npm packages and GitHub Actions, the
release's files (nothing compares them with the source), and BRAT, which has the same access as any plugin.

## Through the vault

For a vault whose sync carries `.obsidian/plugins`. The plugin's files are part of the vault, built from a commit
you chose, and `.obsidian/plugin-pins.json` records that commit and each file's SHA-256. Sealed Sync, which has no
releases, is also installed by copying a build into the vault.

1. **Review** what changed since the pinned commit: `git diff <pinned commit> <new commit>`. For commits you didn't
   write, do this before checking them out or running anything from them.
2. **Build** at the new commit, in a clean checkout: `npm ci && npm run build`.
3. **Copy** `main.js`, `manifest.json` and `styles.css` from `dist/` into `<vault>/.obsidian/plugins/pks-hierarchy/`.
4. **Pin** them: the `pks-hierarchy` entry in `<vault>/.obsidian/plugin-pins.json` (hashes: `shasum -a 256 dist/*`):

   ```json
   "pks-hierarchy": {
     "repo": "https://github.com/jasonjckn/pks-app",
     "commit": "<full SHA>",
     "from": "https://github.com/jasonjckn/pks-app/tree/<full SHA>",
     "files": { "main.js": "<sha256>", "manifest.json": "<sha256>", "styles.css": "<sha256>" }
   }
   ```
5. **Check**: `node scripts/check-vault.mts <vault>` fails if a pinned file differs.
6. Let the vault sync, then restart Obsidian on each device. It reads a plugin's code only when it starts or when
   the plugin is turned on.

When moving from BRAT, also remove BRAT from the vault, or it keeps installing releases over the pinned files.

**Planned, not built yet:** one command for steps 2 to 4, which lists the changes since the pinned commit and
installs only the commit named as reviewed.

What you trust: whoever can write to the vault, that the review was really done, and the npm packages on the
machine that builds (pinned by `package-lock.json`). It doesn't protect other code a vault runs from this repo,
such as the sync program or the reminders action: pin those to a full commit SHA too.

**Not done on purpose:** the plugin doesn't reload itself when its files change, and nothing polls for new
versions. That would be a second BRAT to maintain; if you want it, use BRAT.
