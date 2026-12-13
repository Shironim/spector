---
title: UI Diagnostics
description: Inspect layout anomalies, WCAG 2.2 accessibility, CSS cascade, design tokens, multi-breakpoint/theme audits, and runtime health.
badge: Tool
---

`spector_diagnose` runs layout forensics, accessibility checks, optional design-token distribution, CDP CSS cascade analysis, multi-breakpoint/multi-theme audits, before/after deltas, and scoped runtime logs against the active tab.

## Parameters

| Parameter | Type | Default | Behavior / Constraints |
|---|---|---|---|
| `selector` | `string` | — | Optional CSS selector for CDP `cssCascade` inspection and per-breakpoint `targetLayout`. |
| `rootSelector` | `string` | — | Scope layout, accessibility, and token scanning to a subtree (e.g. `"main"`, `"#checkout-modal"`). Missing root returns `ELEMENT_NOT_READY`. |
| `maxElements` | `number` (int) | `1200` | Maximum visible elements visited in layout forensics (`1–2500`). Accessibility and token audits default to `300` unless `maxElements` is specified. |
| `breakpoints` | `("mobile" \| "tablet" \| "desktop")[]` | — | Audit horizontal overflow, clipping, mobile touch targets, and `targetLayout` at `mobile` (`375×812`), `tablet` (`768×1024`), and `desktop` (`1440×900`). |
| `consoleLevel` | `"error" \| "warn" \| "all"` | `"error"` | Severity filter for `runtimeHealth.consoleErrors`. |
| `clearLogs` | `boolean` | `false` | Clear returned console/failed-network logs only after analysis and response-budget checks succeed. |
| `includeCascade` | `boolean` | `true` | Run CDP `CSS.getMatchedStylesForNode` cascade resolution when `selector` is provided. |
| `includeAccessibility` | `boolean` | `true` | Run WCAG AA contrast, accessible-name, heading hierarchy, and mobile touch-target checks. |
| `includeTokens` | `boolean` | `false` | Collect typography, color, border-radius, spacing, `:root` CSS variables, and `slopSignals` distributions. |
| `cascadeProperties` | `string[]` | — | Custom CSS property list to inspect in `cssCascade` (defaults to Spector's core layout/visual property set). |
| `runtimeScope` | `"current-document" \| "active-tab" \| "browser-session"` | `"active-tab"` | Isolate runtime logs to the current document navigation, the active tab, or all attached tabs. |
| `detail` | `"compact" \| "full" \| "delta" \| "interactive"` | `"compact"` | `"compact"` groups repetitive issues by normalized selector pattern; `"full"` returns ungrouped issue arrays; `"delta"` returns only `summaryCounts`, `delta`, and compact `runtimeHealth`; `"interactive"` runs a fast-path scan returning up to `60` visible interactive elements with selectors. |
| `viewport` | `"mobile" \| "tablet" \| "desktop"` | — | Emulate a single viewport preset for the primary diagnosis (restored afterward). |
| `colorScheme` | `"light" \| "dark"` | — | Emulate `prefers-color-scheme` during diagnosis (restored afterward). |
| `colorSchemes` | `("light" \| "dark")[]` | — | Audit multiple `prefers-color-scheme` themes in one call (overrides `colorScheme` and populates `themeAudits` for additional themes). |
| `reducedMotion` | `boolean` | — | Emulate `prefers-reduced-motion` (`reduce` vs `no-preference`) during diagnosis (restored afterward). |

## Layout Sampling & Prioritization

When scanning large pages without `rootSelector` and the DOM exceeds `maxElements`:

- **Open Dialog Prioritization:** Visible `[role="dialog"]` and `[aria-modal="true"]` subtrees are moved ahead of background page nodes so active modals are audited before hitting the element cap.
- **Table Row Sampling (`tbody > tr`):** In `tbody > tr` or `[role="rowgroup"] > [role="row"]` groups with more than 4 rows, Spector inspects the first 3 rows and the last row while skipping middle rows (reported in `coverage.skippedRepetitiveElements`).
- **Exclusions:** Elements inside `[data-spector-activity]` and hidden ancestors (`display: none`, `visibility: hidden`, `content-visibility: hidden`) are skipped.

## Accessibility & Exclusions

**Best-effort accessible names:** `aria-labelledby` references, `label[for]` associations, and wrapping `<label>` elements are resolved against their non-empty accessible text (`aria-label`, text content, `img[alt]`, or `svg title`). An empty `missingNames` list still does not prove every control is named; confirm edge cases in the browser's accessibility tree.

- **WCAG 2.2 Tiered Touch Targets:** Checked when `viewport === "mobile"`, `breakpoints` includes `"mobile"`, or `clientWidth <= 768`. Non-inline interactive elements smaller than `24×24 px` report `severity: "error"` (`minRequired: 24`), while targets `24–43 px`—or inline `<a>` / `[role="link"]` targets under `44 px`—report `severity: "advisory"` (`minRequired: 44`).
- **Decorative Exclusions:** Nodes with `aria-hidden="true"` (or inside an `aria-hidden="true"` ancestor) are excluded from heading, missing-name, touch-target, and non-interactive contrast checks. Pure separator glyphs matching `/^[\s|/•·—–\-]+$/` are skipped from contrast checks.

## Source Mapping, CSS Cascade, Themes & Deltas

- **Best-Effort `sourceFile` Mapping:** Findings include `sourceFile` when framework dev metadata is exposed in the DOM—supporting **Vue 3 / Nuxt** (`__vueParentComponent.type.__file`), **React 17/18** (`_debugSource`), and **React 19** (`_debugStack`).
- **CSS Cascade (`cssCascade`):** Uses CDP `CSS.getMatchedStylesForNode` and `CSS.getLayersForNode`. Each property entry reports `resolution: "ranked"` (with `winningValue`, `winningSource`, and `overridden`) or `resolution: "partial"` (for `revert` / `revert-layer` declarations, returning `authoredDeclarations` and observed `computedValue`). Pseudo-elements are reported under `pseudoElements.before` / `pseudoElements.after`, and `computedSummary` is included as a fallback when no author rules match.
- **Breakpoints & `themeAudits`:** Providing `selector` with `breakpoints` adds `targetLayout` (`rect`, `display`, `flexDirection`, `gridTemplateColumns`, `fontSize`, `visibility`) per breakpoint. Multi-theme `colorSchemes` populates `themeAudits` with per-theme contrast counts/issues and optional `designTokens`. Note that `prefers-color-scheme` emulation does not toggle class-only `.dark` theme switches.
- **Session `delta`:** Spector stores up to `50` recent diagnose summaries keyed by `(targetId, url, rootSelector, viewportKey, colorScheme)` and includes a `delta` diff when re-running the same scope.

Viewport and media emulation are always restored after diagnosis; if restoration fails, Spector returns `VIEWPORT_RESTORE_FAILED`.
