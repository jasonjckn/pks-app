# Turning a readable vault into an encrypted one

For a vault in a Git repo, on a Mac and an iPhone, using this program. The old repo and folders stay untouched until
the last step, so you can go back at any point before it. How the encryption works: [`ENCRYPTION.md`](ENCRYPTION.md).

You need Node 26, Git, and on the phone Obsidian, Working Copy (with push unlocked) and Shortcuts. The notes come
along as they are now; their old history stays in the old repo.

## 1. Freeze the old vault

Send every edit from every device, then switch the old syncing off: the Mac's timer and the phone's Shortcuts. From
here until step 3 is done, don't edit. Tag the old repo and keep a backup outside its host:

```sh
OLD=~/vault NEW=~/vault-sealed REPO=git@github.com:you/vault-sealed.git APP=~/pks-app   # yours
git -C "$OLD" status --short      # must print nothing
git -C "$OLD" tag before-encrypted-sync && git -C "$OLD" push origin before-encrypted-sync
git -C "$OLD" bundle create "$OLD-backup.bundle" --all
```

## 2. The new vault on the Mac

Make a new, empty, private repo (`REPO`). Then copy the notes, add the phone's plugin, make the password and send:

```sh
(cd "$APP" && npm ci && node scripts/build.mts)
mkdir "$NEW" && git -C "$OLD" archive HEAD | tar -x -C "$NEW"
mkdir -p "$NEW/.obsidian/plugins/sealed-sync"
cp "$APP"/dist-sealed/{main.js,manifest.json} "$NEW/.obsidian/plugins/sealed-sync/"
git clone "$REPO" "$NEW/sealed"
node "$APP/sealed/cli.mts" init --vault "$NEW"
```

- Add `"sealed-sync"` to the list in `.obsidian/community-plugins.json`, and `.obsidian/workspace*.json` to the
  vault's `.gitignore`: what `.gitignore` names isn't synced.
- `init` puts the password in the keychain item `pks-sealed`. **Copy it into your password manager now.** There can be
  one such vault per Mac account.

Send it, then open a second copy from the repo and compare. `diff` must print nothing:

```sh
node "$APP/sealed/cli.mts" sync --vault "$NEW" --leave
node "$APP/sealed/cli.mts" open --repo "$REPO" --dir "$NEW-check"
diff -r --exclude=sealed "$NEW" "$NEW-check" && rm -r "$NEW-check"
```

## 3. Keep the Mac in step

Run `sync --vault "$NEW"` every minute (a LaunchAgent), and with `--leave` when you leave Obsidian. Use one lock
(`lockf`) for both. Then open `$NEW` as a vault in Obsidian and close the old one.

## 4. The phone

1. **Starter vault:** make a folder with the new vault's name that holds only an empty `sealed/` and a copy of its
   `.obsidian/`, without `workspace*.json`. Zip it, send it to the phone, and unzip it in Files into On My iPhone ›
   Obsidian. That folder shows only once Obsidian has a vault stored on the phone. Not iCloud: it would hold a
   readable copy.
2. **Working Copy:** clone the new repo, then link it (the repo's name › Link Repository to › Directory) to the
   vault's `sealed` folder, never to the vault itself.
3. **Shortcuts**, two automations that run without asking: when Obsidian opens, Pull; when it closes, Wait 3 seconds,
   Commit (changed and new files, don't fail when there is nothing), Pull, Push. The wait is for the plugin, which
   encrypts 1 to 2 seconds after Obsidian closes.
4. **Obsidian:** open the vault, trust its plugins, and enter the password in Settings › Sealed Sync. The notes appear.

## 5. Check, then wait

- A line typed on the phone reaches the Mac by itself, and one typed on the Mac reaches the phone.
- Search the new repo's files and history for the name of one of your notes: nothing.
- Whatever else read the old repo (workflows, cloud sessions) needs a new source: `open` with `PKS_SEALED_PASSWORD`
  set, or a readable copy that `sync --mirror` pushes. Such a copy gives up the privacy wherever it goes.

**The old repo still holds readable notes, so nothing is private yet.** Use the new vault for a few weeks. Then delete
the old repo, its readable branches and the old vault folders, iCloud's included. That step can't be undone.

**Going back before that:** copy the notes from the new vault into the old one, commit, and switch the old syncing on.
