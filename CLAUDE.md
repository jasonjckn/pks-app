# pks-app

The PKS Hierarchy Obsidian plugin, its tests and the vault template. Public repo: README.md says
how it builds, tests, releases and guards privacy; read it before changing any of those.

- Never put anything from a vault here: no real names, notes, dates, places, links or settings.
  Examples and test pages are made up (people like "Sam Rivera", companies like "Globex").
- Before every push: `npm test`, `npm run e2e` when the plugin changed (every check passes; CI
  won't release otherwise), the privacy scan with the vault's denylist when a vault is at hand,
  then the `pii-scan` agent on the commits being pushed.
- 100% TypeScript: no JS or shell except the one-line launchers Git and the environment need
  (`.githooks/pre-commit`, `.claude/setup.sh`). Vault repos hold no code: whatever a vault runs
  (reminders, vault checks, media tools, sync) lives here, generic, configured by inputs.
- Plugin code: strict TypeScript in `plugin/src/main.ts`. A rule that needs no Obsidian goes in
  `plugin/src/core.ts`, which scripts and reminders import too: never write such a rule twice.
  Tooling, tests and `core.ts` are erasable-syntax TS run by Node, with JSDoc or TS types on everything new.
- A user-visible plugin change bumps `version` in `manifest.json` (semver), which releases it.
  A vault that carries the plugin without BRAT gets each release by `scripts/install-plugin.mts`
  (docs/plugin-updates.md), run by whoever released; the vault's own rules say when.
