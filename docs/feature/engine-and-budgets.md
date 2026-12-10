# Feature SSOT: Engine Architecture, Coordination & Budgets

Source: [src/browser/cdp-session.ts](../../src/browser/cdp-session.ts), [src/browser/operation-engine.ts](../../src/browser/operation-engine.ts), [src/constants.ts](../../src/constants.ts), [src/utils/result-budget.ts](../../src/utils/result-budget.ts), [src/utils/mcp-response.ts](../../src/utils/mcp-response.ts)

---

## 1. Per-Page Operation Queue & Ownership

`CdpSessionManager` delegates per-page synchronization to `BrowserOperationEngine` (`runBrowserOperation`) to prevent concurrent CDP emulation/capture races in a shared physical Chrome session:

- **Per-Page Serialization:** Operations on the same page queue sequentially; operations on unrelated pages proceed independently.
- **Nested Collector Reuse:** Nested collectors reuse the active `AsyncLocalStorage` page ownership token rather than deadlocking; async work that outlives its parent cannot reuse released ownership.
- **Bounded Queue & Caller Deadline:**
  - Maximum `16` pending operations per page (`TOKEN_BUDGETS.MAX_PENDING_OPERATIONS`).
  - Caller deadline of `30000 ms` (`TIMEOUTS.OPERATION_DEFAULT_MS`), including queue wait.
  - Expired queued operations never run; a running operation's timeout rejects the caller without releasing page ownership until cleanup settles.
- **Picker Exception:** `spector_picker({ action: "pick" })` waits outside the queue so human clicks and `spector_interact` calls can complete selection concurrently.

---

## 2. Target Validation, Redaction & Analyzer Exclusions

Every read/capture operation records metadata with a session-local `targetId`, `documentId`, sanitized URL (`evidenceUrl` redacts credentials, query parameter values, and fragments), actual render dimensions, and timestamp:

- **Main-Frame Navigation Guard:** `spector_capture_screenshot`, `spector_diagnose`, and non-navigating `spector_interact` actions (`hover`, `scrollTo`, `fill`) reject observed main-frame navigation (`allowNavigation: false`), including a same-URL reload. `spector_tabs` (`navigate`/`reload`) and `spector_interact` (`click`/`press`) set `allowNavigation: true` while still enforcing active-tab identity.
- **Target Closure:** If the selected tab closes or switches unexpectedly, dependent operations fail with `TARGET_CHANGED`.
- **Activity Marker Exclusion:** Analyzers ignore any DOM subtree marked with `[data-spector-activity]`.

---

## 3. Resource Budgets & Limits (`src/constants.ts`)

| Resource | Limit | Error / Handling |
| :--- | :--- | :--- |
| **MCP Response JSON** | `12 MiB` (`12 * 1024 * 1024` UTF-8 bytes) | `RESOURCE_LIMIT_EXCEEDED` (enforced before `clearAfterRead` / `clearLogs` drains state). |
| **Screenshot Size / Pixels / Timeout** | `6 MiB` encoded (PNG/JPEG/WebP) / `12,000,000` physical pixels / `15,000 ms` default timeout | `RESOURCE_LIMIT_EXCEEDED` / `OPERATION_TIMEOUT` |
| **Browser Picker Payload** | `512 KiB` / `10` pins (`MAX_PIN_QUEUE`) | Validated by Zod before collection (`INVALID_TOOL_INPUT` / `RESOURCE_LIMIT_EXCEEDED`). |
| **DOM Tree** | `1000` nodes / `64,000` chars / depth `8` | Truncated with explicit coverage header. |
| **Diagnose Scan & Issues** | `1200` default elements (`2500` max) / `15` issues per category / `150` subtree elements | Reported with `coverage` limit indicators (`elementLimitReached`, `categoriesAtLimit`). |
| **Token Audit / CSS Variables** | `maxElements` (`1200` MCP default; `300` analyzer fallback) / `50` `:root` variables | Hidden subtrees pruned; examined and sampled counts reported separately in `coverage`. |
| **Console / Network Buffer** | `100` logs max / `8000` UTF-16 chars per message | Truncated messages marked with `textTruncated` & `originalTextLength`. |

---

## 4. Fail-Safe Error Contract (`SpectorError`)

All tool handlers use `instrumentHandler` and `failSafeResponse`, returning structured `SpectorError` codes with actionable `recommendation` guidance without leaking raw internal stack/socket details or `error.message`:
- **Connection & Target:** `INVALID_CDP_ENDPOINT`, `CDP_ENDPOINT_DENIED`, `CHROME_CDP_UNAVAILABLE`, `BROWSER_NOT_ATTACHED`, `BROWSER_CONTEXT_UNAVAILABLE`, `TARGET_CHANGED`, `TAB_NOT_FOUND`, `NAVIGATION_DENIED`
- **Selection & Elements:** `ELEMENT_NOT_READY`, `NO_PICKED_ELEMENT`, `PICKER_CANCELLED`
- **Budgets, Timeouts & Input:** `OPERATION_TIMEOUT`, `RESOURCE_LIMIT_EXCEEDED`, `VIEWPORT_RESTORE_FAILED`, `INVALID_TOOL_INPUT`, `TOOL_OPERATION_FAILED`

---

## 5. Local and Release Verification

- `bun test tests/unit`: runs unit tests and the six-tool MCP contract, including missing-executable recovery in a separate Linux process.
- `bunx --no-install tsc --noEmit` (or `bun run build:tsc`): checks source TypeScript types.
- `bun run test:regressions`: builds `dist` and runs `tests/live/*.test.ts` against disposable headless Chrome (`SPECTOR_TEST_CHROME` or `/usr/bin/google-chrome`).
- `bun run test:live`: runs `tests/live/live-verification.mjs` against physical Chrome CDP on port `9222` (auto-launch allowed; excluded from disposable CI gate).
