import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { TIMEOUTS } from '../utils/constants.js';
import { SpectorError } from '../utils/mcp-response.js';

const ALLOWED_CDP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const ALLOWED_CDP_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

export function validateCdpEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (err) {
    throw new SpectorError('INVALID_CDP_ENDPOINT', `Invalid CDP URL format: "${endpoint}"`, undefined, { cause: err });
  }

  if (!ALLOWED_CDP_PROTOCOLS.has(url.protocol)) {
    throw new SpectorError(
      'CDP_ENDPOINT_DENIED',
      `SecurityPolicyError: CDP protocol "${url.protocol}" is denied. Only http/https/ws/wss endpoints on localhost are permitted.`
    );
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!ALLOWED_CDP_HOSTS.has(hostname)) {
    throw new SpectorError(
      'CDP_ENDPOINT_DENIED',
      `SecurityPolicyError: Remote CDP host "${hostname}" is denied. Only localhost/127.0.0.1 is permitted.`
    );
  }
}

export function extractCdpPort(cdpUrl: string): string {
  const parsed = new URL(cdpUrl);
  if (parsed.port) return parsed.port;
  return parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? '443' : '9222';
}

function findExecutableOnPath(names: string[]): string | null {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const fullPath = path.join(dir, name);
      try {
        fs.accessSync(fullPath, fs.constants.X_OK);
        return fullPath;
      } catch {
        // Not present or not executable in this PATH directory.
      }
    }
  }
  return null;
}

export function findChromeExecutable(): string | null {
  const envChrome = process.env.CHROME_PATH?.trim();
  if (envChrome && fs.existsSync(envChrome)) {
    return envChrome;
  }

  const platform = os.platform();
  if (platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'chrome.exe';
  }
  if (platform === 'darwin') {
    const macCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ];
    for (const candidate of macCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'google-chrome';
  }

  const linuxPaths = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium'
  ];
  for (const candidate of linuxPaths) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return findExecutableOnPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) ?? 'google-chrome';
}

export function resolveDevProfileDir(profileKey?: string): string {
  let suffix = 'default';
  try {
    suffix = os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
  } catch {
    // Fallback when userInfo is unavailable in minimal container environments.
  }
  const cleanKey = profileKey?.trim();
  if (!cleanKey) {
    return path.join(os.tmpdir(), `spector_chrome_profile_${suffix}`);
  }
  const digest = createHash('sha256').update(cleanKey).digest('hex').slice(0, 8);
  return path.join(os.tmpdir(), `spector_chrome_profile_${suffix}_${digest}`);
}

export async function allocateEphemeralCdpPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => rejectPort(new Error('Failed to allocate ephemeral port.')));
        return;
      }
      const port = addr.port;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

export const DEFAULT_SHARED_CDP_URL = 'http://127.0.0.1:9229';
const SHARED_CHROME_LOCK_STALE_MS = 10_000;
const CORRUPT_SHARED_CHROME_LOCK_GRACE_MS = 2_000;

export function resolveSharedCdpUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SPECTOR_SHARED_CDP_URL?.trim();
  if (override) {
    validateCdpEndpoint(override);
    return override;
  }
  return DEFAULT_SHARED_CDP_URL;
}

export async function resolveIsolatedCdpUrl(
  cdpUrl: string,
  sessionKey?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ cdpUrl: string; profileKey?: string; isolatedContext: boolean; contextKey?: string }> {
  const trimmedKey = sessionKey?.trim() || undefined;
  const normalized = cdpUrl.trim().toLowerCase();
  if (normalized === 'shared' || (normalized === 'auto' && env.SPECTOR_SHARED_CHROME === '1')) {
    return {
      cdpUrl: resolveSharedCdpUrl(env),
      profileKey: 'shared-daemon',
      isolatedContext: true,
      contextKey: trimmedKey ?? 'default',
    };
  }
  if (normalized === 'auto') {
    const port = await allocateEphemeralCdpPort();
    return {
      cdpUrl: `http://127.0.0.1:${port}`,
      profileKey: trimmedKey ?? `port_${port}`,
      isolatedContext: false,
    };
  }
  validateCdpEndpoint(cdpUrl);
  const port = extractCdpPort(cdpUrl);
  return {
    cdpUrl,
    profileKey: trimmedKey ?? (port !== '9222' ? `port_${port}` : undefined),
    isolatedContext: false,
  };
}

export async function waitForCdp(cdpUrl: string, maxWaitMs: number = TIMEOUTS.CDP_WAIT_MS): Promise<boolean> {
  const endpoint = `${cdpUrl.replace(/\/$/, '')}/json/version`;
  const startTime = Date.now();
  while (Date.now() - startTime < maxWaitMs) {
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(600) });
      if (res.ok) return true;
    } catch {
      // Chrome remote debugging socket not listening yet; keep polling until deadline.
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return false;
}

export function shouldUseHeadlessChrome(
  explicit?: boolean,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  if (platform === 'linux') {
    return !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
  }
  return false;
}

export function buildChromeLaunchArgs(
  port: number | string,
  devProfile: string,
  headless: boolean,
  initialUrl?: string
): string[] {
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${devProfile}`];
  if (headless) {
    args.push('--headless=new', '--disable-gpu', '--no-first-run');
  }
  if (initialUrl?.trim()) {
    args.push(initialUrl.trim());
  }
  return args;
}

function getErrnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return getErrnoCode(err) !== 'ESRCH';
  }
}

export function tryAcquireSharedChromeLock(lockPath: string): boolean {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err: unknown) {
      if (getErrnoCode(err) !== 'EEXIST') return false;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink()) return false;
        const ageMs = Date.now() - st.mtimeMs;
        const raw = fs.readFileSync(lockPath, 'utf8');
        let stale = false;
        try {
          const parsed = JSON.parse(raw) as { pid?: number; startedAt?: number } | null;
          if (!parsed || typeof parsed !== 'object' || (typeof parsed.pid !== 'number' && typeof parsed.startedAt !== 'number')) {
            stale = ageMs > CORRUPT_SHARED_CHROME_LOCK_GRACE_MS;
          } else {
            stale =
              (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) ||
              (typeof parsed.startedAt === 'number' && Date.now() - parsed.startedAt > SHARED_CHROME_LOCK_STALE_MS) ||
              ageMs > SHARED_CHROME_LOCK_STALE_MS;
          }
        } catch {
          stale = ageMs > CORRUPT_SHARED_CHROME_LOCK_GRACE_MS;
        }
        if (!stale) return false;
        const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
        fs.renameSync(lockPath, stalePath);
        try {
          const movedSt = fs.lstatSync(stalePath);
          if (movedSt.ino !== st.ino || movedSt.dev !== st.dev) {
            // Restore raced live lock without overwriting any newer lock created meanwhile.
            try {
              fs.linkSync(stalePath, lockPath);
            } catch {
              // Another process already holds lockPath.
            }
            fs.unlinkSync(stalePath);
            return false;
          }
          fs.unlinkSync(stalePath);
        } catch {
          // Best-effort cleanup of renamed stale lock file.
        }
      } catch (innerErr: unknown) {
        if (getErrnoCode(innerErr) === 'ENOENT') {
          continue;
        }
        return false;
      }
    }
  }
  return false;
}

export async function launchChromeForCdp(
  cdpUrl: string,
  options?: { headless?: boolean; profileKey?: string; sharedLockPath?: string; initialUrl?: string }
): Promise<boolean> {
  const chromeExe = findChromeExecutable();
  if (!chromeExe) return false;

  const isShared = options?.profileKey === 'shared-daemon' || Boolean(options?.sharedLockPath);
  const lockPath = isShared
    ? (options?.sharedLockPath ?? path.join(os.homedir(), '.spector', 'shared-chrome.lock'))
    : null;

  let lockHeld = false;
  if (lockPath) {
    lockHeld = tryAcquireSharedChromeLock(lockPath);
    if (!lockHeld) {
      // Another window holds the launch lock; wait for shared CDP endpoint to become ready.
      return await waitForCdp(cdpUrl, TIMEOUTS.CDP_WAIT_MS);
    }
  }

  try {
    if (await waitForCdp(cdpUrl, 300)) return true;

    const port = extractCdpPort(cdpUrl);
    const devProfile = resolveDevProfileDir(options?.profileKey);
    const headless = shouldUseHeadlessChrome(options?.headless);
    const child = spawn(
      chromeExe,
      buildChromeLaunchArgs(port, devProfile, headless, options?.initialUrl),
      {
        detached: true,
        stdio: 'ignore'
      }
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
    } catch (cause) {
      throw new SpectorError('CHROME_CDP_UNAVAILABLE', `Chrome could not be launched using "${chromeExe}".`, undefined, { cause });
    }
    child.unref();

    return await waitForCdp(cdpUrl, TIMEOUTS.CDP_WAIT_MS);
  } finally {
    if (lockHeld && lockPath) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}
