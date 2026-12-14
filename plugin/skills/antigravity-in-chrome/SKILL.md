---
name: antigravity-in-chrome
description: Control the user's live signed-in Chrome browser via browser_* MCP tools. Use when browsing, testing localhost or web apps, inspecting DOM/console/network diagnostics, or taking screenshots in Chrome.
---

# Antigravity in Chrome — Live Browser Control

Use `browser_*` tools to operate the user's live Chrome browser inside session-scoped Chrome Tab Groups.

## Cross-Tool Workflow

1. **Discover & reuse before opening new tabs**:
   - Call `browser_status({ logLimit: 3 })` first to check connected Chrome profiles (`agp_*`) and active controlled tabs; use `browser_list_tabs` with `urlFilter` / `controlledOnly` when discovering uncontrolled tabs.
   - Supply a concise `groupTitle` (2–4 words) on your first tab action so Chrome labels the Tab Group by task (`⌛` working, `🔔` waiting for user, `✅` finished).
   - Keep tab count minimal: `browser_open_tab` opens in the background by default (`active: false`), reuses an idle blank or same-origin tab unless `newTab: true` is needed, and skips reloading when the reused tab is already at the exact URL (unless `reload: true`). If `browser_click` warns `TAB_NOT_ACTIVE`, retry with `browser_click({ tabId, ref, focus: true })` or attach with `active: true`.
2. **Choose the right inspection tool**:
   - Use `browser_get_page_text` for reading articles or long docs (much lighter on tokens than a full snapshot).
   - Use `browser_snapshot` when you need `[e1]..[eN]` element refs and coordinates to click, drag, or type — always scope it with `inViewportOnly: true`, `selector`, or `maxNodes` (e.g. `60`) so output stays compact and inline rather than spilling to disk.
   - Use `browser_screenshot` for visual verification (overlay hides automatically during capture) and `browser_diagnostics` (with optional `includeSuccessPrefix` such as `"/api/"`) to verify page errors and completed API calls; third-party `chrome-extension://` console errors are filtered by default (set `includeExtensionErrors: true` to inspect them).
3. **Act efficiently & batch multi-step flows**:
   - Chain predictable flows (`navigate` -> `wait` -> `click` -> `drag` -> `type` -> `snapshot`) into a single `browser_batch` call instead of one turn per step:
     ```json
     browser_batch({ tabId, steps: [{ action: "click", ref: "e2", focus: true }, { action: "wait", ms: 250 }, { action: "snapshot", inViewportOnly: true }] })
     ```
   - Run browser calls **sequentially per `tabId`** (never invoke `browser_batch` and `browser_screenshot` in parallel on the same tab — concurrent CDP commands can detach the debugger).
4. **Cleanup & handoff**:
   - End cleanly: remove throwaway tabs via `browser_close_tab` or `browser_finish_task(..., closeTabs: true)`, or mark completion with `browser_finish_task`.
