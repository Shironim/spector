# Feature SSOT: Screenshots & UI Interaction (`spector_capture_screenshot`, `spector_interact`)

Source: [src/tools/inspect.ts](../../src/tools/inspect.ts), [src/tools/interact.ts](../../src/tools/interact.ts), [src/browser/render-capture.ts](../../src/browser/render-capture.ts), [src/utils/selector.ts](../../src/utils/selector.ts)

---

## 1. `spector_capture_screenshot`

Captures PNG screenshots of the active viewport, a target selector, the full scrollable page, or multiple responsive breakpoints.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `selector` | `string` | — | Optional CSS selector to capture (element-scoped). |
| `expectedUrl` | `string` | — | Optional exact URL precondition (including query and fragment), verified before and after capture. |
| `fullPage` | `boolean` | `false` | Captures entire scrollable page height. |
| `breakpoints` | `("mobile" \| "tablet" \| "desktop")[]` | — | Responsive presets (`mobile=375x812`, `tablet=768x1024`, `desktop=1440x900`) via CDP Emulation. |
| `colorScheme` | `"light" \| "dark"` | — | Optional `prefers-color-scheme` media emulation for the capture (restored afterward). |
| `colorSchemes` | `("light" \| "dark")[]` | — | Optional batch of `prefers-color-scheme` themes to capture in one call (overrides `colorScheme`). |
| `reducedMotion` | `boolean` | — | Optional `prefers-reduced-motion` media emulation for the capture (restored afterward). |
| `hideDevtoolsOverlays` | `boolean` | `false` | Temporarily hides common framework DevTools overlays (Nuxt, Vue, Next.js, Vite, TanStack) via an atomic `<style data-spector-hide-overlay="true">` element and restores afterward. |
| `hideSelectors` | `string[]` | — | Optional CSS selectors to temporarily hide during screenshot capture and restore afterward. |

### Breakpoint & Safety Contract
- **Per-Breakpoint Partial Results:** If a `selector` is missing at one breakpoint (e.g. `.mobile-only` on `desktop`), that breakpoint records `ELEMENT_NOT_READY` while successful breakpoint images are still returned (`status: "partial"`).
- **Horizontal Overflow Check:** Each breakpoint reports `scrollWidth` vs `clientWidth` (`[OVERFLOW: ...]` or `[no horizontal overflow]`).
- **Viewport Restoration:** Original viewport and scroll state (when URL is unchanged) are restored after capture. A failed cleanup returns `VIEWPORT_RESTORE_FAILED` rather than treating captures as valid.
- **Pixel & Byte Caps:** Capped at `12,000,000` physical pixels (`MAX_SCREENSHOT_PIXELS`) and `6 MiB` PNG data (`MAX_SCREENSHOT_BYTES`). Exceeding a cap returns `RESOURCE_LIMIT_EXCEEDED`.

---

## 2. `spector_interact`

Triggers a lightweight UI state so an agent can inspect a page. It supports `click`, `hover`, and `scrollTo`; it is not a general purpose browser automation tool.

### Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `action` | `"click" \| "hover" \| "scrollTo"` | *required* | Clicks or hovers a selector, scrolls a selector into view, or scrolls the window to a vertical offset. |
| `selector` | `string` | — | Required for `click` and `hover`; optional for `scrollTo` when `y` is supplied. Tailwind selectors are escaped automatically. |
| `y` | `number` | — | Vertical pixel offset used by `scrollTo` when `selector` is omitted. |
| `expectedUrl` | `string` | — | Optional exact URL guard checked before the interaction. |
| `waitAfterMs` | `number` | `150` | Settle delay after the interaction (`0–3000 ms`). |
| `timeoutMs` | `number` | `7000` | Action timeout (`500–15000 ms`). |

The response reports `status: "ok"`, the action, the active URL, and the resulting scroll position. For multi-step forms and end-to-end flows, use a browser automation tool instead.
