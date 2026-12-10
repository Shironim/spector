# Feature SSOT: Screenshots & UI Interaction (`spector_capture_screenshot`, `spector_interact`)

Source: [src/tools/inspect.ts](../../src/tools/inspect.ts), [src/tools/interact.ts](../../src/tools/interact.ts), [src/browser/render-capture.ts](../../src/browser/render-capture.ts), [src/utils/selector.ts](../../src/utils/selector.ts)

---

## 1. `spector_capture_screenshot`

Captures PNG, JPEG, or WebP screenshots of the active viewport, a target selector, the full scrollable page, or multiple responsive breakpoints.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `selector` | `string` | — | Optional CSS selector to capture (element-scoped). |
| `expectedUrl` | `string` | — | Optional exact URL precondition (including query and fragment), verified before and after capture. |
| `fullPage` | `boolean` | `false` | Captures entire scrollable page height. |
| `breakpoints` | `("mobile" \| "tablet" \| "desktop")[]` | — | Responsive presets (`mobile=375x812`, `tablet=768x1024`, `desktop=1440x900`) via CDP Emulation. |
| `viewport` | `"mobile" \| "tablet" \| "desktop"` | — | Single viewport preset to emulate for the capture (ignored when `breakpoints` is provided; returns `[OVERFLOW: ...]` or `[no horizontal overflow]` in the summary text). |
| `colorScheme` | `"light" \| "dark"` | — | Optional `prefers-color-scheme` media emulation for the capture (restored afterward). |
| `colorSchemes` | `("light" \| "dark")[]` | — | Optional batch of `prefers-color-scheme` themes to capture in one call (overrides `colorScheme`). |
| `reducedMotion` | `boolean` | — | Optional `prefers-reduced-motion` media emulation for the capture (restored afterward). |
| `hideDevtoolsOverlays` | `boolean` | `false` | Temporarily hides common framework DevTools overlays (Nuxt, Vue, Next.js, Vite, TanStack) via an atomic `<style data-spector-hide-overlay="true">` element and restores afterward. |
| `hideSelectors` | `string[]` | — | Optional CSS selectors to temporarily hide during screenshot capture and restore afterward. |
| `format` | `"png" \| "jpeg" \| "webp"` | `"png"` | Output image encoding format (`webp` / `jpeg` significantly reduce token/byte payloads for AI agents). |
| `quality` | `number` | `80` *(lossy)* | Compression quality (`1–100`) applied when `format` is `"jpeg"` or `"webp"` (ignored for `"png"`). |
| `timeoutMs` | `number` | `15000` | Capture timeout in milliseconds (`1000–120000`). |

### Breakpoint & Safety Contract
- **rAF Canvas Stabilization:** Temporarily pauses JS execution (`Emulation.setScriptExecutionDisabled`) around `Page.captureScreenshot` (restored in `finally`) so continuous `requestAnimationFrame` / WebGL loops do not stall capture.
- **Per-Breakpoint Partial Results:** If a `selector` is missing at one breakpoint (e.g. `.mobile-only` on `desktop`), that breakpoint records `ELEMENT_NOT_READY` while successful breakpoint images are still returned (`status: "partial"`).
- **Horizontal Overflow Check:** Each breakpoint reports `scrollWidth` vs `clientWidth` (`[OVERFLOW: ...]` or `[no horizontal overflow]`).
- **Viewport Restoration:** Original viewport and scroll state (when URL is unchanged) are restored after capture. A failed cleanup returns `VIEWPORT_RESTORE_FAILED` when the capture itself succeeded; if the capture already threw (e.g. `OPERATION_TIMEOUT`), the original error is preserved while cleanup failure is logged.
- **Pixel & Byte Caps:** Capped at `12,000,000` physical pixels (`MAX_SCREENSHOT_PIXELS`) and `6 MiB` encoded image data (`MAX_SCREENSHOT_BYTES`). Exceeding a cap returns `RESOURCE_LIMIT_EXCEEDED`.

---

## 2. `spector_interact`

Triggers a lightweight UI state so an agent can inspect a page. It supports `click`, `hover`, `scrollTo`, `fill`, and `press`; it is not a general purpose browser automation tool.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `action` | `"click" \| "hover" \| "scrollTo" \| "fill" \| "press"` | *required* | Clicks, hovers, fills an input, presses a keyboard key, scrolls a selector into view, or scrolls the window to a vertical offset. |
| `selector` | `string` | — | Required for `click`, `hover`, and `fill`; optional for `press` (uses focused/page keyboard when omitted) and `scrollTo` (when `y` is supplied). Supports Tailwind CSS selectors and Playwright locator engines (`text=`, `role=`, etc.). |
| `value` | `string` | — | Input text for `action: "fill"` (automatically redacted in diagnostic/error logs). |
| `key` | `string` | — | Keyboard key for `action: "press"` (e.g. `"Enter"`, `"Escape"`, `"Tab"`, `"ArrowDown"`). |
| `y` | `number` | — | Vertical pixel offset used by `scrollTo` when `selector` is omitted. |
| `expectedUrl` | `string` | — | Optional exact URL guard checked before the interaction. |
| `waitAfterMs` | `number` | `150` | Settle delay after the interaction (`0–3000 ms`). |
| `waitForSelectorTimeoutMs` | `number` | `min(timeoutMs, 2000)` | Selector visibility wait timeout (`100–15000 ms`) before failing with DOM existence and candidate hints. |
| `timeoutMs` | `number` | `7000` | Action timeout (`500–15000 ms`). |

The response reports `status: "ok"`, the action, the active URL, `navigated` (`previousUrl` / `currentUrl` when navigation occurs on `click` or `press`), `documentId`, `scrolled` (boolean for `scrollTo` indicating whether scroll position changed), and the resulting scroll position. Same-tab navigations triggered by `click` or `press` succeed cleanly while preserving pre-action `expectedUrl` guards and active-tab checks. For multi-step forms and end-to-end flows, use a browser automation tool instead.
