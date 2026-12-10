---
title: Screenshots & Interaction
description: Capture responsive and multi-theme PNG screenshots and trigger lightweight UI states for inspection.
badge: Tools
---

## `spector_capture_screenshot`

Captures PNG screenshots of the active viewport, a CSS selector, the full scrollable page, responsive breakpoints, and `light` / `dark` color schemes.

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

Captures are bounded by **`12,000,000` physical pixels** and **`6 MiB` encoded PNG bytes** (`RESOURCE_LIMIT_EXCEEDED`). If a `selector` is missing at one breakpoint, that breakpoint fails with `ELEMENT_NOT_READY` while remaining captures still return with `status: "partial"`.

---

## `spector_interact`

Triggers lightweight `click`, `hover`, and `scrollTo` interactions so dropdowns, tabs, modals, same-tab routes, and scrolled sections can be inspected. For multi-step forms or E2E flows, use a dedicated browser automation tool and sync via `spector_tabs`.

### Parameters

| Parameter | Type | Default | Bounds / Behavior |
|---|---|---|---|
| `action` | `"click" \| "hover" \| "scrollTo"` | *(Required)* | Interaction to perform on the active tab. |
| `selector` | `string` | — | Target CSS selector or Playwright locator (required for `click` and `hover`; optional for `scrollTo` when `y` is set). |
| `y` | `number` | — | Vertical pixel offset for `action: "scrollTo"` when `selector` is omitted. |
| `expectedUrl` | `string` | — | Optional exact URL guard checked before performing the interaction. |
| `waitAfterMs` | `number` (int) | `150` | Settle delay in milliseconds after triggering the action (`0–3000`). |
| `waitForSelectorTimeoutMs` | `number` (int) | `min(timeoutMs, 2000)` | Wait timeout in milliseconds for selector visibility before failing with DOM diagnostics (`100–15000`). |
| `timeoutMs` | `number` (int) | `7000` | Action timeout in milliseconds (`500–15000`). |

### Selector Support & Tailwind Escaping

- **Tailwind Utility Escaping:** Spector attempts to escape Tailwind utility characters in plain selectors. In v1.2.1 this can also rewrite valid CSS, such as `.card:focus:hover`. For complex CSS, pass `css=.card:focus:hover` to `spector_interact` to bypass automatic escaping.
- **Playwright Selector Engines:** Locators prefixed with `text=`, `role=`, `xpath=`, `css=`, `id=`, `data-testid=`, `data-test=`, `data-cy=`, or containing `>>` are passed through directly to Playwright's locator engine.

### Navigation Telemetry & `ELEMENT_NOT_READY` Diagnostics

- **Same-Tab `click` Telemetry:** Clicking a link or button allows same-tab navigation and returns `navigated`, `previousUrl` / `currentUrl` (when navigated), `documentId`, `scrollY`, and `activeElementTag`.
- **`ELEMENT_NOT_READY` Diagnostics:** When a selector is missing or hidden, Spector returns structured diagnostics in `details`:
  - `matchedInDom`: number of DOM nodes matching the CSS selector
  - `visible`: whether the first matched node has non-zero visible geometry
  - `hiddenByAncestor`: closest ancestor hiding the element (`display: none`, `visibility: hidden`, or `content-visibility: hidden`), when applicable
  - `candidates`: up to 3 visible interactive candidates (`selector`, `tag`, `text`, `hrefPath`) scored against tokens from the requested selector
