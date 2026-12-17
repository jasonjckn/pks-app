#!/bin/sh
# The environment's setup script runs every cloned repo's .claude/setup.sh (see jasonjckn/dotclaude's
# README); the setup itself is TypeScript.
exec node "$(dirname "$0")/../scripts/setup.mts"
