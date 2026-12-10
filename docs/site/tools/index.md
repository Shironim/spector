---
title: Tools Overview
description: Reference for Spector's six MCP tools covering Chrome CDP attach, tab routing, Alt+P picker, UI/a11y diagnose, screenshots, and interaction.
badge: Reference
---

| Tool | Purpose |
|---|---|
| [`spector_attach`](/docs/tools/session-and-tabs) | Connect to local Chrome using CDP, with optional dedicated-profile launch. |
| [`spector_tabs`](/docs/tools/session-and-tabs) | List/select tabs and navigate or reload the active page. |
| [`spector_picker`](/docs/tools/picker) | Capture design pins, snapshots, A/B comparisons, and before/after verification. |
| [`spector_diagnose`](/docs/tools/diagnose) | Run layout, accessibility, CSS cascade, token, and runtime diagnostics. |
| [`spector_capture_screenshot`](/docs/tools/screenshots-and-interaction) | Capture selector, viewport, full-page, responsive, and theme screenshots. |
| [`spector_interact`](/docs/tools/screenshots-and-interaction) | Trigger lightweight click, hover, fill, press, or scroll actions for visual inspection. |

## Suggested review sequence

1. Use `spector_tabs` to confirm the intended page is active.
2. Use `spector_picker` to record a precise target and its visual context.
3. Apply the UI change, then use picker verification to inspect the delta.
4. Run `spector_diagnose` for broader layout and accessibility findings.
5. Capture the final responsive states with `spector_capture_screenshot`.

Spector reports browser observations. Static diagnostics and source-file hints should be read with their coverage and status metadata; they do not prove behavior outside the inspected browser state.
