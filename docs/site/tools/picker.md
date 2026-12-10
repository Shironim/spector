---
title: Design Picker
description: Select elements or regions with Alt+P, snapshot selectors, compare Target A vs Reference B pins, and verify before/after changes.
badge: Tool
---

`spector_picker` combines the browser `Alt + P` visual annotation overlay with programmatic selector snapshots, A/B comparison, and before/after verification.

## Actions

| Action | Behavior |
|---|---|
| `get` | *(Default)* Retrieve pin(s) and optional `comparison` already captured via `Alt + P`, optionally enriching active-tab pins with `:hover` / `:focus-visible` deltas. |
| `pick` | Launch the interactive picker overlay in the active tab and wait for element click or region drag selection. |
| `snapshot` | Programmatically pin a known CSS selector as a baseline without opening the overlay (`selector` required). |
| `verify` | Recapture pinned/snapshotted element selector(s) across their respective tabs after code edits and return a `PinVerificationReport` (or `verified_batch` with `verifyAll: true`). |
| `clear` | Empty the active pin queue and verification baseline, returning `{ cleared }`. |

## Parameters

| Parameter | Type | Default | Applies to / Behavior |
|---|---|---|---|
| `action` | `"get" \| "pick" \| "snapshot" \| "verify" \| "clear"` | `"get"` | Operation to perform. |
| `selector` | `string` | — | Required CSS selector for `action: "snapshot"` (e.g. `"main"`, `"#pricing-card"`). |
| `note` | `string` | — | Optional note/label attached to a programmatic `snapshot`. |
| `pinId` | `string` | — | Optional pin ID to verify with `action: "verify"` (defaults to `target` pin, then `single`, then latest verifiable element pin). |
| `verifyAll` | `boolean` | `false` | Verify all cached/baseline element pins across their respective tabs on `action: "verify"` and return a `verified_batch` report. |
| `includeScreenshot` | `boolean` | `true` (`false` on `snapshot`) | Include cropped PNG screenshot(s). Defaults to `true` on `get`, `pick`, and `verify`, and `false` on `snapshot`. |
| `clearAfterRead` | `boolean` | `true` | Consume returned pins from the active queue on `action: "get"` (archiving them to `verificationBaseline` for `verify`) only after the response passes byte-budget checks. |
| `includeHoverState` | `boolean` | `false` | Force `:hover` via CDP (`CSS.forcePseudoState`) to extract hover style deltas and CSS `transition` metadata. |
| `includeFocusState` | `boolean` | `false` | Enrich active-tab pin(s) with CDP `:focus-visible` style deltas and CSS `transition` metadata on `action: "get"`. |
| `timeoutMs` | `number` | `30000` | Timeout in milliseconds waiting for developer selection on `action: "pick"`. |
| `includeStyles` | `boolean` | `true` | Extract computed typography/layout/surface styles, `subtreeSummary`, and SVG/image `assets` on `action: "pick"`. |
| `role` | `"single" \| "target" \| "reference" \| "pin"` | `"single"` | Initial pin slot role for `pick` (and `snapshot`): `"single"` replaces queue; `"target"` (A) and `"reference"` (B) pair for A/B comparison; `"pin"` appends to multi-pin queue. |
| `selectionMode` | `"element" \| "region"` | `"element"` | Initial selection hint for `action: "pick"`. The overlay supports both element click and drag-region selection automatically. |

## Browser Overlay Controls (`Alt + P` or `action: "pick"`)

- **Hover & Click:** Hover highlights DOM elements with tag/id/class and rendered dimensions; click to lock the target and open the annotation popover.
- **Drag Region:** Drag any rectangle (`>= 8×8 px`) to pin a viewport region (`pinMode: "region"`).
- **Tree Navigation:** Press `↑` / `↓` or hold `Shift + Scroll` to step up to parent elements or down into child elements before clicking.
- **Multi-Pin Queue:** Click `+ Pin` or press `Shift + Enter` inside the popover to queue up to **10 pins** (`MAX_PIN_QUEUE = 10`) with numbered markers (`#1`, `#2`, ...).
- **Role Cycling:** Click the role button (`Pin` / `Target A` / `Ref B`) to assign slots for A/B comparison across tabs or components.
- **Send / Cancel:** Press `Enter` (or click `Send ↵`) to send to Spector; press `Escape` to dismiss the popover or cancel picking (`PICKER_CANCELLED`).

## Blueprint Payload, Auto-Forensics & Pseudo-State Transitions

Picked and snapshotted elements capture:

- **Design Blueprint:** `selector`, `tagName`, `rect`, filtered `computedStyles`, `subtreeSummary` (typography clusters, surfaces, radii, spacing gaps up to 150 descendants), `assets` (up to 10 SVGs with inline markup <= 2048 B and up to 10 images), and compressed `domTree`.
- **Auto-Forensics (`forensics`):** Automatically attaches `overriddenCss` (CDP matched-rule overrides) and targeted `layoutIssues` (`horizontal-overflow`, `sticky-clipped-by-ancestor`, `content-clipped`, `stacking-trap`, `inactive-css`) for element pins.
- **Pseudo-State Deltas & CSS Transitions:** When `includeHoverState` or `includeFocusState` is enabled, Spector finishes finite `CSSTransition` instances via `el.getAnimations()`, records changed properties in `changes`, and attaches CSS `transition` metadata (`property`, `duration`, `timingFunction`) when a non-zero transition is present.

### `enrichment` and `sections` Statuses

- `enrichment.hover` / `enrichment.focus`: `status` is `"captured"`, `"failed"`, `"stale"` (document or element changed since pick), or `"unavailable"` (e.g. region pins without an element selector). Hover/focus enrichment only runs on pins belonging to the active target; other-tab pins remain historical snapshots.
- `sections.dom` / `sections.screenshot`: `status` is `"captured"`, `"failed"`, `"not_requested"` (`includeScreenshot: false`), or `"unavailable"` (e.g. `dom` on region pins).

## Before/After Verification (`action: "verify"`)

`spector_picker({ action: "verify" })` re-queries the pinned `selector` on its original `targetId` tab (after edits) and returns a `PinVerificationReport` alongside an optional fresh screenshot. Pass `verifyAll: true` to verify every cached/baseline element pin across tabs in one `verified_batch` response (`{ status: "verified_batch", count, results }`):

- `status`: `"verified"`, `"element_not_found"`, or `"tab_closed"` (`changed: false`; does not abort other tabs in a `verifyAll` batch)
- `pinId`, `selector`, `note`, `changed`, `verifiedAt`, plus tab metadata (`targetId`, `tabUrl`, `tabTitle`)
- `rectDelta`: `{ xDiff, yDiff, widthDiff, heightDiff, before, after }`
- `styleChanges`: `Record<string, { before?: string; after?: string }>`
- `forensicsDelta`: `{ resolvedIssues, remainingIssues, newIssues }` comparing before vs after `forensics`
- `afterForensics`: full `PinForensicsSummary` observed on the current element

If a response exceeds the `12 MiB` byte budget due to screenshots, retry with `includeScreenshot: false`.
