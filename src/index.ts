#!/usr/bin/env node

import process from 'node:process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CdpSessionManager } from './browser/cdp-session.js';
import { SPECTOR_VERSION } from './constants.js';
import { logger } from './utils/logger.js';
import { registerSessionTools } from './tools/session.js';
import { registerPickerTools } from './tools/picker.js';
import { registerInspectTools } from './tools/inspect.js';
import { registerDiagnoseTool } from './tools/diagnose.js';
import { registerInteractTool } from './tools/interact.js';
import { handleInitCommand, handleHelpCommand, parseSpectorHarnesses, type SpectorHarness } from './cli/init.js';
import { formatLiveCommandText, handleLiveCommand, parseLiveCommandOptions } from './cli/live.js';
import { handleSpectorUpdate } from './cli/update.js';
import { formatSpectorStatsText, SpectorTelemetryStore } from './utils/telemetry-file.js';
import { registerSpectorPrompts, SPECTOR_INSTRUCTIONS } from './prompts.js';

export function createSpectorServer(
  manager = CdpSessionManager.getInstance()
): McpServer {
  const server = new McpServer(
    {
      name: 'spector',
      version: SPECTOR_VERSION
    },
    {
      instructions: SPECTOR_INSTRUCTIONS
    }
  );

  registerSessionTools(server, manager);
  registerPickerTools(server, manager);
  registerInspectTools(server, manager);
  registerDiagnoseTool(server, manager);
  registerInteractTool(server, manager);
  registerSpectorPrompts(server);

  return server;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const options = args.slice(1);

  const knownCommands = ['serve', 'live', 'init', 'update', 'stats'];
  const help = ['--help', '-h'];
  const version = ['--version', '-v'];

  if (command !== undefined && ![...knownCommands, ...help, ...version].includes(command)) {
    console.error(`[spector] Unknown command or option: ${args.join(' ')}. Run spector --help for usage.`);
    process.exit(1);
  }

  if (command === 'live') {
    let parsed: ReturnType<typeof parseLiveCommandOptions>;
    try {
      parsed = parseLiveCommandOptions(options);
    } catch (err) {
      console.error(`[spector] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    if ('help' in parsed) {
      handleHelpCommand();
      return;
    }
    try {
      const result = await handleLiveCommand(parsed);
      if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatLiveCommandText(result));
      }
      process.exit(0);
    } catch (err) {
      console.error(`[spector] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  if (command === 'update') {
    let check = false;
    let json = false;
    let targetVersion: string | undefined;
    for (const opt of options) {
      if (help.includes(opt)) {
        handleHelpCommand();
        return;
      } else if (opt === '--check') {
        check = true;
      } else if (opt === '--json') {
        json = true;
      } else if (!opt.startsWith('-') && !targetVersion) {
        targetVersion = opt;
      } else {
        console.error(`[spector] Unknown command or option: ${args.join(' ')}. Run spector --help for usage.`);
        process.exit(1);
      }
    }
    try {
      const result = await handleSpectorUpdate({ check, json, version: targetVersion });
      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(result.message);
      }
      process.exit(0);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  if (command === 'init') {
    let rawHarness: string | undefined;
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      if (help.includes(opt) && options.length === 1) {
        handleHelpCommand();
        return;
      } else if (opt === '--harness') {
        const val = options[i + 1];
        if (!val || val.startsWith('-')) {
          console.error('[spector] Missing value for --harness. Supported: antigravity, claude, codex, opencode, all.');
          process.exit(1);
        }
        rawHarness = val;
        i++;
      } else if (opt.startsWith('--harness=')) {
        rawHarness = opt.slice('--harness='.length);
      } else {
        console.error(`[spector] Unknown command or option: ${args.join(' ')}. Run spector --help for usage.`);
        process.exit(1);
      }
    }
    let harnesses: SpectorHarness[];
    try {
      harnesses = parseSpectorHarnesses(rawHarness);
    } catch (err) {
      console.error(`[spector] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const ok = handleInitCommand({ harnesses });
    process.exit(ok ? 0 : 1);
  }

  if (command === 'stats') {
    let json = false;
    let days: number | undefined;
    let filterWorkspace: string | undefined;
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      if (help.includes(opt) && options.length === 1) {
        handleHelpCommand();
        return;
      } else if (opt === '--json') {
        json = true;
      } else if (opt === '--days' || opt.startsWith('--days=')) {
        const raw = opt === '--days' ? options[++i] : opt.slice('--days='.length);
        const parsed = raw ? Number(raw) : NaN;
        if (!Number.isFinite(parsed) || parsed <= 0) {
          console.error('[spector] --days must be a positive number.');
          process.exit(1);
        }
        days = parsed;
      } else if (opt === '--workspace' || opt.startsWith('--workspace=')) {
        const raw = opt === '--workspace' ? options[++i] : opt.slice('--workspace='.length);
        if (!raw) {
          console.error('[spector] --workspace requires a non-empty directory path.');
          process.exit(1);
        }
        filterWorkspace = raw;
      } else {
        console.error(`[spector] Unknown command or option: ${args.join(' ')}. Run spector --help for usage.`);
        process.exit(1);
      }
    }
    const summary = SpectorTelemetryStore.getSummary({ workspaceRoot: process.cwd(), filterWorkspace, days });
    if (json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(formatSpectorStatsText(summary));
    }
    process.exit(0);
  }

  const firstOpt = options[0];
  const helpRequested = options.length === 1 && firstOpt !== undefined && help.includes(firstOpt);
  const invalidExtraArgs =
    (command !== undefined && help.includes(command) && options.length > 0) ||
    (command !== undefined && version.includes(command) && options.length > 0) ||
    (options.length > 0 && !helpRequested);

  if (invalidExtraArgs) {
    console.error(`[spector] Unknown command or option: ${args.join(' ')}. Run spector --help for usage.`);
    process.exit(1);
  }

  if ((command !== undefined && help.includes(command)) || helpRequested) {
    handleHelpCommand();
    return;
  }

  if (command !== undefined && version.includes(command)) {
    console.log(SPECTOR_VERSION);
    process.exit(0);
  }

  const server = createSpectorServer(CdpSessionManager.getInstance());
  const transport = new StdioServerTransport();
  await server.connect(transport);

  logger.info('spector_started', { version: SPECTOR_VERSION, transport: 'stdio' });

  // Attach eagerly if dev Chrome (or configured shared CDP endpoint) is already listening without blocking server readiness or shutdown.
  const eagerCdpTarget =
    process.env.SPECTOR_SHARED_CHROME === '1'
      ? 'shared'
      : process.env.SPECTOR_SHARED_CDP_URL?.trim() || 'http://localhost:9222';
  void CdpSessionManager.getInstance()
    .attach(eagerCdpTarget, true, false)
    .then(info => {
      logger.info('cdp_eagerly_attached', { title: info.title, url: info.url });
    })
    .catch(() => {
      logger.debug('cdp_eager_attach_idle', {
        message: 'Chrome dev profile is not running yet; will attach on-demand when tool is called'
      });
    });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      logger.info('spector_shutting_down', { action: 'disconnecting_cdp' });
      try {
        await CdpSessionManager.getInstance().disconnect();
        await server.close();
      } catch {
        // Ignore teardown failures on closing sockets during shutdown.
      }
      process.exit(0);
    })();
    return shutdownPromise;
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  process.stdin.once('end', () => void shutdown());
  server.server.onclose = () => void shutdown();
}

const isDirectExecution = (() => {
  try {
    const entryPath = fileURLToPath(import.meta.url);
    if (entryPath.includes('$bunfs') || entryPath.includes('~BUN')) return true;
    return Boolean(process.argv[1] && realpathSync(process.argv[1]) === realpathSync(entryPath));
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  main().catch(error => {
    console.error('[spector] Fatal error:', error);
    process.exit(1);
  });
}
