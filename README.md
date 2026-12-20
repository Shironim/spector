# spector

[![npm version](https://img.shields.io/npm/v/@dimassetoid/spector.svg?style=flat-square)](https://www.npmjs.com/package/@dimassetoid/spector)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![MCP Compatible](https://img.shields.io/badge/MCP-Compatible-green.svg?style=flat-square)](https://modelcontextprotocol.io)

**Spector** is a 6-tool visual annotation and CSS forensics MCP server for live Google Chrome sessions over Chrome DevTools Protocol (CDP). Point at any element or region with `Alt + P`, add an optional note, and give your AI coding agent a Design Blueprint with computed CSS and layout forensics — then verify Before vs After diffs after edits.

---

## Prerequisites

- **Google Chrome or Chromium** installed locally (`CHROME_PATH` env var overrides auto-detection).
- **Node.js** (required only when installing or running via `npm` / `npx`; standalone binaries have no runtime dependency).
- **Bun** (required only for building or running tests from source).

---

## Quick Start

### 1. Install & Verify

**Standalone binary (Linux & macOS, x64 / arm64):**

```sh
curl -fsSL https://raw.githubusercontent.com/Shironim/spector/master/install.sh | sh
```

**Standalone binary (Windows PowerShell x64):**

```powershell
irm https://raw.githubusercontent.com/Shironim/spector/master/install.ps1 | iex
```

**Or via npm:**

```sh
npm i -g @dimassetoid/spector
```

Verify installation and install the `spector-inspect` skill (defaults to `.agents/skills/spector-inspect/SKILL.md`, accessible across harnesses; pass `--harness antigravity|claude|codex|opencode|all` to target specific harnesses):

```sh
spector --version
spector init
# or target specific harnesses:
spector init --harness antigravity,claude,codex,opencode
```

### 2. Configure Your MCP Client (4 Supported Harnesses)

Only **Antigravity**, **Claude Code**, **Codex**, and **OpenCode** are supported.

**Antigravity** (`~/.gemini/antigravity/mcp_config.json` or `~/.gemini/antigravity-cli/mcp_config.json`) & **Claude Code** (`.mcp.json`):

```json
{
  "mcpServers": {
    "spector": {
      "command": "spector",
      "args": ["serve"]
    }
  }
}
```

**Codex** (`.codex/config.toml`):

```toml
[mcp_servers.spector]
command = "spector"
args = ["serve"]
```

**OpenCode** (`opencode.json`):

```json
{
  "mcp": {
    "spector": {
      "type": "local",
      "command": ["spector", "serve"]
    }
  }
}
```

If you use the npm package without a global install (also printed by `spector init`), replace `"spector"` with `"npx"` and `["-y", "@dimassetoid/spector", "serve"]`.

Spector communicates over `stdin`/`stdout` (internal logs write to `stderr`). Launch a ready Chrome CDP session with `spector live [url]` (or start Chrome with `--remote-debugging-port=9222`), pass `cdpUrl: "auto"` (isolated per-window ephemeral port/profile) or `cdpUrl: "shared"` / `SPECTOR_SHARED_CHROME=1` (1 shared Chromium daemon with an isolated `BrowserContext` per window), and manage updates/telemetry via `spector stats` and `spector update`.

---

## Core Capabilities

- **Session-Preserving Chrome Attach (`spector_attach`, `spector_tabs`):** Connects to local Chrome (`localhost`, `127.0.0.1`, `::1`), supports `cdpUrl: "auto"` (isolated per-window ephemeral port/profile) and `cdpUrl: "shared"` / `SPECTOR_SHARED_CHROME=1` (`1` shared Chromium process with an isolated `BrowserContext` per window), optional `sessionKey` and `headless` (`--headless=new`), and keeps cookies/auth sessions intact without killing physical/shared Chrome on disconnect. Navigates public or local `http://`/`https://` routes (with scheme + cloud metadata SSRF guard and optional `SPECTOR_ALLOWED_ORIGINS`) with automatic per-tab log clearing (`clearLogsOnNavigate: true`).
- **Point → Annotate → Send Overlay (`Alt + P` & `spector_picker`):**
  - Click an element or drag a region automatically, and step up/down the DOM tree with `↑`/`↓` (or `Shift + Scroll`).
  - Add notes, queue up to `10` pins (`+ Pin`), compare Target A vs Reference B across tabs, or snapshot selectors programmatically (`action: "snapshot"`).
  - **Auto-Forensics & Before/After Verification (`action: "verify"`):** Attaches overridden CSS cascade rules and layout traps on pin, then returns `rectDelta`, `styleChanges`, `forensicsDelta`, and a cropped PNG after edits.
- **Compact UI & CSS Forensics (`spector_diagnose`):**
  - **Grouped compact, delta & interactive output (`detail: "compact"` default):** Collapses repetitive findings by selector pattern; pass `detail: "full"` for raw arrays, `detail: "delta"` for minimal diff-only re-checks, or `detail: "interactive"` for a fast-path map of visible interactive elements.
  - **Layout & clipping traps:** Detects document horizontal overflow, scrollable table overflow (`internalHorizontalScroll`), viewport/container-clipped interactive elements (`clippedInViewport`), sticky/z-index traps, inactive CSS, and broken images/fonts, prioritizing open `[role="dialog"]` / `[aria-modal="true"]` roots and sampling repetitive table rows when exceeding `maxElements` (`1200` default, `2500` max).
  - **WCAG 2.2 accessibility & multi-theme (`colorSchemes`):** Audits computed color contrast (excluding `aria-hidden="true"` non-interactive subtrees and pure decorative separators), missing accessible names, heading hierarchy, and mobile touch targets separated into `error` (`<24px` non-inline) and `advisory` (`24–43px`).
  - **DOM → Source File Mapping (`sourceFile`):** Resolves dev-mode component paths for Vue 3/Nuxt (`__vueParentComponent`), React 17/18 (`_debugSource`), and React 19 (`_debugStack`).
  - **Session Diff (`delta`) & Scoped Logs:** Tracks per-`(targetId, url, rootSelector, viewportKey, colorScheme)` baselines across runs and isolates console/network logs by `current-document`, `active-tab`, or `browser-session`.
- **Viewport, Breakpoint & Theme Snapshots (`spector_capture_screenshot`, `spector_interact`):** Captures single `viewport`, `mobile`/`tablet`/`desktop` `breakpoints`, and batch `colorSchemes: ["light", "dark"]` screenshots (`png`, `jpeg`, or `webp` with `quality` and `timeoutMs`) with rAF stabilization, `hideDevtoolsOverlays` / `hideSelectors`, and automatic viewport/media restoration; triggers `click` and `press` (allowing same-tab navigations), `hover`, `fill` (auto-redacted `value`), and `scrollTo` (with `scrolled` feedback) plus DOM existence & candidate hints on failure.

---

## Tools Reference (6 Core Tools)

| Tool | Purpose |
| :--- | :--- |
| `spector_attach` | Connects to local Chrome CDP (`cdpUrl`: endpoint URL, `"auto"`, or `"shared"` / `SPECTOR_SHARED_CHROME=1`; supports `headless` and `sessionKey`). |
| `spector_tabs` | Lists open tabs (`"list"`), switches active tab (`"select"`), reloads (`"reload"`), or navigates `http://`/`https://` routes (`"navigate"`) with SSRF/scheme guards. |
| `spector_picker` | Retrieves `Alt + P` Blueprints + auto-forensics (`"get"`), opens the overlay (`"pick"`), snapshots a selector (`"snapshot"`), verifies Before vs After diffs (`"verify"`), or clears the queue (`"clear"`). |
| `spector_diagnose` | Runs grouped layout/scroll/clipping forensics, WCAG 2.2 contrast & tiered touch targets, `sourceFile` mapping, optional design tokens (`includeTokens`), CDP CSS cascade, `colorSchemes` contrast matrix, session `delta`, and scoped runtime logs. |
| `spector_capture_screenshot` | Captures element, page, single `viewport`, `mobile`/`tablet`/`desktop` `breakpoints`, and batch `colorSchemes` screenshots (`png`/`jpeg`/`webp`) with optional overlay hiding and automatic viewport & media restoration. |
| `spector_interact` | Triggers lightweight UI states (`click` and `press` including same-tab navigation, `hover`, `fill`, `scrollTo`) with Playwright selector support and DOM candidate diagnostics on failure. |

Full parameter contracts, engine invariants, and resource budgets live in **[docs/site/index.md](docs/site/index.md)** and **[docs/site/reference/safety-and-limits.md](docs/site/reference/safety-and-limits.md)**.

### Architecture & Analyzer Note

Shared types and constants live under `src/utils/types.ts` and `src/utils/constants.ts` (legacy root re-exports preserved), enforced by ESLint `import-x/no-restricted-paths`. Pure deterministic correlation helpers (`correlateConsoleAndNetworkErrors`, `summarizeResponsiveOverflowSweep`) are available in `src/analyzers/error-correlation.ts` and covered by unit tests (not yet wired into live `spector_diagnose` output).

---

## Development

```sh
bun install
bun run lint
bun test tests/unit
bunx --no-install tsc --noEmit
bun run build
bun run test:regressions   # Requires local Chrome or SPECTOR_TEST_CHROME
```

---

## License

MIT © [Shironim/spector](https://github.com/Shironim/spector)
