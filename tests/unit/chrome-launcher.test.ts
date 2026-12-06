import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_SHARED_CDP_URL,
  allocateEphemeralCdpPort,
  buildChromeLaunchArgs,
  resolveDevProfileDir,
  resolveIsolatedCdpUrl,
  resolveSharedCdpUrl,
  shouldUseHeadlessChrome,
} from '../../src/browser/chrome-launcher.js';
import { chromium } from 'playwright-core';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';

describe('Chrome launcher headless selection, multi-window isolation, and args', () => {
  test('respects explicit headless boolean overrides', () => {
    expect(shouldUseHeadlessChrome(true, { DISPLAY: ':0' }, 'darwin')).toBe(true);
    expect(shouldUseHeadlessChrome(false, {}, 'linux')).toBe(false);
  });

  test('auto-detects headless on Linux only when DISPLAY and WAYLAND_DISPLAY are unset', () => {
    expect(shouldUseHeadlessChrome(undefined, {}, 'linux')).toBe(true);
    expect(shouldUseHeadlessChrome(undefined, { DISPLAY: '   ', WAYLAND_DISPLAY: '' }, 'linux')).toBe(true);
    expect(shouldUseHeadlessChrome(undefined, { DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(shouldUseHeadlessChrome(undefined, { WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(false);
    expect(shouldUseHeadlessChrome(undefined, {}, 'darwin')).toBe(false);
    expect(shouldUseHeadlessChrome(undefined, {}, 'win32')).toBe(false);
  });

  test('builds Chrome CDP args with --headless=new when headless is enabled', () => {
    expect(buildChromeLaunchArgs('9222', '/tmp/profile', false)).toEqual([
      '--remote-debugging-port=9222',
      '--user-data-dir=/tmp/profile',
    ]);
    expect(buildChromeLaunchArgs('9222', '/tmp/profile', true)).toEqual([
      '--remote-debugging-port=9222',
      '--user-data-dir=/tmp/profile',
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
    ]);
  });

  test('isolates user-data-dir profiles by sessionKey and allocates ephemeral CDP ports for auto', async () => {
    const base = resolveDevProfileDir();
    const projA = resolveDevProfileDir('/repo-a');
    const projB = resolveDevProfileDir('/repo-b');
    expect(projA).not.toBe(base);
    expect(projA).not.toBe(projB);
    expect(projA).toBe(resolveDevProfileDir('/repo-a'));

    const port = await allocateEphemeralCdpPort();
    expect(port).toBeGreaterThan(0);

    const isolated = await resolveIsolatedCdpUrl('auto', '/repo-a', {});
    expect(isolated.cdpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(isolated.profileKey).toBe('/repo-a');
    expect(isolated.isolatedContext).toBe(false);
  });

  test('routes shared mode and SPECTOR_SHARED_CHROME=1 to isolated BrowserContexts', async () => {
    expect(resolveSharedCdpUrl({})).toBe(DEFAULT_SHARED_CDP_URL);
    expect(resolveSharedCdpUrl({ SPECTOR_SHARED_CDP_URL: 'http://127.0.0.1:9333' })).toBe('http://127.0.0.1:9333');

    const shared = await resolveIsolatedCdpUrl('shared', '/repo-a', {});
    expect(shared.cdpUrl).toBe(DEFAULT_SHARED_CDP_URL);
    expect(shared.profileKey).toBe('shared-daemon');
    expect(shared.isolatedContext).toBe(true);
    expect(shared.contextKey).toBe('/repo-a');

    const autoShared = await resolveIsolatedCdpUrl('auto', '/repo-b', {
      SPECTOR_SHARED_CHROME: '1',
      SPECTOR_SHARED_CDP_URL: 'http://127.0.0.1:9444',
    });
    expect(autoShared.cdpUrl).toBe('http://127.0.0.1:9444');
    expect(autoShared.isolatedContext).toBe(true);
    expect(autoShared.contextKey).toBe('/repo-b');
  });

  test('CdpSessionManager creates and closes only its owned isolated BrowserContext in shared mode', async () => {
    const origConnect = chromium.connectOverCDP;
    let contextClosed = false;
    let browserClosed = false;
    let newContextCalls = 0;

    const fakePage: any = {
      isClosed: () => false,
      url: () => 'http://127.0.0.1:5173/',
      title: async () => 'Shared App',
      viewportSize: () => ({ width: 1280, height: 720 }),
      on: () => {},
      off: () => {},
      once: () => {},
      context: () => fakeContext,
      mainFrame: () => ({}),
    };
    const fakeContext: any = {
      pages: () => [fakePage],
      newPage: async () => fakePage,
      on: () => {},
      off: () => {},
      close: async () => { contextClosed = true; },
      newCDPSession: async () => ({
        send: async () => ({ targetInfos: [] }),
        detach: async () => {},
      }),
    };
    const fakeBrowser: any = {
      isConnected: () => true,
      contexts: () => {
        throw new Error('Default contexts()[0] should not be used in shared mode');
      },
      newContext: async () => {
        newContextCalls += 1;
        return fakeContext;
      },
      close: async () => { browserClosed = true; },
    };

    (chromium as any).connectOverCDP = async () => fakeBrowser;
    const manager = new CdpSessionManager();
    try {
      const info = await manager.attach('shared', true, false, true, '/repo-shared');
      expect(newContextCalls).toBe(1);
      expect(info.isolatedContext).toBe(true);
      expect(info.cdpUrl).toBe(DEFAULT_SHARED_CDP_URL);

      await manager.disconnect();
      expect(contextClosed).toBe(true);
      expect(browserClosed).toBe(true);
    } finally {
      (chromium as any).connectOverCDP = origConnect;
    }
  });

  test('CdpSessionManager.ensurePage routes SPECTOR_SHARED_CHROME=1 to shared isolated context', async () => {
    const origConnect = chromium.connectOverCDP;
    const origShared = process.env.SPECTOR_SHARED_CHROME;
    let newContextCalls = 0;
    const fakePage: any = {
      isClosed: () => false,
      url: () => 'http://127.0.0.1:5173/',
      title: async () => 'Shared Page',
      viewportSize: () => ({ width: 1280, height: 720 }),
      on: () => {},
      off: () => {},
      once: () => {},
      context: () => fakeContext,
      mainFrame: () => ({}),
    };
    const fakeContext: any = {
      pages: () => [fakePage],
      newPage: async () => fakePage,
      on: () => {},
      off: () => {},
      close: async () => {},
      newCDPSession: async () => ({
        send: async () => ({ targetInfos: [] }),
        detach: async () => {},
      }),
    };
    const fakeBrowser: any = {
      isConnected: () => true,
      contexts: () => {
        throw new Error('Default contexts()[0] should not be used when SPECTOR_SHARED_CHROME=1');
      },
      newContext: async () => {
        newContextCalls += 1;
        return fakeContext;
      },
      close: async () => {},
    };

    process.env.SPECTOR_SHARED_CHROME = '1';
    (chromium as any).connectOverCDP = async () => fakeBrowser;
    const manager = new CdpSessionManager();
    try {
      const page = await manager.ensurePage();
      expect(page).toBe(fakePage);
      expect(newContextCalls).toBe(1);
      await manager.disconnect();
    } finally {
      (chromium as any).connectOverCDP = origConnect;
      if (origShared === undefined) delete process.env.SPECTOR_SHARED_CHROME;
      else process.env.SPECTOR_SHARED_CHROME = origShared;
    }
  });
});
