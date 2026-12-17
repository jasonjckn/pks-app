#!/usr/bin/env bash
# Download the pinned tools in scripts/versions.json into .tools/ (git-ignored), each once:
# the Obsidian desktop app (e2e), Roam Backlinks (e2e vault), BRAT (new vaults) and gitleaks
# (privacy scan). CI caches .tools/ keyed on versions.json and this file, so a cache hit skips it all.
# Needs github.com and its release downloads.
set -euo pipefail
cd "$(dirname "$0")/.."
v() { node -p "require('./scripts/versions.json')['$1']"; }
mkdir -p .tools
get() { curl -fsSL --retry 3 -o "$2" "$1"; }

O=$(v obsidian)
if [ "$(cat .tools/obsidian-app/.version 2>/dev/null)" != "$O" ]; then
  echo "== Obsidian $O"
  get "https://github.com/obsidianmd/obsidian-releases/releases/download/v$O/Obsidian-$O.AppImage" .tools/Obsidian.AppImage
  chmod +x .tools/Obsidian.AppImage
  (cd .tools && ./Obsidian.AppImage --appimage-extract >/dev/null && rm -rf obsidian-app && mv squashfs-root obsidian-app && rm Obsidian.AppImage)
  echo "$O" > .tools/obsidian-app/.version
fi

plugin() { # plugin <dir> <owner/repo> <tag>: the three release files an Obsidian plugin ships
  if [ "$(cat ".tools/$1/.version" 2>/dev/null)" != "$3" ]; then
    echo "== $1 $3"; mkdir -p ".tools/$1"
    for f in main.js manifest.json styles.css; do get "https://github.com/$2/releases/download/$3/$f" ".tools/$1/$f"; done
    echo "$3" > ".tools/$1/.version"
  fi
}
plugin roam-backlinks matsurimw/roam-backlinks "$(v roam-backlinks)"
plugin brat tfthacker/obsidian42-brat "$(v brat)"

G=$(v gitleaks)
if [ "$(.tools/gitleaks version 2>/dev/null)" != "$G" ]; then
  echo "== gitleaks $G"
  curl -fsSL --retry 3 "https://github.com/gitleaks/gitleaks/releases/download/v$G/gitleaks_${G}_linux_x64.tar.gz" | tar -xz -C .tools gitleaks
fi
echo "tools ok: obsidian $O, roam-backlinks $(v roam-backlinks), brat $(v brat), gitleaks $G"
