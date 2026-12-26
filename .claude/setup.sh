#!/bin/sh
# A cloud environment's setup script may run every cloned repo's .claude/setup.sh; the setup itself
# is TypeScript.
exec node "$(dirname "$0")/../scripts/setup.mts"
