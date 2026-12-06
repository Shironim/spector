import fs from 'node:fs';
import path from 'node:path';
import { SPECTOR_VERSION } from '../constants.js';

export const SPECTOR_SKILL_CONTENT = `---
name: spector-inspect
description: Live browser sharing, physical Chrome CDP attachment, Alt+P Design Blueprint extraction (typography, subtree summary, :hover/:focus-visible deltas, auto-forensics), multi-pin A/B comparison, Before/After verification, compact layout/a11y/cascade forensics with Vue/React sourceFile mapping, and multi-breakpoint screenshots using Spector.
---

# Skill: Spector Browser Inspector (\`spector-inspect\`)

> Use this skill when working with the developer's live Google Chrome session via **Spector** — a **6-tool Human-to-AI Visual Annotation & UI Forensics MCP Server** over Chrome DevTools Protocol (CDP). Works across Vue, Nuxt, React, Next.js, Svelte, and plain HTML.

---

## 1. Core Operating Principles

1. **Physical Chrome Reality (CDP First):**
   - Spector attaches via CDP to local Chrome (\`http://localhost:9222\`, \`cdpUrl: "auto"\` for isolated ephemeral per-window port/profile, or \`cdpUrl: "shared"\` / \`SPECTOR_SHARED_CHROME=1\` for 1 shared Chromium daemon with an isolated \`BrowserContext\` per window). Accepts optional \`sessionKey\` and \`headless\`.
   - Cookies, auth sessions, and local domains (\`localhost:port\`, \`.test\`, Docker) are preserved; disconnecting closes only an owned isolated \`BrowserContext\` and never kills shared/physical Chrome.
   - Multi-step interactive flows and E2E scripts stay separate; use \`spector_tabs({ action: "select", latest: true })\` when attaching to an externally opened tab.
2. **Point-and-Prompt Fast Path:**
   - Whenever the user refers to *"the element I clicked"*, *"compare this with that"*, or pinned items via \`Alt + P\`, **always call \`spector_picker({ action: "get" })\` first**.
3. **Structured Forensics & Compact Context:**
   - \`spector_diagnose\` defaults to \`detail: "compact"\` (grouping repetitive findings by selector pattern) and \`clearLogs: false\` (preserving buffered runtime logs across calls).
   - Use \`sourceFile\` (dev-mode Vue 3/Nuxt, React 17/18 \`_debugSource\`, React 19 \`_debugStack\`) and \`delta\` (session before/after diff) to jump straight to source files and verify fixes.

---

## 2. Tool Map (6 Core Tools)

| Tool | Role |
| :--- | :--- |
| \`spector_attach\` | Connects to local Chrome CDP (\`cdpUrl\`: URL, \`"auto"\`, or \`"shared"\` / \`SPECTOR_SHARED_CHROME=1\`; \`autoSelectActiveTab\`, \`autoLaunch\`, \`headless\`, \`sessionKey\`). |
| \`spector_tabs\` | Lists open tabs (\`"list"\`), switches active tab (\`"select"\`), reloads (\`"reload"\`), or navigates local dev / same-origin routes (\`"navigate"\`, \`clearLogsOnNavigate: true\` default). |
| \`spector_picker\` | Retrieves \`Alt+P\` Design Blueprints + auto-forensics (\`"get"\`), opens overlay (\`"pick"\`), snapshots a selector (\`"snapshot"\`), verifies Before vs After diffs (\`"verify"\`), or clears the pin queue (\`"clear"\`). |
| \`spector_diagnose\` | Runs grouped (\`detail: "compact"\`) layout/scroll/clipping forensics (\`internalHorizontalScroll\`, \`clippedInViewport\`), WCAG 2.2 contrast & mobile touch targets (\`error <24px\`, \`advisory 24-43px\`), DOM→\`sourceFile\` mapping, optional \`rootSelector\` / \`maxElements\` / \`includeTokens\` / \`reducedMotion\`, CDP CSS cascade (\`selector\`), \`colorSchemes\`, session \`delta\`, and scoped logs (\`runtimeScope\`). |
| \`spector_capture_screenshot\` | Captures element, viewport, full-page, \`mobile\`/\`tablet\`/\`desktop\` breakpoints, and batch \`colorSchemes: ["light", "dark"]\` PNGs with optional \`hideDevtoolsOverlays\` / \`hideSelectors\` / \`reducedMotion\` and automatic viewport & media restoration. |
| \`spector_interact\` | Triggers lightweight UI states (\`click\` including same-tab navigation, \`hover\`, \`scrollTo\`) with CSS or Playwright locators (\`text=\`, \`role=\`) during visual audits. |

---

## 3. Common Workflows

- **Point-and-Prompt + Verify:** \`spector_picker({ action: "get", includeHoverState: true })\` → edit code → \`spector_picker({ action: "verify" })\`.
- **Full Page Audit:** \`spector_diagnose({ breakpoints: ["mobile", "desktop"], runtimeScope: "current-document" })\` → edit code → re-run \`spector_diagnose\` to inspect the \`delta\` block.
- **Clean Multi-Theme Screenshot:** \`spector_capture_screenshot({ breakpoints: ["mobile", "desktop"], colorSchemes: ["light", "dark"], hideDevtoolsOverlays: true })\`.
`;

export type SpectorHarness = 'antigravity' | 'claude' | 'codex' | 'opencode';

const HARNESS_SKILL_DIRS: Record<SpectorHarness, string> = {
  antigravity: '.agents/skills/spector-inspect',
  claude: '.claude/skills/spector-inspect',
  codex: '.codex/skills/spector-inspect',
  opencode: '.opencode/skills/spector-inspect',
};

export function parseSpectorHarnesses(raw?: string): SpectorHarness[] {
  if (!raw || !raw.trim()) return ['antigravity'];
  const tokens = raw.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return ['antigravity'];
  const resolved = new Set<SpectorHarness>();
  for (const token of tokens) {
    if (token === 'all') {
      resolved.add('antigravity');
      resolved.add('claude');
      resolved.add('codex');
      resolved.add('opencode');
    } else if (token === 'antigravity') {
      resolved.add('antigravity');
    } else if (token === 'claude' || token === 'claude-code') {
      resolved.add('claude');
    } else if (token === 'codex') {
      resolved.add('codex');
    } else if (token === 'opencode') {
      resolved.add('opencode');
    } else {
      throw new Error(`Unsupported harness '${token}'. Supported: antigravity, claude, codex, opencode, all.`);
    }
  }
  return [...resolved];
}

export function handleInitCommand(options: { harnesses?: SpectorHarness[]; cwd?: string } = {}): void {
  const cwd = options.cwd ?? process.cwd();
  const harnesses: SpectorHarness[] = options.harnesses && options.harnesses.length > 0 ? options.harnesses : ['antigravity'];
  console.log(`\nInitializing Spector ${SPECTOR_VERSION} in current workspace...`);
  console.log(`Target directory: ${cwd}\n`);

  const createdPaths: string[] = [];
  for (const harness of harnesses) {
    if (harness === 'opencode') {
      const legacySkillFile = path.join(cwd, 'opencode', 'skills', 'spector-inspect', 'SKILL.md');
      if (fs.existsSync(legacySkillFile)) {
        try {
          fs.rmSync(path.join(cwd, 'opencode', 'skills', 'spector-inspect'), { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
    const skillDir = path.join(cwd, HARNESS_SKILL_DIRS[harness]);
    const skillFile = path.join(skillDir, 'SKILL.md');
    try {
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(skillFile, SPECTOR_SKILL_CONTENT, 'utf8');
      createdPaths.push(path.relative(cwd, skillFile));
    } catch (err: unknown) {
      console.error(`Failed to write ${skillFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const p of createdPaths) {
    console.log(`  Created: ${p}`);
  }

  console.log(`
Next Step: Add Spector to your MCP Client Configuration:

  "mcpServers": {
    "spector": {
      "command": "npx",
      "args": ["-y", "@dimassetoid/spector", "serve"]
    }
  }
`);

  if (harnesses.includes('antigravity')) {
    console.log('Antigravity Global MCP Notice:');
    console.log('  Skills in .agents/skills/ work per project, while MCP servers must be registered globally in:');
    console.log('    • IDE: ~/.gemini/antigravity/mcp_config.json');
    console.log('    • CLI: ~/.gemini/antigravity-cli/mcp_config.json\n');
  }
}

export function handleHelpCommand(): void {
  console.log(`
spector — Human-to-AI Visual Annotation & CSS Forensics MCP Server

Usage:
  spector [command] [options]
  npx @dimassetoid/spector [command]

Commands:
  serve                         Start the MCP server over stdio (standard startup command)
  init [--harness <list>]       Install spector-inspect SKILL.md (antigravity,claude,codex,opencode,all)
  stats [--json] [--days <N>] [--workspace <path>]  Show persisted MCP telemetry and diagnose trends
  update [ver]                  Update spector to latest (or specified) version (--check, --json)

Options:
  --help, -h                    Show this help message
  --version, -v                 Show version

Use spector serve in your MCP client configuration. The client launches Spector
and communicates through stdin/stdout; no HTTP listener is opened.
Running without arguments remains a compatibility alias for serve.
`);
}
