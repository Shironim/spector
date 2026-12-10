---
title: Introduction
description: Visual inspection, design annotation, and CSS forensics for live Chrome sessions.
badge: v1.2.1
---

**Spector** (`@dimassetoid/spector`) is an MCP server that connects an AI coding agent to a local Google Chrome session over Chrome DevTools Protocol (CDP). Inspect a live page, select an element with `Alt + P`, capture a design blueprint, and compare the same element after code changes.

## What Spector provides

| Tool | Purpose |
|---|---|
| `spector_attach` | Connect to local Chrome or launch a dedicated development profile. |
| `spector_tabs` | List and select tabs, navigate to local or same-origin routes, and reload. |
| `spector_picker` | Pick, annotate, snapshot, compare, and verify elements or regions. |
| `spector_diagnose` | Inspect layout, accessibility, CSS cascade, design tokens, and browser runtime errors. |
| `spector_capture_screenshot` | Capture elements, pages, responsive breakpoints, and color schemes. |
| `spector_interact` | Trigger clicks, hover states, and scrolling during visual audits. |

Spector works with live pages built using Vue, Nuxt, React, Next.js, Svelte, or plain HTML. Diagnostics are observations of the current browser page; framework source mapping is best-effort in development builds.

## A typical visual review

1. Install Spector and register it with your MCP client.
2. Open your project in Chrome, then connect with `spector_attach` (or allow on-demand attach).
3. Use `spector_picker({ action: "pick" })` or press `Alt + P` in Chrome to capture a target.
4. Make the UI change, then call `spector_picker({ action: "verify" })` to compare geometry, styles, forensics, and a fresh screenshot.
5. Use `spector_diagnose` for broader layout, accessibility, CSS, and runtime checks.

See [installation](/docs/guide/installation), [tool reference](/docs/tools), and [browser safety and limits](/docs/reference/safety-and-limits).
