# Antigravity in Chrome — Agent Guide

Public MIT open-source repository. Keep all repo files, UI text, and docs strictly English.

## Navigation

- [CODING_STANDARDS.md](./CODING_STANDARDS.md): review-stage judgement-call standards (read during `/code-review`, not upfront).
- [scripts/check-invariants.mjs](./scripts/check-invariants.mjs): deterministic checks enforced by `pnpm run check`.
- Internal Vietnamese research & competitor notes live outside this repo at `/Users/vyductan/Developer/vyductan/docs/domains/antigravity-in-chrome/`.

## Workflow

1. After editing TypeScript, HTML/CSS, manifest, or plugin files, run `pnpm run check` (`typecheck` + `build` + `test` + `check:invariants`).
2. When modifying `plugin/`, `scripts/install-plugin.mjs`, or MCP schemas, run `pnpm run install-plugin` to sync `~/.gemini/config/plugins/antigravity-in-chrome/`.
3. Preserve `dist/extension/local-secret.json`; never commit `dist/` or secrets.
4. When extension files (`src/extension/` or `public/`) change, remind the user to click **Reload (↻)** in `chrome://extensions`.
