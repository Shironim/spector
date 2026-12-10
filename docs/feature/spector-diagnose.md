# Feature SSOT: Unified UI Forensics & Runtime Health (`spector_diagnose`)

Source: [src/tools/diagnose.ts](../../src/tools/diagnose.ts), [src/analyzers/layout-forensics.ts](../../src/analyzers/layout-forensics.ts), [src/analyzers/accessibility-forensics.ts](../../src/analyzers/accessibility-forensics.ts), [src/analyzers/token-audit.ts](../../src/analyzers/token-audit.ts), [src/analyzers/cdp-styles.ts](../../src/analyzers/cdp-styles.ts)

---

## 1. Scope & Workflow

`spector_diagnose` combines DOM layout anomaly scanning, WCAG 2.2 accessibility forensics, optional design-token distribution, CDP CSS cascade explanation, multi-breakpoint/multi-theme audits, session before/after `delta`, and active-tab runtime logs in one read-only operation.

---

## 2. Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `selector` | `string` | — | Optional CSS selector for CDP `CSS.getMatchedStylesForNode` cascade analysis (and responsive `targetLayout` when `breakpoints` is set). |
| `rootSelector` | `string` | — | Optional root CSS selector to scope scanning (e.g. `"main"`, `"#checkout-modal"`) instead of scanning all of `body`. Throws `ELEMENT_NOT_READY` if not found. |
| `maxElements` | `number` | `1200` | Optional cap (`1..2500`) on visible elements visited during layout, accessibility, and token forensics. |
| `breakpoints` | `("mobile" \| "tablet" \| "desktop")[]` | — | Optional viewport presets to audit for overflow and mobile touch targets (`mobile=375x812`, `tablet=768x1024`, `desktop=1440x900`). Restores original viewport afterward. |
| `consoleLevel` | `"error" \| "warn" \| "all"` | `"error"` | Console severity filter. |
| `clearLogs` | `boolean` | `false` | Clears returned console and failed-network logs from buffer after analysis and budget checks succeed. Defaults to `false` so repeated calls preserve evidence. |
| `includeCascade` | `boolean` | `true` | Runs CSS cascade inspection when `selector` is provided. |
| `includeAccessibility` | `boolean` | `true` | Runs WCAG AA contrast, missing accessible names, heading hierarchy, and mobile touch-target (`error <24px`, `advisory 24–43px`) audit. |
| `includeTokens` | `boolean` | `false` | Extracts frequency-sorted design-token distributions (typography, colors, radii, spacing, `:root` CSS variables) and `slopSignals`. |
| `cascadeProperties` | `string[]` | — | Optional CSS property list for `cssCascade` (defaults to core layout/visual properties). |
| `runtimeScope` | `"current-document" \| "active-tab" \| "browser-session"` | `"active-tab"` | Isolates `runtimeHealth` logs to the current navigation (`"current-document"` via `documentId`), active tab (`"active-tab"`), or all attached tabs (`"browser-session"`). |
| `detail` | `"compact" \| "full" \| "delta" \| "interactive"` | `"compact"` | `"compact"` groups repetitive issues by normalized selector pattern (`:nth-of-type(*)`/`:nth-child(*)`) and trims coverage boilerplate; `"full"` returns raw ungrouped issue arrays; `"delta"` returns only `summaryCounts`, `delta`, and compact `runtimeHealth` for low-token re-checks; `"interactive"` runs a fast-path scan returning up to `60` visible interactive elements with selectors for `spector_interact`. |
| `viewport` | `"mobile" \| "tablet" \| "desktop"` | — | Optional viewport preset to emulate for the primary diagnosis (auto-restored afterward). |
| `colorScheme` | `"light" \| "dark"` | — | Optional `prefers-color-scheme` media emulation for the diagnosis (restored afterward). |
| `colorSchemes` | `("light" \| "dark")[]` | — | Optional batch of `prefers-color-scheme` themes to audit in one call (overrides `colorScheme`). Note: emulates `prefers-color-scheme`, not class-only `.dark` toggles. |
| `reducedMotion` | `boolean` | — | Optional `prefers-reduced-motion` media emulation for the diagnosis (restored afterward). |

---

## 3. Diagnostic Modules

### 3.1 Layout Anomaly Scanner (`layoutForensics`)
Scans visible light-DOM elements (`coverage.scope: "document-light-dom"` or `"scoped-light-dom"` when `rootSelector` is set), skipping `[data-spector-activity]` nodes and elements inside hidden ancestors (`display: none`, `visibility: hidden`, `content-visibility: hidden`) before counting toward `maxElements`. When total elements exceed `maxElements` (and no `rootSelector` is set), open dialog/modal roots (`[role="dialog"]`, `[aria-modal="true"]`) are prioritized before body content, and repetitive `tbody > tr` and `[role="rowgroup"] > [role="row"]` rows are sampled (first 3 + last 1) while preserving DOM order:
- **Horizontal Overflow Culprits:** Elements exceeding `document.documentElement.clientWidth`.
- **Internal Horizontal Scroll (`internalHorizontalScroll`):** `overflow-x: auto|scroll` containers where `scrollWidth > clientWidth + 8` (with `hasTable` indicator).
- **Viewport & Container Clipping (`clippedInViewport`):** Interactive elements or `fixed`/`sticky` bars clipped by an `overflow: hidden|clip` ancestor (respecting intermediate scrollable containers) or by viewport edges on non-scrollable (`h-screen`) pages.
- **Clipping Traps:** `position: sticky` or content trapped under `overflow: hidden`/`clip` ancestors.
- **Z-Index Stacking Traps:** Unexpected stacking contexts obscuring elements.
- **Inactive / No-Op CSS Hints (`inactiveCss`):** Flags CSS properties that have no effect in their current layout context (`z-index`/insets on `position: static`, vertical margins/`minWidth`/`minHeight` on non-replaced `display: inline`, or `gap`/`justify-content`/`align-items` on non-flex/non-grid elements).
- **Broken Media & Fonts:** Broken visible `<img>`/`<svg>` elements and errored or stalled web fonts.
- **DOM → Source File Mapping (`sourceFile`):** In dev mode, attaches sanitized relative source paths from Vue 3/Nuxt (`__vueParentComponent.type.__file`), React 17/18 (`_debugSource`), and React 19 (`_debugStack`).
- **Limits:** Issues are capped at `TOKEN_BUDGETS.MAX_DIAGNOSE_ISSUES` (`15`). Coverage metadata reports `candidateElements`, `visitedElements`, `skippedHiddenElements`, `skippedRepetitiveElements`, `elementLimitReached`, and `categoriesAtLimit`.

### 3.2 Accessibility Forensics (`accessibility`)
Shares the same dialog prioritization, row sampling, and `maxElements` coverage accounting (`candidateElements`, `scannedElements`, `elementLimitReached`, `unverifiableContrastCount`, `touchTargetsChecked`):
- **WCAG AA Contrast (`contrastIssues`):** Checks computed text-to-background contrast (`3.0` large text, `4.5` normal text) while skipping non-interactive nodes inside `aria-hidden="true"` subtrees and pure separator glyphs (`|`, `/`, `•`, `·`, `—`, `–`, `-`).
- **WCAG 2.2 Tiered Touch Targets (`touchTargetIssues`):** Checked when `viewport: "mobile"`, `breakpoints` includes `"mobile"`, or viewport width `<= 768px`. Separates `<24px` non-inline interactive elements (`severity: "error"`, `minRequired: 24`) from `24–43px` or inline `<a>` targets (`severity: "advisory"`, `minRequired: 44`), filling the `15`-issue cap with `error` items before `advisory` items.
- **Missing Accessible Names & Headings (`missingNames`, `headingIssues`):** Flags unlabeled interactive controls/images and `multiple-h1` / `skipped-level` headings (excluding `aria-hidden="true"` subtrees).

### 3.3 Design Token Audit (`designTokens`, `includeTokens: true`)
Samples up to `maxElements` visible elements (`1200` default via `spector_diagnose`, or `300` `MAX_TOKEN_SCAN_ELEMENTS` when calling `runTokenAudit` directly) and up to `50` `:root`/`html` CSS custom properties (`MAX_CSS_VARIABLES`) to report frequency-sorted font families, sizes, weights, colors, radii, spacing, and `slopSignals`.

### 3.4 CSS Cascade Explainer (`cssCascade`)
When `selector` is provided and `includeCascade !== false`, queries CDP `CSS.getMatchedStylesForNode` and `CSS.getComputedStyleForNode`:
- **`resolution: "ranked"`:** Ranks matched author declarations by importance, inline style, `@layer` priority (including `!important` inversion), and CDP rule order, deduplicating `overridden` entries.
- **`resolution: "partial"`:** Returned when the top-ranked declaration is literal `revert` or `revert-layer` (`limitation`, `computedValue`, `authoredDeclarations`).
- **No Direct Author Match & Pseudo-Elements:** Returns `note` + `computedSummary` when no author rules match, and processes `::before` / `::after` rules when present.

### 3.5 Multi-Breakpoint Overflow (`breakpointAudits`) & Multi-Theme Audits (`themeAudits`)
- **`breakpointAudits`:** Runs `layoutForensics` at each requested breakpoint (`mobile`, `tablet`, `desktop`) via `withBreakpointMetrics(...)`, reporting overflow, clipping, `mobile` `touchTargetIssuesCount` + top-10 `touchTargetIssues`, and `targetLayout` (when `selector` is given), then restores the original viewport.
- **`themeAudits`:** When `colorSchemes` includes multiple themes (e.g. `["light", "dark"]`), the first theme populates the primary report and subsequent themes populate `themeAudits` (`colorScheme`, `contrastIssuesCount`, `unverifiableContrastCount`, `contrastIssues`, plus `designTokens` when `includeTokens: true`).

### 3.6 Before vs After Session Diff (`delta`)
Stores a bounded summary snapshot (FIFO, max `50` entries) per `(targetId, url, rootSelector, viewportKey, colorScheme)` after `enforceResponseBudget` succeeds. Subsequent runs on the same key return a `delta` block (`previousCapturedAt`, `changed`, and per-metric `{ before, after, diff }`).

### 3.7 Runtime Health (`runtimeHealth`)
- **Tab & Document Isolation:** Log entries carry `targetId`, `documentId`, and sanitized `pageUrl`.
- **Console & Network Formatting:** Consecutive identical console messages deduplicate with `count` and cap at `8000` UTF-16 chars (`textTruncated`, `originalTextLength`); failed network requests (`status >= 400` or `requestfailed`) strip query strings/bodies and redact inline secret segments.
- **Safe Buffer Consumption:** `clearLogs: true` drains returned logs **only after** target validation, analysis, and `enforceResponseBudget` succeed.
