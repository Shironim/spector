---
title: Client Configuration
description: Register Spector as a local stdio MCP server across AI coding clients.
badge: Guide
---

Spector communicates over the **Model Context Protocol (MCP) `stdio` transport**: protocol messages are written to standard output (`stdout`) and internal diagnostics are written to standard error (`stderr`). No HTTP listener is opened, and browser connections happen directly from the Spector process via Playwright `chromium.connectOverCDP` (no browser extension or HTTP bridge).

## Using an Installed Binary (`spector` / `spector-mcp`)

Add Spector to your MCP client's server configuration:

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

If you prefer the explicit alias, `spector-mcp` is identical to `spector`:

```json
{
  "mcpServers": {
    "spector": {
      "command": "spector-mcp",
      "args": ["serve"]
    }
  }
}
```

## On-Demand via `npx`

For environments without a global install, launch directly via `npx`:

```json
{
  "mcpServers": {
    "spector": {
      "command": "npx",
      "args": ["-y", "@dimassetoid/spector", "serve"]
    }
  }
}
```

## Project Skills & Harness Setup

Run `spector init` in a repository to generate the `spector-inspect` skill file for your agent harness:

```bash
spector init --harness antigravity,claude,codex,opencode
# Or install all four:
spector init --harness all
```

### Antigravity Global MCP Registration

For Antigravity, project-level `.agents/skills/spector-inspect/SKILL.md` files are loaded per workspace, whereas MCP server entries are configured globally in:

- **IDE:** `~/.gemini/antigravity/mcp_config.json`
- **CLI:** `~/.gemini/antigravity-cli/mcp_config.json`

### Codex & OpenCode Configurations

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

## Workflow Prompts

Spector registers three MCP workflow prompts:

1. **`inspect-pinned-ui`** — Retrieves queued `Alt + P` pins (`spector_picker`), audits layout/accessibility (`spector_diagnose`), and highlights source files (`sourceFile`) to fix.
2. **`audit-responsive-layout`** — Captures `mobile`/`tablet`/`desktop` breakpoints and runs grouped layout + touch-target diagnostics.
3. **`verify-ui-fix`** — Runs `spector_picker({ action: "verify" })` after edits to inspect `rectDelta`, `styleChanges`, `forensicsDelta`, and the updated PNG.

## Maintaining & Inspecting Telemetry

- Check for or install updates across standalone, Bun, or npm installs:

```bash
spector update --check
spector update
```

- Inspect local MCP tool call telemetry and `spector_diagnose` issue trends:

```bash
spector stats --days 7
spector stats --workspace /path/to/repo --json
```
