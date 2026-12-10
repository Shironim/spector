---
title: Visual Review Workflow
description: Use Spector's visual picker and diagnostics in a repeatable review loop.
badge: Guide
---

Spector provides six tools for inspecting and interacting with a live browser session. The picker supports both developer-driven selection from Chrome and tool-driven selection from an MCP client.

## Capture and compare a UI element

1. Connect to Chrome with `spector_attach` if no tool has attached yet.
2. Call `spector_picker({ action: "pick" })`, or press `Alt + P` in an attached tab.
3. Select an element or drag a region, optionally add a note, and send the pin.
4. Make the code change in your project.
5. Call `spector_picker({ action: "verify" })` to recapture the pinned selector and review the before/after changes.

You can also use `spector_picker({ action: "snapshot", selector: "main" })` to inspect a known selector without opening the picker overlay. `spector_diagnose` provides a wider page audit, while `spector_capture_screenshot` records visual states at requested viewport and color-scheme settings.

## Browser session behavior

Spector attaches to a local Chrome browser context and selects a tab for browser operations. Use `spector_tabs({ action: "list" })` to inspect open tabs and `spector_tabs({ action: "select", ... })` to choose the target explicitly. If the selected tab is closed outside Spector, select a current tab again before continuing.
