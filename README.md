# Antigravity in Chrome

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![MCP](https://img.shields.io/badge/Protocol-MCP%20(stdio)-06b6d4)](https://modelcontextprotocol.io/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

Operate your live, signed-in Google Chrome browser from **Antigravity** — featuring a dedicated `Antigravity` Tab Group, glowing viewport border, top takeover indicator bar, smooth animated virtual cursor, and a hardened local HMAC-authenticated MCP bridge.

---

## Live Demo Screenshots

![Antigravity in Chrome controlling a live React app with glowing border, top indicator bar, and animated virtual cursor](./docs/images/01-active-control.png)

![Antigravity in Chrome browsing documentation with virtual cursor and takeover indicator](./docs/images/02-docs-browsing.png)

---

## Highlights

- **Dedicated `Antigravity` Tab Group**: Every controlled tab is grouped under a customizable `Antigravity` Chrome Tab Group. Dragging a tab out of the group immediately revokes automation control and detaches the debugger.
- **Glowing Indicator Bar & Virtual Cursor**: Controlled pages display a glowing border, a top indicator pill (**"Antigravity is controlling this tab"**) with **Pause**, **Done**, and **Detach (`×`)** controls, plus a smooth animated pointer with click-ripple feedback.
- **Instant Human Takeover**: Click anywhere on the protective shield or press `Esc` to take control immediately. `browser_request_human_takeover` cleanly pauses automation and hands the tab back to you for logins, 2FA, CAPTCHAs, or payments.
- **Multi-Profile Routing & Multiplexing**: Run multiple Chrome profiles simultaneously (`agp_xxxxxxxx` IDs), pin a default profile from the Side Panel, and connect multiple Antigravity sessions to the same local hub.
- **Single-Roundtrip `browser_batch` & Diagnostics**: Chain `navigate -> wait -> click -> type -> snapshot` in one turn (aborting immediately if you pause or detach), inspect console errors and failed network requests (`>= 400`), and attach files safely via CDP `DOM.setFileInputFiles`.
- **On-Demand `chrome.debugger` & React Support**: Automatically detaches `chrome.debugger` after idle inactivity (`30s` default) to minimize Chrome's debug banner, and falls back to native React value setters when CDP typing does not stick on controlled inputs.

---

## Architecture

```mermaid
flowchart LR
  subgraph Chrome["Google Chrome (1 or more profiles)"]
    EXT["MV3 Extension<br/>Tab Group + Overlay + Virtual Cursor + CDP 1.3"]
  end

  subgraph Local["127.0.0.1:41925 (Localhost Only)"]
    HUB["HMAC-SHA256 Hub Server<br/>Origin Check + Extension ID Pinning + Nonce Cache"]
    MCP["MCP stdio Server<br/>(22 browser_* tools)"]
  end

  AGY["Antigravity (App / IDE / CLI)"]

  EXT <-->|"WebSocket + HMAC"| HUB
  HUB <-->|"In-process or WS multiplex"| MCP
  MCP <-->|"MCP stdio"| AGY
```

---

## Quick Start

### Prerequisites

- **Node.js 20+** and **pnpm**
- **Google Chrome 120+**

### 1. Clone, Install, Build & Setup

```bash
git clone https://github.com/vyductan/antigravity-in-chrome.git
cd antigravity-in-chrome
pnpm install
pnpm run build
pnpm run setup
pnpm run install-plugin
```

What `setup` and `install-plugin` do:
- Generates `~/.gemini/antigravity-in-chrome/config.json` (`0600`) with a random 32-byte HMAC secret and creates `~/.gemini/antigravity-in-chrome/uploads/` (`0700`).
- Writes `dist/extension/local-secret.json` (`0600`, gitignored and not web-accessible).
- Installs the Antigravity plugin and `mcp_config.json` into `~/.gemini/config/plugins/antigravity-in-chrome/`.

### 2. Load the Extension in Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `<repo>/dist/extension`.
3. Enable **Antigravity in Chrome** under **Customizations → Plugins** in Antigravity (or start a new conversation) so Antigravity launches the local bridge on `127.0.0.1:41925`.
4. Open the extension's **Side Panel** to verify **Bridge connected (:41925)**.
5. Press `Option + Shift + A` (macOS) or `Alt + Shift + A` (Windows/Linux) anytime to share or detach the active tab.

---

## MCP Tools (22 Tools)

| Category | Tools |
| :--- | :--- |
| **Session & Tabs** | `browser_status`, `browser_list_tabs`, `browser_open_tab`, `browser_attach_tab`, `browser_detach_tab`, `browser_close_tab` |
| **Navigation** | `browser_navigate`, `browser_history` (`back` \| `forward` \| `reload`) |
| **Inspection** | `browser_snapshot` (compact `[e1]..[eN]` AXTree), `browser_screenshot`, `browser_diagnostics` (console & failed requests) |
| **Interaction** | `browser_click`, `browser_hover`, `browser_type` (`auto` \| `cdp` \| `react`), `browser_press_key`, `browser_scroll`, `browser_select_option`, `browser_upload_file` |
| **Batch & Control** | `browser_batch`, `browser_request_human_takeover`, `browser_evaluate` (opt-in), `browser_finish_task` |

---

## Security & Privacy Model

- **Loopback Isolation**: Binds strictly to `127.0.0.1:41925` with zero open `/pair` endpoint.
- **Mutual HMAC-SHA256 + Anti-Replay**: Every HTTP request and WebSocket upgrade requires a valid HMAC signature over canonical request components, a `±30s` timestamp window, and a single-use nonce. Any `http://` or `https://` `Origin` or cross-site fetch is rejected with `403 Forbidden`.
- **Extension ID Pinning**: The first valid `chrome-extension://<id>` connection is automatically pinned in `~/.gemini/antigravity-in-chrome/config.json` (`allowedExtensionIds`); other extension IDs are rejected with `403`.
- **Monotonic Grant Epochs**: Pausing via the shield/`Esc`/indicator button or dragging a tab out of the `Antigravity` group increments `grantEpoch` and immediately aborts any active `browser_batch` pipeline.
- **Upload Staging Confinement**: `browser_upload_file` resolves `realpath` and restricts uploads strictly to `~/.gemini/antigravity-in-chrome/uploads` (blocking symlinks escaping the folder and sensitive dotfiles/key paths).
- **Redaction & Opt-In Eval**: Password input values and sensitive URL query tokens (`token`, `access_token`, `api_key`, etc.) are automatically redacted as `[REDACTED]`. `browser_evaluate` is **disabled by default** and must be toggled on explicitly in the Side Panel.

---

## Maintenance CLI

```bash
pnpm run typecheck
pnpm test
node dist/bridge/index.js --daemon         # Run bridge standalone for testing
node dist/bridge/index.js --health         # Check bridge & connected Chrome profiles
node dist/bridge/index.js --rotate-token   # Rotate HMAC secret and re-sync extension
node dist/bridge/index.js --reset-pin      # Clear pinned Extension ID
```

---

## License

Released under the [MIT License](./LICENSE).
