---
title: Screenshots & Interaction
description: Capture responsive and multi-theme PNG/JPEG/WebP screenshots and trigger lightweight UI states for inspection.
badge: Tools
---

## `spector_capture_screenshot`

Captures PNG, JPEG, or WebP screenshots of the active viewport, a CSS selector, the full scrollable page, responsive breakpoints, and `light` / `dark` color schemes.

### Parameters

| Parameter | Type | Default | Behavior / Constraints |
|---|---|---|---|
| `selector` | `string` | — | Target CSS selector (with Tailwind class escaping) to scroll into view and capture at each requested breakpoint/theme. |
| `expectedUrl` | `string` | — | Exact URL (including query and hash) verified before and after capture; mismatches fail with `TARGET_CHANGED`. |
| `fullPage` | `boolean` | `false` | Capture the full scrollable document height when no `selector` is set. |
| `breakpoints` | `("mobile" \| "tablet" \| "desktop")[]` | — | Responsive presets (`mobile`: `375×812`, `tablet`: `768×1024`, `desktop`: `1440×900`). Original viewport and scroll position are restored afterward. |
| `viewport` | `"mobile" \| "tablet" \| "desktop"` | — | Single viewport preset to emulate (ignored when `breakpoints` is provided). |
| `colorScheme` | `"light" \| "dark"` | — | Emulate `prefers-color-scheme` during capture (restored afterward). |
| `colorSchemes` | `("light" \| "dark")[]` | — | Batch capture multiple `prefers-color-scheme` themes in one call (overrides `colorScheme`). |
| `reducedMotion` | `boolean` | — | Emulate `prefers-reduced-motion` during capture (restored afterward). |
| `hideDevtoolsOverlays` | `boolean` | `false` | Temporarily hide common framework DevTools overlays (Nuxt, Vue, Next.js, Vite, TanStack) during capture and restore afterward. |
| `hideSelectors` | `string[]` | — | Custom CSS selectors to hide (`visibility: hidden !important; pointer-events: none !important`) during capture and restore afterward. |
| `format` | `"png" \| "jpeg" \| "webp"` | `"png"` | Output image encoding format (`webp` / `jpeg` reduce payload size for AI agents). |
| `quality` | `number` (int) | `80` *(lossy)* | Compression quality (`1–100`) when `format` is `"jpeg"` or `"webp"` (ignored for `"png"`). |
| `timeoutMs` | `number` (int) | `15000` | Capture timeout in milliseconds (`1000–120000`). |

Captures temporarily pause JS execution around `Page.captureScreenshot` to stabilize continuous `requestAnimationFrame` / WebGL pages, and are bounded by **`12,000,000` physical pixels** and **`6 MiB` encoded image bytes** (`RESOURCE_LIMIT_EXCEEDED`). If a `selector` is missing at one breakpoint, that breakpoint fails with `ELEMENT_NOT_READY` while remaining captures still return with `status: "partial"`.

---

## `spector_interact`

Triggers lightweight `click`, `hover`, `scrollTo`, `fill`, and `press` interactions so dropdowns, tabs, modals, inputs, keyboard shortcuts, same-tab routes, and scrolled sections can be inspected. For multi-step E2E flows, use a dedicated browser automation tool and sync via `spector_tabs`.

### Parameters

| Parameter | Type | Default | Bounds / Behavior |
|---|---|---|---|
| `action` | `"click" \| "hover" \| "scrollTo" \| "fill" \| "press"` | *(Required)* | Interaction to perform on the active tab. |
| `selector` | `string` | — | Target CSS selector or Playwright locator (required for `click`, `hover`, and `fill`; optional for `press` and for `scrollTo` when `y` is set). |
| `value` | `string` | — | Text value to fill when `action` is `"fill"` (automatically redacted in diagnostic/error logs). |
| `key` | `string` | — | Keyboard key to press when `action` is `"press"` (e.g. `"Enter"`, `"Escape"`, `"Tab"`). |
| `y` | `number` | — | Vertical pixel offset for `action: "scrollTo"` when `selector` is omitted. |
| `expectedUrl` | `string` | — | Optional exact URL guard checked before performing the interaction. |
| `waitAfterMs` | `number` (int) | `150` | Settle delay in milliseconds after triggering the action (`0–3000`). |
| `waitForSelectorTimeoutMs` | `number` (int) | `min(timeoutMs, 2000)` | Wait timeout in milliseconds for selector visibility before failing with DOM diagnostics (`100–15000`). |
| `timeoutMs` | `number` (int) | `7000` | Action timeout in milliseconds (`500–15000`). |

### Selector Support & Tailwind Escaping

- **Tailwind Utility Escaping:** Spector attempts to escape Tailwind utility characters in plain selectors. In v1.2.1 this can also rewrite valid CSS, such as `.card:focus:hover`. For complex CSS, pass `css=.card:focus:hover` to `spector_interact` to bypass automatic escaping.
- **Playwright Selector Engines:** Locators prefixed with `text=`, `role=`, `xpath=`, `css=`, `id=`, `data-testid=`, `data-test=`, `data-cy=`, or containing `>>` are passed through directly to Playwright's locator engine.

### Navigation Telemetry & `ELEMENT_NOT_READY` Diagnostics

- **Same-Tab Navigation & Scroll Telemetry:** `click` and `press` allow same-tab navigation and return `navigated`, `previousUrl` / `currentUrl` (when navigated), `documentId`, `scrollY`, and `activeElementTag`. `scrollTo` additionally returns `scrolled: boolean` indicating whether the scroll position changed.
- **`ELEMENT_NOT_READY` Diagnostics:** When a selector is missing or hidden, Spector returns structured diagnostics in `details`:
  - `matchedInDom`: number of DOM nodes matching the CSS selector
  - `visible`: whether the first matched node has non-zero visible geometry
  - `hiddenByAncestor`: closest ancestor hiding the element (`display: none`, `visibility: hidden`, or `content-visibility: hidden`), when applicable
  - `candidates`: up to 3 visible interactive candidates (`selector`, `tag`, `text`, `hrefPath`) scored against tokens from the requested selector
