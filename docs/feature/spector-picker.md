# Feature SSOT: Design Blueprint Picker, Snapshot & Verify (`spector_picker`)

Source: [src/tools/picker.ts](../../src/tools/picker.ts), [src/browser/overlay-script.ts](../../src/browser/overlay-script.ts), [src/browser/picker-payload.ts](../../src/browser/picker-payload.ts), [src/analyzers/design-blueprint.ts](../../src/analyzers/design-blueprint.ts), [src/analyzers/pin-forensics.ts](../../src/analyzers/pin-forensics.ts)

---

## 1. Scope & Workflow

`spector_picker` unifies developer-initiated pinning (`Alt + P` hotkey), AI-initiated overlay picking, programmatic baseline snapshots, and Before/After verification into one tool (`action: "get" | "pick" | "snapshot" | "verify" | "clear"`).

---

## 2. Parameters

| Parameter | Type | Default | Applies To | Description |
| :--- | :--- | :--- | :--- | :--- |
| `action` | `"get" \| "pick" \| "snapshot" \| "verify" \| "clear"` | `"get"` | All | `"get"` reads cached pins; `"pick"` opens the interactive overlay; `"snapshot"` pins a CSS selector programmatically; `"verify"` checks a pinned selector for Before/After deltas; `"clear"` empties the pin queue. |
| `selector` | `string` | — | `snapshot` | Required target CSS selector to baseline programmatically (e.g. `"main"`, `"#pricing-card"`). |
| `note` | `string` | — | `snapshot` | Optional annotation attached to a programmatic snapshot. |
| `pinId` | `string` | — | `verify` | Optional pin ID to verify (defaults to latest `target` -> `single` -> latest element pin). |
| `verifyAll` | `boolean` | `false` | `verify` | Verifies all cached/baseline element pins across their respective tabs and returns a batch report. |
| `includeScreenshot` | `boolean` | `true` (`false` for `snapshot`) | `get`, `pick`, `snapshot`, `verify` | Include cropped PNG screenshot(s). Set `false` for smaller responses without losing metadata. |
| `clearAfterRead` | `boolean` | `true` | `get` | Consumes returned pins from `PinStore` active queue (archiving them into `verificationBaseline` for `verify`) only after response budget validation succeeds. |
| `includeHoverState` | `boolean` | `false` | `get`, `pick`, `snapshot` | Forces `:hover` via CDP `CSS.forcePseudoState` to capture hover deltas & transitions. |
| `includeFocusState` | `boolean` | `false` | `get` | Enriches active-tab pin with `:focus-visible` pseudo-state delta via CDP. |
| `timeoutMs` | `number` | `30000` | `pick` | Wait timeout (`TIMEOUTS.PICKER_HOTKEY_DEFAULT_MS`) for developer click/drag. |
| `includeStyles` | `boolean` | `true` | `pick` | Extracts computed typography, layout, surface styles, subtree summary, and SVG/img metadata. |
| `role` | `"single" \| "target" \| "reference" \| "pin"` | `"single"` | `pick`, `snapshot` | Pin slot role: immediate (`single`), project A (`target`), reference B (`reference`), or multi-pin queue (`pin`). |
| `selectionMode` | `"element" \| "region"` | `"element"` | `pick` | Initial overlay hint: element click or region marquee drag (the overlay supports both automatically). |

---

## 3. Capabilities & Output Contract

### Design Blueprint Payload (`get`, `pick`, `snapshot`)
Each element or region pin includes:
- **Identity & Context:** `id`, `role`, `pinMode`, `selector`, `tagName`, `rect` (`x`, `y`, `width`, `height`), optional `note`, `tabUrl`, `tabTitle`, `targetId`, `documentId`, `elementId`, `domTree`, and `sections` (`dom`, `screenshot`) status.
- **Computed Styles (`includeStyles: true`):** Core typography (`color`, `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`) plus non-default layout/surface properties (`letterSpacing`, `textAlign`, `position`, `zIndex`, `overflow`, `flexDirection`, `justifyContent`, `alignItems`, `flexWrap`, `gridTemplateColumns`, `gridTemplateRows`, `gap`, `maxWidth`, `minWidth`, `padding`, `margin`, `backgroundColor`, `backgroundImage`, `borderRadius`, `border`, `boxShadow`, `backdropFilter`), deduplicated `subtreeSummary` (capped at `150` elements), and `<svg>` (inline markup `<= 2048` bytes) / `<img>` natural-vs-rendered metadata (up to `10` each).
- **Auto-Forensics (`forensics`, when anomalies exist):** Attaches `overriddenCss` (summarized CDP `CSS.getMatchedStylesForNode` overrides) and targeted `layoutIssues` (`horizontal-overflow`, `sticky-clipped-by-ancestor`, `content-clipped`, `stacking-trap`, `inactive-css`).

### Cross-Tab A/B Comparison (`target` vs `reference`)
When both **Reference (B)** (e.g. on a reference website tab) and **Target (A)** (on the local project tab) are pinned, `spector_picker({ action: "get" })` returns both pins plus a computed `comparison` diff (`dimensionDelta`, `styleDiffs`, `hoverDiffs`).

### Before/After Pin Verification (`verify`)
Re-evaluates cached/baseline element pin(s) (skipping `region` pins) against live DOM/CDP state on each pin's own `targetId` tab and returns `PinVerificationReport` (or `verified_batch` when `verifyAll: true`):
- **`status: "verified"`:** Reports `changed`, `rectDelta` (`xDiff`, `yDiff`, `widthDiff`, `heightDiff`, `before`, `after`), `styleChanges`, `forensicsDelta` (`resolvedIssues`, `remainingIssues`, `newIssues`), `afterForensics`, tab metadata (`targetId`, `tabUrl`, `tabTitle`), and an optional cropped PNG.
- **`status: "element_not_found"`:** Returned when the pinned selector no longer matches in the target tab (`changed: true`).
- **`status: "tab_closed"`:** Returned when the pin's original `targetId` tab has been closed (`changed: false`), without aborting verification of other tabs in a `verifyAll` batch.

### Live Enrichment & Staleness
- **Enrichment Statuses:** Requested `:hover` / `:focus-visible` enrichment reports `captured`, `failed`, `stale`, or `unavailable` without mutating the stored snapshot.
- **Active-Tab Scope:** Enrichment applies only to pins from the active target; pins from other tabs retain their historical snapshots (reading them is not a live validation of those tabs).
- **Stale / Failed Handling:** If the active document or DOM element (`elementId`) was replaced since capture, enrichment reports `stale` and omits pseudo-state deltas.
- **A/B `hoverDiffs`:** Omitted if either pin explicitly carries an unsuccessful hover enrichment status; cached snapshots without an unsuccessful status remain comparable.

---

## 4. Queue, Validation & Failure Modes

- **Payload Limits:** Browser picker payloads are validated with Zod before collection. Batches are capped at `10` pins (`TOKEN_BUDGETS.MAX_PIN_QUEUE`) and `512 KiB` (`TOKEN_BUDGETS.MAX_BROWSER_PAYLOAD_BYTES`).
- **Response Budget Recovery:** If cached screenshots push the response over `12 MiB` (`RESOURCE_LIMIT_EXCEEDED`), `clearAfterRead: true` **does not** delete the pins—retry with `includeScreenshot: false`.
- **Missing Pin / Cancellation / Timeout:** Missing cached pins return `NO_PICKED_ELEMENT`; pressing `Escape` returns `PICKER_CANCELLED`; exceeding `timeoutMs` returns `OPERATION_TIMEOUT`.
- **Queue Behavior:** Picker waiting (`action: "pick"`) runs outside the per-page operation queue so human clicks and `spector_interact` calls can complete selection concurrently.
