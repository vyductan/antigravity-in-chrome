# Antigravity in Chrome — Agent Guide

Public MIT open-source repository. Keep all repo files, UI text, and docs strictly English.

## Navigation

- [CODING_STANDARDS.md](./CODING_STANDARDS.md): review-stage judgement-call standards (read during `/code-review`, not upfront).
- [scripts/check-invariants.mjs](./scripts/check-invariants.mjs): deterministic checks enforced by `pnpm run check`.
- Internal Vietnamese research & competitor notes live outside this repo at `/Users/vyductan/Developer/vyductan/docs/domains/antigravity-in-chrome/`.

### Codebase map

- `src/bridge/`: local HMAC hub (`hub.ts`), config/uploads (`config.ts`), and 25 MCP tools (`mcp.ts`).
- `src/extension/bg/`: MV3 service worker modules (`state.ts` -> `bridge.ts` -> `sessions.ts` -> `actions.ts`), registered in `src/extension/background.ts`.
- `src/extension/{cdp,overlay,sidepanel,offscreen}.ts`: CDP actions, injected page overlay/cursor, Side Panel UI, and keep-alive offscreen doc.
- `src/shared/`: pure policy/UX/protocol helpers tested directly in `test/*.test.mjs`.

## Workflow

1. After editing TypeScript, HTML/CSS, manifest, or plugin files, run `pnpm run check` (`typecheck` + `build` + `test` + `check:invariants`).
2. When modifying `plugin/`, `scripts/install-plugin.mjs`, or MCP schemas, run `pnpm run install-plugin` to sync `~/.gemini/config/plugins/antigravity-in-chrome/`.
3. Use `pnpm run build` instead of `rm -rf dist` so `dist/extension/local-secret.json` is preserved.
4. When extension files (`src/extension/` or `public/`) change, remind the user to click **Reload (↻)** in `chrome://extensions`; after reload, verify live health via `node dist/bridge/index.js --health` or `browser_open_tab` + `browser_diagnostics`.
