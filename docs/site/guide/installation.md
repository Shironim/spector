---
title: Installation & Setup
description: Install Spector via standalone binary, npm, or Bun, initialize agent skills, and prepare a local Chrome CDP session.
badge: Guide
---

Spector (`@dimassetoid/spector`) is available as a standalone compiled binary, via **npm**, or via **Bun**. The package exposes both `spector` and the `spector-mcp` bin alias.

## Option 1: Standalone Binary

Prebuilt executables bundle runtime dependencies and verify SHA-256 checksums (`checksums.txt`) during installation. Prebuilt binaries are also published on [GitHub Releases](https://github.com/Shironim/spector/releases).

### Linux & macOS

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/spector/master/install.sh | sh
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Shironim/spector/master/install.ps1 | iex
```

### Installer Environment Variables

| Variable | Behavior | Default |
|---|---|---|
| `VERSION` | Install a specific release tag (for example `v1.2.1`). | Latest GitHub release |
| `SPECTOR_INSTALL_DIR` | Override the binary destination directory. | `/usr/local/bin` (if writable/root) or `~/.local/bin` on Unix; `%LOCALAPPDATA%\Programs\spector` on Windows |

```bash
VERSION=v1.2.1 SPECTOR_INSTALL_DIR="$HOME/bin" \
  curl -fsSL https://raw.githubusercontent.com/Shironim/spector/master/install.sh | sh
```

---

## Option 2: npm or Bun

```bash
# Install globally with npm
npm i -g @dimassetoid/spector

# Or install globally with Bun
bun add -g @dimassetoid/spector

# Or run on demand with npx
npx -y @dimassetoid/spector serve
```

Both `spector` and `spector-mcp` resolve to the same CLI entrypoint.

---

## Initialize Project Skill (`spector init`)

Run `spector init` in your project root to install the `spector-inspect` `SKILL.md` for one or more AI coding harnesses:

```bash
spector init
# Or target specific harnesses (comma-separated or "all"):
spector init --harness antigravity,claude,codex,opencode
spector init --harness all
```

| Harness | Generated Skill Path |
|---|---|
| `antigravity` *(default)* | `.agents/skills/spector-inspect/SKILL.md` |
| `claude` (or `claude-code`) | `.claude/skills/spector-inspect/SKILL.md` |
| `codex` | `.codex/skills/spector-inspect/SKILL.md` |
| `opencode` | `.opencode/skills/spector-inspect/SKILL.md` |

For Antigravity, skills in `.agents/skills/` apply per project, while the MCP server entry itself must be registered globally (see [Client Configuration](/docs/guide/clients)).

---

## CLI Reference

| Command | Behavior |
|---|---|
| `spector serve` | Start the MCP server over `stdio` (running `spector` with no arguments is a compatibility alias for `serve`). |
| `spector live [url] [--port <port>] [--url <url>] [--profile <name>] [--headless] [--json]` | Launch a CDP-ready Chrome session (default port `9222`) or reuse an already-running one, and print the attach URL. |
| `spector init [--harness <list>]` | Install `spector-inspect` `SKILL.md` (`antigravity`, `claude`, `codex`, `opencode`, `all`). |
| `spector update [version] [--check] [--json]` | Update Spector to the latest (or specified) version for your install channel (`standalone`, `bun-global`, or `npm-global`). |
| `spector stats [--json] [--days <N>] [--workspace <path>]` | Print persisted MCP tool call latency, payload size, error, and `spector_diagnose` issue trends. |
| `spector --version` / `-v` | Print the installed Spector version (`1.2.1`). |
| `spector --help` / `-h` | Display CLI usage and command summary. |

---

## Connect Chrome via CDP

Spector connects directly to Chrome over **Playwright `chromium.connectOverCDP`**—no browser extension and no intermediate HTTP bridge are required.

```bash
# Launch a CDP-ready Chrome session on port 9222 (optional initial URL)
spector live http://localhost:3000

# Or start Chrome manually
google-chrome --remote-debugging-port=9222
```

- Spector attaches to an existing Chrome instance on `http://localhost:9222` (or a `ws://127.0.0.1:...` WebSocket endpoint), or launches a dedicated Chrome development profile on demand when `autoLaunch` is enabled.
- Set `CHROME_PATH` to point to a custom Chrome or Chromium executable.
- Endpoints are restricted to loopback hosts (`localhost`, `127.0.0.1`, `::1`). Spector disconnects its CDP client on exit without closing an already-running Chrome process.
