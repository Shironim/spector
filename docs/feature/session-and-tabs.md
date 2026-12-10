# Feature SSOT: Session, Tabs & Navigation (`spector_attach`, `spector_tabs`)

Source: [src/tools/session.ts](../../src/tools/session.ts), [src/browser/cdp-session.ts](../../src/browser/cdp-session.ts)

---

## `spector_attach`

Connects Spector to a local Google Chrome instance over Chrome DevTools Protocol (CDP), preserving existing cookies, local storage, CSRF tokens, and local `.test`/Docker dev domains.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `cdpUrl` | `string` | `"http://localhost:9222"` | Chrome remote debugging endpoint (`http://`, `https://`, `ws://`, `wss://`, **loopback-only**), `"auto"` (allocates an ephemeral localhost CDP port + isolated profile per window), or `"shared"` (attaches to 1 shared Chromium daemon on `SPECTOR_SHARED_CDP_URL`, default `http://127.0.0.1:9229`, with an isolated `BrowserContext` per window). Setting `SPECTOR_SHARED_CHROME=1` routes `"auto"` and eager startup attach to shared mode. |
| `autoSelectActiveTab` | `boolean` | `true` | On first connection, selects the last tab in browser context order (not OS window focus). Reattaching preserves the already-selected target. |
| `autoLaunch` | `boolean` | `true` | Launches Chrome using a dedicated dev profile (`--user-data-dir`) if Chrome is not already running (skipped for `ws://`/`wss://` endpoints; uses atomic `~/.spector/shared-chrome.lock` in `"shared"` mode). |
| `headless` | `boolean` | *auto* | Forces Chrome `--headless=new` (`true`) or GUI (`false`). On Linux, automatically defaults to headless when both `DISPLAY` and `WAYLAND_DISPLAY` are unset. |
| `sessionKey` | `string` | — | Optional identifier deriving an isolated SHA-256 Chrome `--user-data-dir` profile (or context key metadata in `"shared"` mode) for parallel multi-project sessions. |

### Behavior & Invariants
- **Multi-Window & Shared-Chrome Isolation:** `"auto"` isolates parallel windows via ephemeral loopback ports + `sessionKey` profile dirs; `"shared"` (`SPECTOR_SHARED_CHROME=1`) multiplexes windows over 1 Chromium daemon with `browser.newContext()` per session.
- **Launch Failure:** An unavailable Chrome executable returns structured `CHROME_CDP_UNAVAILABLE` guidance; it does not terminate the MCP server. Successful process spawn is followed by CDP readiness polling before reconnecting.
- **On-Demand Auto-Attach:** Other browser tools call `manager.ensurePage()`, which can attach or auto-launch Chrome automatically. Explicit `spector_attach` is primarily needed for a custom `cdpUrl`, `"auto"`, `"shared"`, `headless`, or `autoLaunch: false`.
- **Clean Disconnect:** On MCP shutdown (stdin EOF, SIGINT, SIGTERM), Spector removes telemetry listeners, closes any `ownedIsolatedContext` created in `"shared"` mode, and disconnects CDP **without closing your physical or shared Chrome process**.

---

## `spector_tabs`

Unified tab discovery and switching tool.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `action` | `"list" \| "select" \| "navigate" \| "reload"` | *inferred* | `"list"` returns all open tabs; `"select"` switches the active target; `"navigate"` loads an `http://` or `https://` URL (or relative path); `"reload"` reloads the active tab. If omitted: defaults to `"select"` when `index`, `url`, `title`, or `latest: true` is provided, otherwise `"list"`. |
| `index` | `number` | — | Target tab index from `spector_tabs({ action: "list" })`. |
| `url` | `string` | — | URL substring/glob for `"select"`, or `http://`/`https://` URL (or relative path) for `"navigate"`. |
| `title` | `string` | — | Page title substring to match for `"select"`. |
| `latest` | `boolean` | — | Selects the newest/last tab in browser context order (useful to sync after an external CDP client opens a tab). |
| `waitUntil` | `"load" \| "domcontentloaded" \| "networkidle"` | `"load"` | Navigation/reload lifecycle event to wait for. |
| `openInNewTab` | `boolean` | `false` | Opens the navigated URL in a new tab and switches to it when `action: "navigate"`. |
| `timeoutMs` | `number` | `15000` | Optional navigation/reload timeout in milliseconds (`500–60000`). |
| `clearLogsOnNavigate` | `boolean` | `true` | Clears buffered console/failed-network logs for the active tab before navigating or reloading so per-route audits stay clean. |

### Shared-Browser Target Contract
- Opening new tabs or reattaching to the same connected context **does not hijack** the currently selected tab.
- If the selected tab is closed externally, dependent operations fail with `TARGET_CHANGED`. Recover explicitly via `spector_tabs({ action: "list" })` and `spector_tabs({ action: "select", ... })`.
- If no tab matches the filter, returns `TAB_NOT_FOUND`.
- `action: "navigate"` permits public and local `http://` and `https://` URLs (including relative paths resolved against the active tab). Dangerous schemes (`file:`, `chrome:`, `chrome-extension:`, `javascript:`, `data:`, `about:`) and cloud metadata SSRF hosts (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`, `metadata.goog`, `fd00:ec2::254`) fail with `NAVIGATION_DENIED`. When `SPECTOR_ALLOWED_ORIGINS` is set (comma-separated origins), navigation is additionally restricted to those origins.
- After `waitUntil: "domcontentloaded"` navigation, Spector waits `TIMEOUTS.SETTLING_DELAY_MS` (`300 ms`) so immediate SPA/auth redirects settle before returning.
