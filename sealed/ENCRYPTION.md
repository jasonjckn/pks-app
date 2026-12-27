# How the encryption works

Every file that leaves a device is encrypted there first, with a key made from one password. The host of the repo
(such as GitHub) and the app that carries `sealed/` never get the password or the key. The code is the "sealing" part
of `engine.mts`; it uses only the platform's own Web Crypto. What syncing does with the files is at the top of the
same file.

## From password to key

1. `cli.mts init` makes the password: 160 random bits, written as 8 groups of 4 characters (`xxxx-xxxx-…`). The dashes
   count: it must be entered exactly.
2. PBKDF2 with SHA-256, a random 16-byte salt and 600,000 rounds turns it into a 256-bit AES key. The rounds slow down
   guessing; with a password this long, guessing is hopeless anyway.
3. `sealed/key.json` holds the round count, the salt and `check`, a known text encrypted with the key. None of it is
   secret. Every device derives the same key from it, and tells a wrong password by `check` not opening. The file
   isn't trusted: fewer than 100,000 rounds or more than 10,000,000 are refused.

The password is kept in the macOS keychain (item `pks-sealed`), in Obsidian's secret storage on a phone, or in the
environment variable `PKS_SEALED_PASSWORD`. The key is kept in memory only.

## A sealed file

`sealed/<32 random hex digits>.sgb`, never changed once written:

| Bytes | What |
|---|---|
| 12 | nonce, random for each file |
| the rest, but 16 | the content, encrypted with AES-256-GCM |
| last 16 | GCM's tag |

The file's own name is authenticated along with the content (as GCM's additional data), so a file that was changed, cut
short, renamed or swapped with another doesn't open. It is reported and left aside, and nothing from it is used.

The content, once decrypted: a 4-byte big-endian length, a JSON header of that length (which commits the file holds
and which it needs), then an ordinary Git pack with the notes, their names, the history and the commit messages.

`check` in `key.json` has the same layout, in base64, with `key.json` as its name and `sealed-key-check-v1` as content.

## What it doesn't protect

- **What the host sees:** how many files there are, their sizes, when each was sent and by which Git author, and the
  outer commit messages, which are fixed texts such as `sync`. With `sync --skip-ci-unless-due` they also tell which
  syncs changed an open due task. Sizes aren't padded, so they hint at how much was written.
- **The devices:** each has the notes and their history in the clear, so its own disk encryption, lock and backups
  protect them. So does whoever `--mirror` sends the readable copy to.
- **Withheld files:** someone who can write to the repo can't read or forge notes, but can delete files or put back an
  old state. A device that had read a missing file notices and sends everything again; a new device can't tell.
- **Who wrote what:** every device has the same key, so a file proves only that its writer had the password.
- **A leaked password:** it opens everything ever sent, old files in the Git history included. There is no command to
  change it: make a new repo with a new password from a device that has the notes, then delete the old repo.
- **A lost password:** nobody can open the repo. What remains is each device's readable notes.

## Opening a file without this program

Shows the header; the Git pack follows it. Usage: `node open.mjs sealed/<name>.sgb`, with `PKS_SEALED_PASSWORD` set.

```js
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
const file = process.argv[2], data = readFileSync(file);
const { salt, iterations } = JSON.parse(readFileSync(join(dirname(file), "key.json"), "utf8"));
const key = pbkdf2Sync(process.env.PKS_SEALED_PASSWORD, Buffer.from(salt, "base64"), iterations, 32, "sha256");
const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
d.setAAD(Buffer.from(basename(file))).setAuthTag(data.subarray(-16));
const plain = Buffer.concat([d.update(data.subarray(12, -16)), d.final()]);
const end = 4 + plain.readUInt32BE(0);
console.log(plain.toString("utf8", 4, end), plain.toString("latin1", end, end + 4)); // the pack starts with PACK
```
