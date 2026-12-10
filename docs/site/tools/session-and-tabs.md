---
title: Session & Tabs
description: Attach Spector directly to Chrome over CDP and list, select, reload, or navigate browser tabs.
badge: Tools
---

## `spector_attach`

Connects Spector directly to a local Chrome instance via Playwright `chromium.connectOverCDP` (no browser extension or HTTP bridge). Preserves existing cookies, auth sessions, and local dev domains.

### Parameters

| Parameter | Type | Default | Constraints / Behavior |
|---|---|---|---|
| `cdpUrl` | `string` | `"http://localhost:9222"` | Loopback CDP endpoint (`http:`, `https:`, `ws:`, `wss:` on `localhost`/`127.0.0.1`/`::1`), `"auto"` (ephemeral localhost port + isolated profile per window), or `"shared"` (1 shared Chromium daemon on `SPECTOR_SHARED_CDP_URL`, default `http://127.0.0.1:9229`, with an isolated `BrowserContext` per window). Setting `SPECTOR_SHARED_CHROME=1` enables shared mode automatically. |
| `autoSelectActiveTab` | `boolean` | `true` | On first connection, selects the last tab in browser context order (or first if `false`). Reattaching to the same `cdpUrl` preserves the currently selected tab. |
| `autoLaunch` | `boolean` | `true` | Automatically launches a dedicated Chrome development profile (`--remote-debugging-port`) when no browser is listening. Skipped automatically when `cdpUrl` uses `ws://` or `wss://`. |
| `headless` | `boolean` | *auto* | Forces Chrome `--headless=new` (`true`) or GUI (`false`). On Linux, automatically defaults to headless when both `DISPLAY` and `WAYLAND_DISPLAY` are unset. |
| `sessionKey` | `string` | — | Optional identifier deriving an isolated SHA-256 Chrome `--user-data-dir` profile (or context metadata in `"shared"` mode) for parallel multi-project sessions. |

If Chrome cannot be found or launched, `spector_attach` returns `CHROME_CDP_UNAVAILABLE` without crashing the MCP server. Set `CHROME_PATH` to override Chrome executable discovery. When the MCP process shuts down, Spector closes its CDP client without shutting down an already-running Chrome process.

---

## `spector_tabs`

Lists open Chrome tabs, switches the active target tab, reloads the active tab, or navigates to `http://`/`https://` URLs.

### Parameters

| Parameter | Type | Default | Constraints / Behavior |
|---|---|---|---|
| `action` | `"list" \| "select" \| "navigate" \| "reload"` | Inferred | Inferred as `"select"` when any of `index`, `url`, `title`, or `latest: true` is provided; otherwise defaults to `"list"`. |
| `index` | `number` | — | 0-based tab index (from `action: "list"`) when `action` is `"select"`. |
| `url` | `string` | — | For `"select"`: substring or `*` glob pattern matched against tab URLs. For `"navigate"`: absolute or relative URL (resolved against active tab URL). |
| `title` | `string` | — | Case-insensitive page title substring to match when `action` is `"select"`. |
| `latest` | `boolean` | — | Select the newest/last tab in browser context order when `action` is `"select"`. |
| `waitUntil` | `"load" \| "domcontentloaded" \| "networkidle"` | `"load"` | Lifecycle event to wait for during `"navigate"` or `"reload"`. |
| `openInNewTab` | `boolean` | `false` | When `true` with `"navigate"`, opens the URL in a new tab and switches to it. |
| `timeoutMs` | `number` (int) | `15000` | Navigation/reload timeout in milliseconds (`500–60000`). |
| `clearLogsOnNavigate` | `boolean` | `true` | Clears buffered console and failed-network logs for the active tab before navigating or reloading. |

### Tab selection precedence

When multiple `"select"` criteria are supplied simultaneously, Spector evaluates them in fixed priority order and attaches a `warning` to the response:

1. `index`
2. `url`
3. `title`
4. `latest`

### Allowed `navigate` destinations

`action: "navigate"` permits public and local `http:` and `https:` URLs (as well as relative paths resolved against the active tab).

To prevent SSRF and unsafe browser schemes, Spector always blocks:

- Non-HTTP schemes (`file:`, `chrome:`, `chrome-extension:`, `javascript:`, `data:`, `about:`)
- Cloud metadata endpoints (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`, `metadata.goog`, `fd00:ec2::254`)

Set `SPECTOR_ALLOWED_ORIGINS` (comma-separated origins) to restrict navigation to an explicit allowlist. Blocked destinations return `NAVIGATION_DENIED`.

After `waitUntil: "domcontentloaded"` navigation, Spector waits `300 ms` so immediate SPA/auth redirects settle before returning. If the selected tab is closed externally, operations return `TARGET_CHANGED`; list tabs and select an available target to recover.
