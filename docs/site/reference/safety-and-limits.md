---
title: Browser Safety & Limits
description: Spector's CDP connection policy, operation guards, redaction rules, resource budgets, and error codes.
badge: Reference
---

## Connection & Navigation Policy

- **Loopback CDP Only:** `spector_attach` only allows `http:`, `https:`, `ws:`, and `wss:` endpoints whose host resolves to `localhost`, `127.0.0.1`, or `::1` (`CDP_ENDPOINT_DENIED`).
- **Non-Destructive Detach:** Spector disconnects Playwright's CDP client on shutdown without closing an already-running Chrome process.
- **Safe `spector_tabs` Navigation:** `navigate` permits public and local `http:` / `https:` URLs while blocking dangerous schemes (`file:`, `chrome:`, `chrome-extension:`, `javascript:`, `data:`, `about:`) and cloud metadata SSRF hosts (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`, `metadata.goog`, `fd00:ec2::254`). Set `SPECTOR_ALLOWED_ORIGINS` to restrict navigation to an explicit comma-separated origin allowlist (`NAVIGATION_DENIED`).
- **Main-Frame `allowNavigation` Guard:** All non-navigating browser operations attach a `framenavigated` listener on `page.mainFrame()`. Unexpected main-frame navigation or tab closure aborts the operation with `TARGET_CHANGED` rather than silently inspecting the wrong page; only `spector_tabs` (`navigate` / `reload`) and `spector_interact` (`click` / `press`) set `allowNavigation: true`.
- **Restore Guarantee:** Temporary viewport and media emulations restore original settings in `finally` blocks; failed restoration raises `VIEWPORT_RESTORE_FAILED` (preserving any original capture/operation error if one was already thrown).

## Evidence Redaction & Scan Exclusions

- **`evidenceUrl` Redaction:** Metadata and error URLs strip embedded credentials (`username` / `password`), replace all query parameter values and non-empty URL hashes with `[REDACTED]`, and collapse non-`http:`/`https:`/`about:` schemes to `<protocol>[REDACTED]`.
- **Network Log Sanitization:** Failed network logs discard query strings and bodies, redact inline secret path segments (such as `token`, `password`, `api_key`, `authorization`, `bearer`, `secret`), and truncate pathnames at `200` characters.
- **`[data-spector-activity]` Exclusion:** Elements inside `[data-spector-activity]` are excluded from `spector_diagnose` layout/accessibility scans and `spector_interact` candidate discovery.
- **Input `value` Redaction:** `spector_interact({ action: "fill", value })` automatically redacts `value` in tool instrumentation and Playwright error logs.
- **Best-Effort Source Hints:** Framework `sourceFile` hints read live Vue/React dev metadata in memory without scanning disk files.

## Resource Budgets & Hard Limits

| Limit | Value | Constant |
|---|---|---|
| MCP response byte budget | `12 MiB` (`12,582,912` B) | `MAX_RESPONSE_BYTES` |
| Screenshot encoded size / pixels | `6 MiB` / `12,000,000` px | `MAX_SCREENSHOT_BYTES` / `MAX_SCREENSHOT_PIXELS` |
| Browser picker payload / queue | `512 KiB` / `10` pins | `MAX_BROWSER_PAYLOAD_BYTES` / `MAX_PIN_QUEUE` |
| Compressed DOM nodes / chars / depth | `1000` nodes / `64,000` chars / depth `8` | `MAX_DOM_NODES` / `MAX_DOM_CHARS` / `DOM_TREE_MAX_DEPTH` |
| DOM classes / inline SVG / subtree | `20` classes (`220` chars) / `2048` B SVG / `150` nodes | `MAX_CLASSES_PER_NODE`, `MAX_INLINE_SVG_BYTES`, `MAX_SUBTREE_ELEMENTS` |
| Diagnose elements (default / max) | `1200` default / `2500` max | `DEFAULT_DIAGNOSE_MAX_ELEMENTS` / `MAX_DIAGNOSE_MAX_ELEMENTS` |
| Diagnose issues per category | `15` | `MAX_DIAGNOSE_ISSUES` |
| Token audit scan / `:root` CSS vars | `300` elements / `50` vars | `MAX_TOKEN_SCAN_ELEMENTS` / `MAX_CSS_VARIABLES` |
| Console & network log buffers | `100` entries / `8000` console chars | `MAX_LOG_BUFFER` / `MAX_CONSOLE_TEXT_CHARS` |
| Pending operations per page | `16` | `MAX_PENDING_OPERATIONS` |
| Browser operation deadline | `30,000 ms` | `OPERATION_DEFAULT_MS` |
| Diagnose baseline history | `50` entries | `MAX_BASELINE_ENTRIES` |

## Structured Error Codes (`SpectorErrorCode`)

Every structured error includes `code`, `message`, `reason`, and a recovery `recommendation`:

| Code | Meaning |
|---|---|
| `RESOURCE_LIMIT_EXCEEDED` | Response byte budget, screenshot pixel/byte budget, picker payload, or operation queue limit exceeded. |
| `TARGET_CHANGED` | Active tab closed, navigated unexpectedly, or URL/document changed during an operation. |
| `VIEWPORT_RESTORE_FAILED` | Original viewport or media emulation could not be restored after breakpoint/theme emulation. |
| `NAVIGATION_DENIED` | Target URL blocked by Spector's scheme, cloud metadata SSRF, or `SPECTOR_ALLOWED_ORIGINS` navigation policy. |
| `CDP_ENDPOINT_DENIED` | CDP endpoint uses a non-loopback host or disallowed protocol. |
| `INVALID_CDP_ENDPOINT` | CDP endpoint is not a valid URL. |
| `BROWSER_CONTEXT_UNAVAILABLE` | Connected to Chrome CDP, but no browser context or page is available. |
| `CHROME_CDP_UNAVAILABLE` | Could not connect to or launch Chrome on the configured CDP endpoint. |
| `BROWSER_NOT_ATTACHED` | Operation requires an active attached Chrome session (e.g. `spector_picker` `action: "get"`). |
| `NO_PICKED_ELEMENT` | No cached pin or verifiable element pin exists in the queue. |
| `PICKER_CANCELLED` | Developer dismissed the picker overlay (`Escape` or Cancel). |
| `ELEMENT_NOT_READY` | Target selector missing, hidden, zero-sized, or mutated during evidence collection. |
| `TAB_NOT_FOUND` | Requested tab index or match criteria did not match any open tab. |
| `OPERATION_TIMEOUT` | Browser operation, picker wait, or selector wait exceeded its deadline. |
| `INVALID_TOOL_INPUT` | Missing or malformed tool parameters or invalid picker payload. |
| `TOOL_OPERATION_FAILED` | Unexpected runtime failure while executing a tool operation. |

## Internal Architecture & Standalone Analyzers

- Shared contracts and constants live under `src/utils/types.ts` and `src/utils/constants.ts`, enforced by ESLint `import-x/no-restricted-paths` (`strictTypeChecked`) and `knip`.
- `src/analyzers/error-correlation.ts` provides pure deterministic `correlateConsoleAndNetworkErrors` and `summarizeResponsiveOverflowSweep` helpers (unit-tested; not yet wired into live `spector_diagnose` output).
