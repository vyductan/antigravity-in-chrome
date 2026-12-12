---
name: antigravity-in-chrome
description: Operate the user's live Google Chrome browser through the Antigravity in Chrome extension (session-named Tab Groups, auto-hiding overlay, Fitts's Law curved cursor, snapshots, diagnostics, and single-roundtrip batch execution). Use when the user asks to browse or test inside their signed-in Chrome browser or localhost tabs.
---

# Antigravity in Chrome — Live Browser Control

Use `browser_*` tools to operate the user's live Chrome browser inside session-scoped Chrome Tab Groups.

## Cross-Tool Workflow

1. **Discover & reuse before opening new tabs**:
   - Call `browser_status` or `browser_list_tabs` (with `urlFilter` / `controlledOnly` when many tabs are open) first to check connected Chrome profiles (`agp_*`) and inspect tabs you can reuse.
   - Supply a concise `groupTitle` (2–4 words) on your first tab action so Chrome labels the Tab Group by task (`⌛` working, `🔔` waiting for user, `✅` finished).
   - Keep tab count minimal: `browser_open_tab` automatically reuses an idle blank or same-origin tab in your session unless `newTab: true` is needed for parallel pages.
2. **Choose the right inspection tool**:
   - Use `browser_get_page_text` for reading articles or long docs (much lighter on tokens than a full snapshot).
   - Use `browser_snapshot` when you need `[e1]..[eN]` element refs and coordinates to click, drag, or type (use `selector`, `inViewportOnly`, or `textFilter` to focus large pages).
   - Use `browser_screenshot` for visual verification (overlay hides automatically during capture) and `browser_diagnostics` (with optional `includeSuccessPrefix` such as `"/api/"`) to verify both errors and completed API calls.
3. **Act efficiently & batch multi-step flows**:
   - Chain predictable flows (`navigate` -> `wait` -> `click` -> `drag` -> `type` -> `snapshot`) into a single `browser_batch` call instead of one turn per step.
   - Respect `warning: "TAB_NOT_ACTIVE"` from `browser_click` when background-tab listeners ignore synthetic clicks.
   - Run browser calls **sequentially per `tabId`** (never invoke `browser_batch` and `browser_screenshot` in parallel on the same tab — concurrent CDP commands can detach the debugger), and ensure the target tab is `active: true` before `scroll`, `hover`, or `click`.
4. **Co-control, cleanup & handoff**:
   - Call `browser_request_human_takeover` for login, 2FA, CAPTCHA, or payment; avoid interrupting normal user interaction on non-gated pages.
   - End cleanly: remove throwaway tabs via `browser_close_tab` or `browser_finish_task(..., closeTabs: true)`, or mark completion with `browser_finish_task`.
