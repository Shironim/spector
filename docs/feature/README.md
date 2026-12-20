# Spector Feature Documentation (SSOT)

This directory is the **Single Source of Truth (SSOT)** for Spector's architecture, 6 core MCP tools, and engine invariants.

## Design Principles

1. **Human-to-AI Visual Bridge:** Developer points at an element/region in their live physical Chrome (`Alt + P`) with an optional note; Spector delivers a distilled Design Blueprint + auto-attached CSS/layout forensics.
2. **Before/After Determinism:** After editing source code, the agent calls `spector_picker({ action: "verify" })` to get exact `rectDelta`, `styleChanges`, `forensicsDelta`, and a fresh screenshot.
3. **Token-Lean Evidence:** Never dump raw `outerHTML`. Strip defaults, cap scan budgets, and attach forensics only when anomalies exist.
4. **Shared-Browser Safety:** Coordinates per-page operations with an explicit queue, validates target identity (`TARGET_CHANGED`, `expectedUrl`), and preserves physical Chrome sessions on disconnect.

## Feature Modules (6 Core Tools)

| Document | Tools | Responsibility |
| :--- | :--- | :--- |
| [`session-and-tabs.md`](./session-and-tabs.md) | `spector_attach`, `spector_tabs` | Loopback CDP attach (`http://`, `ws://`, `"auto"`, `"shared"`/`SPECTOR_SHARED_CHROME=1` isolated `BrowserContext`), `headless`/`sessionKey`, tab discovery & switching (`index`/`url`/`title`/`latest`), `http://`/`https://` navigation (with scheme + cloud metadata SSRF guard, optional `SPECTOR_ALLOWED_ORIGINS`, SPA settling delay) & reload (`clearLogsOnNavigate`), and `TARGET_CHANGED` recovery. |
| [`spector-picker.md`](./spector-picker.md) | `spector_picker` | Point → Annotate → Send `Alt+P` overlay, Design Blueprints, auto-forensics, programmatic `snapshot`, `:hover`/`:focus-visible` deltas, cross-tab A/B `comparison`, and Before/After `verify`. |
| [`spector-diagnose.md`](./spector-diagnose.md) | `spector_diagnose` | Grouped compact (`detail: "compact"`), raw (`"full"`), minimal diff (`"delta"`), and interactive-element map (`"interactive"`) layout/scroll/clipping forensics, WCAG AA contrast (skipping `aria-hidden`/separators) & tiered mobile touch targets (`error <24px`, `advisory 24–43px`), DOM→`sourceFile` mapping, design tokens, CDP CSS cascade, multi-theme `colorSchemes`, session `delta`, and scoped runtime logs. |
| [`spector-inspect.md`](./spector-inspect.md) | `spector_capture_screenshot`, `spector_interact` | Single-`viewport`, multi-breakpoint, and multi-theme (`colorSchemes`) PNG/JPEG/WebP screenshots (`format`, `quality`, `timeoutMs`) with rAF stabilization, optional `hideDevtoolsOverlays` / `hideSelectors`, and viewport/media restoration, plus lightweight UI inspection triggers (`click` and `press` with same-tab navigation, `hover`, `fill` with redacted `value`, `scrollTo` with `scrolled` feedback) and DOM candidate hints. |
| [`engine-and-budgets.md`](./engine-and-budgets.md) | *(Internal Engine)* | Per-page operation queue, nested collector ownership, coverage accounting, response/screenshot/picker budgets, and fail-safe `SpectorError` codes. |

## Internal Architecture & Standalone Analyzers

- Shared contracts and constants reside under `src/utils/types.ts` and `src/utils/constants.ts`, enforced by ESLint `import-x/no-restricted-paths` (`strictTypeChecked`) and `knip`.
- `src/analyzers/error-correlation.ts` provides pure deterministic `correlateConsoleAndNetworkErrors` and `summarizeResponsiveOverflowSweep` helpers (unit-tested; not yet wired into live `spector_diagnose` capture flow).
