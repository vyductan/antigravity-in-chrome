---
name: antigravity-in-chrome
description: Operate the user's live Google Chrome browser through the Antigravity in Chrome extension (Antigravity Tab Group, glowing top indicator bar, animated virtual cursor, compact AXTree snapshots, diagnostics, and single-roundtrip batch execution). Use when the user asks to browse or test inside their signed-in Chrome browser or localhost tabs.
---

# Antigravity in Chrome — Live Browser Control

Use the `antigravity-in-chrome` MCP tools (`browser_*`) to control the user's live Chrome browser visibly inside a session **Chrome Tab Group**.

## Workflow

1. **Discover state & tabs**:
   - Call `browser_status` or `browser_list_tabs` first to check connected Chrome profiles and find any existing controlled tab you can reuse.
   - If multiple Chrome profiles are connected, pass `profileId` (or ask the user which profile to target / pin default in the Side Panel).
2. **Reuse or open inside a session-named Tab Group**:
   - Pass a concise `groupTitle` (2–4 words, e.g. `"Checkout Fix"`, `"GitHub PR Review"`) on your first `browser_open_tab`, `browser_attach_tab`, or `browser_navigate` call so Chrome labels the Tab Group by task and automatically prefixes status (`⌛` working, `🔔` waiting for user, `✅` finished).
   - **Prefer reusing tabs**: `browser_open_tab` automatically reuses an idle blank or same-origin tab in your session unless you pass `newTab: true`. Use `browser_navigate` to keep navigating inside an existing tab rather than spawning clutter.
   - Or call `browser_attach_tab` to attach to an existing logged-in tab (the user can also press `Alt+Shift+A` / `Option+Shift+A` in Chrome).
3. **Inspect efficiently**:
   - Call `browser_get_page_text` when you only need clean readable text from articles or long documentation (uses far fewer tokens than a full snapshot).
   - Call `browser_snapshot` (with `interactiveOnly: true` or a CSS `selector` container) to retrieve compact `[e1]..[eN]` element refs and coordinates for interaction. Password values are automatically redacted.
   - Call `browser_screenshot` when visual layout verification is needed (the indicator overlay automatically hides during capture for clean screenshots).
   - Call `browser_diagnostics` to inspect console errors/exceptions and failed network requests (`>= 400`).
4. **Act & batch multi-step flows**:
   - Use `browser_click`, `browser_hover`, `browser_drag`, `browser_type` (uses `auto` mode with React native-setter fallback for React Hook Form inputs), `browser_press_key`, `browser_scroll`, `browser_select_option`, `browser_upload_file` (files must be placed in `~/.gemini/antigravity-in-chrome/uploads`), and `browser_resize_window` (for responsive viewport testing). If `browser_click` returns `tabActive: false` / `warning: "TAB_NOT_ACTIVE"`, surface or focus the tab before retrying clicks.
   - Prefer **`browser_batch`** to combine `navigate -> wait -> click -> drag -> type -> snapshot` into a single turn when executing predictable multi-step flows.
   - Note: `browser_evaluate` only executes when the user has explicitly turned on **Allow JS Evaluate** in the Side Panel.
5. **Seamless co-control, cleanup & human handoff**:
   - The page is never locked — the overlay only appears while working (with a Top/Bottom dock toggle and active tab favicon badge) and automatically hides when idle so the user can browse normally without obstruction.
   - Call `browser_request_human_takeover(tabId, reason)` whenever login, 2FA, CAPTCHA, or payment is needed; this focuses the tab, prefixes the Tab Group with `🔔`, shows **"Your turn"**, and waits until the user clicks **Done**.
   - If the user clicks **Stop** on the indicator bar/Side Panel or presses the global Stop shortcut (`Alt+Shift+X` / `Option+Shift+X`), any active action/batch aborts immediately (`ACTION_STOPPED`). Dragging a tab out of the Tab Group or clicking `×` detaches automation immediately.
   - Clean up when done: close throwaway tabs with `browser_close_tab` or `browser_finish_task({ summary, closeTabs: true })`, or mark completion with `browser_finish_task({ summary })` (adds `✅` on the Tab Group and auto-hides the banner shortly after).
