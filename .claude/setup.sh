#!/usr/bin/env bash
# Setup for Claude Code cloud sessions, run by the environment's generic setup script (every
# cloned repo's .claude/setup.sh; see jasonjckn/dotclaude's README). Installs a headless display
# and Electron's libraries, the npm packages, the pinned tools (scripts/tools.sh) and the
# pre-commit privacy hook. Needs network: package managers, github.com and its release downloads.
set -uo pipefail
cd "$(dirname "$0")/.."

SUDO=""; if [ "$(id -u)" != "0" ] && command -v sudo >/dev/null; then SUDO="sudo -n"; fi
echo "== system packages"
if command -v apt-get >/dev/null && ! command -v xvfb-run >/dev/null; then
  $SUDO apt-get update -qq || true
  for pkg in xvfb xauth libnss3 libgbm1 libgtk-3-0 libxss1 libasound2t64 libasound2 libdrm2 libxkbcommon0 libsecret-1-0; do
    $SUDO apt-get install -y -qq "$pkg" >/dev/null 2>&1 || echo "  (skipped $pkg)"
  done
fi
command -v xvfb-run >/dev/null && echo "  xvfb-run ok" || echo "  WARNING: xvfb-run missing; e2e will fail"

echo "== node packages"
npm ci --no-audit --no-fund --silent && echo "  ok"
scripts/tools.sh
git config core.hooksPath .githooks && echo "== pre-commit privacy hook on"
echo "== done. Run: npm test && npm run e2e"
