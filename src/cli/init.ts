import fs from 'node:fs';
import path from 'node:path';
import { SPECTOR_VERSION } from '../constants.js';

export const SPECTOR_SKILL_CONTENT = `---
name: spector-inspect
description: Use when inspecting a live local Chrome UI via Spector MCP — retrieving Alt+P pinned Design Blueprints, diagnosing layout/a11y/CSS cascade issues, capturing breakpoint/theme screenshots, or verifying Before/After UI diffs. Do not use for multi-step E2E automation or scripted browser workflows.
---

# Skill: Spector Browser Inspector (\`spector-inspect\`)

> Use this skill when working with the developer's live Google Chrome session via **Spector** — a **6-tool Visual Annotation & CSS/UI Forensics MCP Server** over Chrome DevTools Protocol (CDP). Works across Vue, Nuxt, React, Next.js, Angular, Svelte, Astro, and plain HTML.

---

## 1. Core Operating Principles

1. **Physical Chrome Reality (CDP First):**
   - Attach via CDP to local Chrome (\`http://localhost:9222\`, \`cdpUrl: "auto"\`, or \`cdpUrl: "shared"\` / \`SPECTOR_SHARED_CHROME=1\`). Cookies, auth sessions, and local domains (\`localhost:port\`, \`.test\`, Docker) are preserved; disconnecting closes only an owned isolated \`BrowserContext\` and never kills shared/physical Chrome.
2. **Point-and-Prompt Fast Path:**
   - Whenever the user refers to *"the element I clicked"*, *"compare this with that"*, or pinned items via \`Alt + P\`, **always call \`spector_picker({ action: "get" })\` first**.
3. **Structured Forensics & Compact Context:**
   - Use \`sourceFile\` (dev-mode Vue 3/Nuxt, React 17/18 \`_debugSource\`, React 19 \`_debugStack\`) and session \`delta\` (before/after diff) to jump straight to source files and verify fixes.

---

## 2. Tool Map (6 Core Tools)

| Tool | Role |
| :--- | :--- |
| \`spector_attach\` | Connects to local Chrome over CDP (existing port, isolated \`"auto"\`, or \`"shared"\` daemon). |
| \`spector_tabs\` | Lists, selects, reloads, or navigates http/https tabs (metadata hosts blocked; restricted to \`SPECTOR_ALLOWED_ORIGINS\` when configured). |
| \`spector_picker\` | Retrieves \`Alt+P\` Design Blueprints, opens the overlay, snapshots a selector, verifies Before/After diffs, or clears pins. |
| \`spector_diagnose\` | Runs layout/clipping, WCAG 2.2 contrast & touch-target, CDP CSS cascade, DOM→\`sourceFile\`, design-token, and runtime error forensics (\`detail: "compact"\`, \`detail: "full"\`, \`detail: "delta"\`, \`detail: "interactive"\`). |
| \`spector_capture_screenshot\` | Captures element, viewport, full-page, multi-breakpoint, and multi-theme PNGs with automatic viewport/media restoration. |
| \`spector_interact\` | Triggers lightweight UI states (\`click\`, \`hover\`, \`scrollTo\`) during visual audits. |

### High-Signal Traps

- **\`selector\` vs \`root_selector\` (\`spector_diagnose\`):** \`selector\` targets \`cssCascade\` and \`targetLayout\` for one element; \`root_selector\` scopes the layout/a11y DOM scan to a subtree (e.g., an open modal or \`main\`).
- **\`color_schemes\` vs class-only \`.dark\`:** \`color_schemes\` emulates CSS \`prefers-color-scheme\` media queries and does **not** toggle class-based \`.dark\` theme switches; click the app's theme toggle via \`spector_interact\` if needed.
- **\`TARGET_CHANGED\` recovery:** If the attached tab navigates across origins or closes, re-select the active tab with \`spector_tabs({ action: "select", latest: true })\` (or \`"list"\`) before retrying.

---

## 3. Common Workflows

- **Point-and-Prompt + Verify:** \`spector_picker({ action: "get", include_hover_state: true })\` → edit code → \`spector_picker({ action: "verify" })\`.
- **Full Page Audit:** \`spector_diagnose({ breakpoints: ["mobile", "desktop"], runtime_scope: "current-document" })\` → edit code → re-run \`spector_diagnose\` to inspect the \`delta\` block.
- **Clean Multi-Theme Screenshot:** \`spector_capture_screenshot({ breakpoints: ["mobile", "desktop"], color_schemes: ["light", "dark"], hide_devtools_overlays: true })\`.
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

export function handleInitCommand(options: { harnesses?: SpectorHarness[]; cwd?: string } = {}): boolean {
  const cwd = options.cwd ?? process.cwd();
  const harnesses: SpectorHarness[] = options.harnesses && options.harnesses.length > 0 ? options.harnesses : ['antigravity'];
  console.log(`\nInitializing Spector ${SPECTOR_VERSION} in current workspace...`);
  console.log(`Target directory: ${cwd}\n`);

  const createdPaths: string[] = [];
  let failedCount = 0;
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
      failedCount++;
      console.error(`Failed to write ${skillFile}: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const mcpFile = writeSpectorMcpConfig(cwd, harness);
      if (mcpFile) createdPaths.push(mcpFile);
    } catch (err: unknown) {
      failedCount++;
      console.error(`Failed to configure MCP for ${harness}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const p of createdPaths) {
    console.log(`  Created: ${p}`);
  }

  if (harnesses.includes('antigravity')) {
    console.log('\nAntigravity Global MCP Notice:');
    console.log('  Skills in .agents/skills/ work per project, while MCP servers must be registered globally in:');
    console.log('    • IDE: ~/.gemini/antigravity/mcp_config.json');
    console.log('    • CLI: ~/.gemini/antigravity-cli/mcp_config.json\n');
  }

  return failedCount === 0;
}

function writeSpectorMcpConfig(cwd: string, harness: SpectorHarness): string | null {
  if (harness === 'antigravity') return null;

  if (harness === 'codex') {
    const tomlPath = path.join(cwd, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    const existing = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
    const activeHeader = /^[ \t]*\[[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*\.[ \t]*(?:spector|"spector"|'spector')[ \t]*\][ \t]*(?:#.*)?$/m;
    const replacementLines = ['[mcp_servers.spector]', 'command = "spector"', 'args = ["serve"]'];
    if (activeHeader.test(existing)) {
      const lines = existing.split('\n');
      const startIdx = lines.findIndex((l) => activeHeader.test(l));
      let endIdx = lines.length;
      for (let i = startIdx + 1; i < lines.length; i++) {
        if (/^\[[^\]]+\]\s*(?:#.*)?$/.test((lines[i] ?? '').trim())) {
          endIdx = i;
          break;
        }
      }
      lines.splice(startIdx, endIdx - startIdx, ...replacementLines);
      const next = `${lines.join('\n').trimEnd()}\n`;
      if (next !== existing) fs.writeFileSync(tomlPath, next, 'utf8');
      return '.codex/config.toml';
    }
    const block = `\n${replacementLines.join('\n')}\n`;
    fs.writeFileSync(tomlPath, (existing.trim() ? `${existing.trim()}\n` : '') + block, 'utf8');
    return '.codex/config.toml';
  }

  const targetRel = harness === 'opencode' ? 'opencode.json' : '.mcp.json';
  const targetPath = path.join(cwd, targetRel);
  let data: Record<string, unknown> = {};
  if (fs.existsSync(targetPath)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object in ${targetRel}`);
    }
    data = parsed as Record<string, unknown>;
  }

  if (harness === 'opencode') {
    const base = Object.keys(data).length > 0 ? data : { $schema: 'https://opencode.ai/config.json' };
    const mcp = base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp)
      ? (base.mcp as Record<string, unknown>)
      : {};
    mcp.spector = { type: 'local', command: ['spector', 'serve'], enabled: true };
    base.mcp = mcp;
    fs.writeFileSync(targetPath, `${JSON.stringify(base, null, 2)}\n`, 'utf8');
    return targetRel;
  }

  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
    ? (data.mcpServers as Record<string, unknown>)
    : {};
  servers.spector = { command: 'spector', args: ['serve'] };
  data.mcpServers = servers;
  fs.writeFileSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return targetRel;
}

export function handleHelpCommand(): void {
  console.log(`
spector — Human-to-AI Visual Annotation & CSS Forensics MCP Server

Usage:
  spector [command] [options]
  npx @dimassetoid/spector [command]

Commands:
  serve                         Start the MCP server over stdio (standard startup command)
  live [url] [--url <url>] [--port <port>] [--profile <name>] [--headless] [--json]
                                Launch Google Chrome with remote debugging ready for Spector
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
