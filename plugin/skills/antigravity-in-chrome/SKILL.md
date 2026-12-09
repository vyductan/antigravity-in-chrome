---
name: antigravity-in-chrome
description: Operate the user's live Google Chrome browser through the Antigravity in Chrome extension (Antigravity Tab Group, glowing top indicator bar, animated virtual cursor, compact AXTree snapshots, diagnostics, and single-roundtrip batch execution). Use when the user asks to browse or test inside their signed-in Chrome browser or localhost tabs.
---

# Antigravity in Chrome — Live Browser Control

Use the `antigravity-in-chrome` MCP tools (`browser_*`) to control the user's live Chrome browser visibly inside the **`Antigravity`** Tab Group.

## Workflow

1. **Discover state & tabs**:
   - Call `browser_status` or `browser_list_tabs` first to check connected Chrome profiles and locate an open tab (or shareable tab).
   - If multiple Chrome profiles are connected, pass `profileId` (or ask the user which profile to target / pin default in the Side Panel).
2. **Attach or open in Tab Group**:
   - Call `browser_open_tab` to open a new URL directly inside the `Antigravity` Tab Group, OR `browser_attach_tab` to attach to an existing logged-in tab (the user can also press `Alt+Shift+A` / `Option+Shift+A` in Chrome).
3. **Inspect efficiently**:
   - Call `browser_snapshot` (with `interactiveOnly: true` or a CSS `selector` container) to retrieve compact `[e1]..[eN]` element refs and coordinates. Password values are automatically redacted.
   - Call `browser_screenshot` when visual layout verification is needed.
   - Call `browser_diagnostics` to inspect console errors/exceptions and failed network requests (`>= 400`).
4. **Act & batch multi-step flows**:
   - Use `browser_click`, `browser_hover`, `browser_type` (uses `auto` mode with React native-setter fallback for React Hook Form inputs), `browser_press_key`, `browser_scroll`, `browser_select_option`, and `browser_upload_file` (files must be placed in `~/.gemini/antigravity-in-chrome/uploads`).
   - Prefer **`browser_batch`** to combine `navigate -> wait -> type -> click -> wait -> snapshot` into a single turn when executing predictable multi-step flows.
   - Note: `browser_evaluate` only executes when the user has explicitly turned on **Allow JS Evaluate** in the Side Panel.
5. **Human takeover & wrap-up**:
   - Call `browser_request_human_takeover(tabId, reason)` whenever login, 2FA, CAPTCHA, or payment is needed; this activates the tab, shows **"You are in control"**, and waits until the user clicks **Done**.
   - If the user clicks **Pause**, clicks the shield, presses `Esc`, or drags the tab out of the `Antigravity` group, automation pauses/revokes immediately.
   - Call `browser_finish_task` when done (with `detach: true` if the user wants the indicator overlay removed immediately).
