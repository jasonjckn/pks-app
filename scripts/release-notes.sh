#!/usr/bin/env bash
# release-notes.sh PREV_TAG NEW_VERSION: Markdown notes for a release, from the commits since
# PREV_TAG (all commits when it is empty). Each commit subject, with its short SHA; commits that
# only touched docs, tests or CI are listed under "Other". CI writes notes.md with this.
set -euo pipefail
prev="${1:-}"; new="$2"
range="${prev:+$prev..}HEAD"
repo="${GITHUB_REPOSITORY:-jasonjckn/pks-app}"
app=(); other=()
while IFS=$'\t' read -r sha subject; do
  line="- $subject ([${sha:0:7}](https://github.com/$repo/commit/$sha))"
  if git diff-tree --no-commit-id --name-only -r "$sha" | grep -qE '^(plugin/|manifest\.json$|template/|scripts/new-vault)'; then app+=("$line"); else other+=("$line"); fi
done < <(git log --no-merges --format='%H%x09%s' "$range")
echo "PKS Hierarchy $new. Install or update with BRAT (\`jasonjckn/pks-app\`), or copy main.js, manifest.json and styles.css into \`.obsidian/plugins/pks-hierarchy/\`."
echo
if [ ${#app[@]} -gt 0 ]; then echo "## Changes"; printf '%s\n' "${app[@]}"; echo; fi
if [ ${#other[@]} -gt 0 ]; then echo "## Other"; printf '%s\n' "${other[@]}"; echo; fi
[ -n "$prev" ] && echo "**Full changelog**: https://github.com/$repo/compare/$prev...$new"
exit 0
