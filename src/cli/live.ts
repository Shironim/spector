import {
  findChromeExecutable,
  launchChromeForCdp,
  resolveDevProfileDir,
  shouldUseHeadlessChrome,
  waitForCdp,
} from '../browser/chrome-launcher.js';
import { SpectorError } from '../utils/mcp-response.js';

export interface LiveCommandOptions {
  port: number;
  url?: string;
  profileKey?: string;
  headless?: boolean;
  json: boolean;
}

export interface LiveCommandResult {
  ready: boolean;
  alreadyRunning: boolean;
  cdpUrl: string;
  port: number;
  profileDir: string;
  chromeExecutable: string;
  headless: boolean;
  url?: string;
}

export interface LiveCommandDeps {
  findChromeExecutable: typeof findChromeExecutable;
  waitForCdp: typeof waitForCdp;
  launchChromeForCdp: typeof launchChromeForCdp;
  resolveDevProfileDir: typeof resolveDevProfileDir;
  shouldUseHeadlessChrome: typeof shouldUseHeadlessChrome;
}

const DEFAULT_LIVE_DEPS: LiveCommandDeps = {
  findChromeExecutable,
  waitForCdp,
  launchChromeForCdp,
  resolveDevProfileDir,
  shouldUseHeadlessChrome,
};

function parsePort(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('--port must be an integer between 1 and 65535.');
  }
  return parsed;
}

function validateInitialUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--url requires a non-empty http:// or https:// URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL "${trimmed}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// are allowed.`);
  }
  return parsed.toString();
}

export function parseLiveCommandOptions(options: string[]): LiveCommandOptions | { help: true } {
  let port = 9222;
  let url: string | undefined;
  let profileKey: string | undefined;
  let headless: boolean | undefined;
  let json = false;

  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    if ((opt === '--help' || opt === '-h') && options.length === 1) {
      return { help: true };
    } else if (opt === '--json') {
      json = true;
    } else if (opt === '--headless') {
      headless = true;
    } else if (opt === '--port' || opt.startsWith('--port=')) {
      const raw = opt === '--port' ? options[++i] : opt.slice('--port='.length);
      port = parsePort(raw);
    } else if (opt === '--url' || opt.startsWith('--url=')) {
      const raw = opt === '--url' ? options[++i] : opt.slice('--url='.length);
      url = validateInitialUrl(raw ?? '');
    } else if (opt === '--profile' || opt.startsWith('--profile=')) {
      const raw = opt === '--profile' ? options[++i] : opt.slice('--profile='.length);
      if (!raw?.trim()) {
        throw new Error('--profile requires a non-empty profile name.');
      }
      profileKey = raw.trim();
    } else if (!opt.startsWith('-') && !url) {
      url = validateInitialUrl(opt);
    } else {
      throw new Error(`Unknown option: ${opt}. Run spector --help for usage.`);
    }
  }

  return { port, url, profileKey, headless, json };
}

export async function handleLiveCommand(
  options: LiveCommandOptions,
  deps: LiveCommandDeps = DEFAULT_LIVE_DEPS
): Promise<LiveCommandResult> {
  const cdpUrl = `http://127.0.0.1:${options.port}`;
  const effectiveProfileKey = options.profileKey ?? (options.port !== 9222 ? `port_${options.port}` : undefined);
  const profileDir = deps.resolveDevProfileDir(effectiveProfileKey);
  const headless = deps.shouldUseHeadlessChrome(options.headless);
  const chromeExecutable = deps.findChromeExecutable();

  if (!chromeExecutable) {
    throw new SpectorError(
      'CHROME_CDP_UNAVAILABLE',
      'Google Chrome / Chromium executable not found. Install Chrome or set CHROME_PATH.'
    );
  }

  if (await deps.waitForCdp(cdpUrl, 300)) {
    return {
      ready: true,
      alreadyRunning: true,
      cdpUrl,
      port: options.port,
      profileDir,
      chromeExecutable,
      headless,
      url: options.url,
    };
  }

  const ready = await deps.launchChromeForCdp(cdpUrl, {
    headless,
    profileKey: effectiveProfileKey,
    initialUrl: options.url,
  });

  if (!ready) {
    throw new SpectorError(
      'CHROME_CDP_UNAVAILABLE',
      `Chrome was launched using "${chromeExecutable}", but CDP did not become ready at ${cdpUrl}.`
    );
  }

  return {
    ready: true,
    alreadyRunning: false,
    cdpUrl,
    port: options.port,
    profileDir,
    chromeExecutable,
    headless,
    url: options.url,
  };
}

export function formatLiveCommandText(result: LiveCommandResult): string {
  const status = result.alreadyRunning
    ? `Chrome CDP is already running and ready for Spector at ${result.cdpUrl}`
    : `Launched Chrome ready for Spector at ${result.cdpUrl}`;
  const lines = [
    status,
    `  Profile:    ${result.profileDir}`,
    `  Executable: ${result.chromeExecutable}`,
    `  Mode:       ${result.headless ? 'headless' : 'headed'}`,
  ];
  if (result.url) {
    lines.push(`  URL:        ${result.url}`);
  }
  lines.push(`  Attach:     spector_attach({ cdpUrl: "${result.cdpUrl}" })`);
  return lines.join('\n');
}
