import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';
import { DEFAULT_SHARED_CDP_URL, tryAcquireSharedChromeLock } from '../../src/browser/chrome-launcher.js';
import { DocumentRegistry } from '../../src/browser/document-registry.js';
import { BrowserOperationEngine } from '../../src/browser/operation-engine.js';
import { PickerEvidence } from '../../src/browser/picker-evidence.js';
import { PinStore } from '../../src/browser/pin-store.js';
import { RenderCapture } from '../../src/browser/render-capture.js';
import { explainCssCascade, extractPseudoStateDelta } from '../../src/analyzers/cdp-styles.js';
import { evaluateInPage, isMainFrameCorrupted, setMainFrameCorrupted } from '../../src/utils/cdp.js';
import { SpectorError } from '../../src/utils/mcp-response.js';
import { seedSessionManager } from '../helpers/cdp-session-manager.js';

function createEventedPage(initialUrl = 'http://127.0.0.1:5173/', title = 'Test Page') {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  let closed = false;
  let currentUrl = initialUrl;
  const mainFrame = {};
  const page: any = {
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => title,
    viewportSize: () => ({ width: 1280, height: 720 }),
    mainFrame: () => mainFrame,
    bringToFront: async () => {},
    exposeFunction: async () => {},
    addInitScript: async () => {},
    evaluate: async () => {},
    goto: async (url: string) => {
      currentUrl = url;
      for (const fn of [...(handlers.get('framenavigated') ?? [])]) fn(mainFrame);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      for (const fn of [...(handlers.get('close') ?? [])]) fn();
    },
    on(event: string, fn: (...args: any[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    off(event: string, fn: (...args: any[]) => void) {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter(h => h !== fn)
      );
    },
    once(event: string, fn: (...args: any[]) => void) {
      const wrapper = (...args: any[]) => {
        page.off(event, wrapper);
        fn(...args);
      };
      page.on(event, wrapper);
    },
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string) =>
          method === 'Target.getTargetInfo'
            ? { targetInfo: { targetId: 'target-1', type: 'page', title, url: currentUrl } }
            : {},
        detach: async () => {}
      })
    }),
    _handlers: handlers
  };
  return page;
}

describe('Spector P1 CDP lifecycle, OOPIF, leaks, styles, locks, and render capture regressions', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. resolveDefaultAttachTarget preserves shared isolatedContext across disconnect and ensurePage reconnect', async () => {
    const origConnect = chromium.connectOverCDP;
    const origShared = process.env.SPECTOR_SHARED_CHROME;
    delete process.env.SPECTOR_SHARED_CHROME;

    const connectUrls: string[] = [];
    let newContextCalls = 0;
    let contextsCalls = 0;

    const makeFakeBrowser = () => {
      const page = createEventedPage('http://127.0.0.1:5173/', 'Shared App');
      const context: any = {
        pages: () => [page],
        newPage: async () => page,
        on: () => {},
        off: () => {},
        close: async () => {},
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: 't1', type: 'page', title: 'Shared App', url: 'http://127.0.0.1:5173/' } }),
          detach: async () => {}
        })
      };
      page.context = () => context;
      return {
        isConnected: () => true,
        contexts: () => {
          contextsCalls++;
          return [context];
        },
        newContext: async () => {
          newContextCalls++;
          return context;
        },
        close: async () => {}
      };
    };

    (chromium as any).connectOverCDP = async (url: string) => {
      connectUrls.push(url);
      return makeFakeBrowser();
    };

    const manager = new CdpSessionManager();
    try {
      const first = await manager.attach('shared', true, false, true, '/repo-shared');
      expect(first.cdpUrl).toBe(DEFAULT_SHARED_CDP_URL);
      expect(first.isolatedContext).toBe(true);
      expect(newContextCalls).toBe(1);
      expect(contextsCalls).toBe(0);

      await manager.disconnect();

      // Reconnecting via ensurePage must stay in shared isolatedContext mode rather than falling back to contexts()[0].
      const reconnectedPage = await manager.ensurePage();
      expect(reconnectedPage).toBeDefined();
      expect(newContextCalls).toBe(2);
      expect(contextsCalls).toBe(0);
      expect(connectUrls).toEqual([DEFAULT_SHARED_CDP_URL, DEFAULT_SHARED_CDP_URL]);
      expect((manager as any).lastSessionKey).toBe('/repo-shared');

      // Explicit non-shared URL clears requestedSharedMode.
      await manager.attach('http://127.0.0.1:9222', true, false, true);
      expect(contextsCalls).toBe(1);
      expect((manager as any).requestedSharedMode).toBe(false);

      await manager.disconnect();

      // SPECTOR_SHARED_CHROME=1 with cdpUrl === resolveSharedCdpUrl() also resolves to shared mode.
      process.env.SPECTOR_SHARED_CHROME = '1';
      (manager as any).cdpUrl = DEFAULT_SHARED_CDP_URL;
      expect((manager as any).resolveDefaultAttachTarget()).toBe('shared');
    } finally {
      (chromium as any).connectOverCDP = origConnect;
      if (origShared === undefined) delete process.env.SPECTOR_SHARED_CHROME;
      else process.env.SPECTOR_SHARED_CHROME = origShared;
      await manager.disconnect();
    }
  });

  it('2. repeated and concurrent attach("auto", ...) calls reuse active cdpUrl without leaking Chrome processes', async () => {
    const origConnect = chromium.connectOverCDP;
    const origShared = process.env.SPECTOR_SHARED_CHROME;
    delete process.env.SPECTOR_SHARED_CHROME;

    const connectUrls: string[] = [];
    let browserCloses = 0;

    (chromium as any).connectOverCDP = async (url: string) => {
      connectUrls.push(url);
      const page = createEventedPage('http://127.0.0.1:5173/', 'Auto App');
      const context: any = {
        pages: () => [page],
        newPage: async () => page,
        on: () => {},
        off: () => {},
        close: async () => {},
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: 't-auto', type: 'page', title: 'Auto App', url: 'http://127.0.0.1:5173/' } }),
          detach: async () => {}
        })
      };
      page.context = () => context;
      return {
        isConnected: () => true,
        contexts: () => [context],
        newContext: async () => context,
        close: async () => {
          browserCloses++;
        }
      };
    };

    const manager = new CdpSessionManager();
    try {
      const [a1, a2] = await Promise.all([
        manager.attach('auto', true, false, true, 'proj-1'),
        manager.attach('auto', true, false, true, 'proj-1')
      ]);
      const a3 = await manager.attach('auto', true, false, true, 'proj-1');

      expect(a1.cdpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(a2.cdpUrl).toBe(a1.cdpUrl);
      expect(a3.cdpUrl).toBe(a1.cdpUrl);
      expect(connectUrls).toHaveLength(1);
      expect(browserCloses).toBe(0);

      // Different sessionKey intentionally allocates a new isolated session.
      const b1 = await manager.attach('auto', true, false, true, 'proj-2');
      expect(b1.cdpUrl).not.toBe(a1.cdpUrl);
      expect(connectUrls).toHaveLength(2);
      expect(browserCloses).toBe(1);
    } finally {
      (chromium as any).connectOverCDP = origConnect;
      if (origShared === undefined) delete process.env.SPECTOR_SHARED_CHROME;
      else process.env.SPECTOR_SHARED_CHROME = origShared;
      await manager.disconnect();
    }
  });

  it('2b. auto -> disconnect -> ensurePage -> auto preserves auto reuse state and explicit attach resets it', async () => {
    const origConnect = chromium.connectOverCDP;
    const origShared = process.env.SPECTOR_SHARED_CHROME;
    delete process.env.SPECTOR_SHARED_CHROME;

    const connectUrls: string[] = [];
    let failUrl: string | null = null;

    (chromium as any).connectOverCDP = async (url: string) => {
      connectUrls.push(url);
      if (failUrl && url === failUrl) {
        throw new Error('ECONNREFUSED');
      }
      const page = createEventedPage('http://127.0.0.1:5173/', 'Auto Reconnect App');
      const context: any = {
        pages: () => [page],
        newPage: async () => page,
        on: () => {},
        off: () => {},
        close: async () => {},
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: 't-auto', type: 'page', title: 'Auto Reconnect App', url: 'http://127.0.0.1:5173/' } }),
          detach: async () => {}
        })
      };
      page.context = () => context;
      return {
        isConnected: () => true,
        contexts: () => [context],
        newContext: async () => context,
        close: async () => {}
      };
    };

    const manager = new CdpSessionManager();
    try {
      const first = await manager.attach('auto', true, false, true, 'proj-x');
      const port1Url = first.cdpUrl!;
      expect(port1Url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      await manager.disconnect();
      expect((manager as any).resolveDefaultAttachTarget()).toBe('auto');

      // ensurePage() reconnects to port1Url while preserving lastAttachMode === 'auto'.
      await manager.ensurePage();
      expect(connectUrls).toEqual([port1Url, port1Url]);
      expect((manager as any).lastAttachMode).toBe('auto');

      // Subsequent attach('auto', ..., 'proj-x') must reuse port1Url instead of allocating <port2>.
      const reused = await manager.attach('auto', true, false, true, 'proj-x');
      expect(reused.cdpUrl).toBe(port1Url);
      expect(connectUrls).toEqual([port1Url, port1Url]);

      // If reconnecting to port1Url fails after disconnect, auto falls back to a fresh ephemeral port.
      await manager.disconnect();
      failUrl = port1Url;
      const fallback = await manager.attach('auto', true, false, true, 'proj-x');
      expect(fallback.cdpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(fallback.cdpUrl).not.toBe(port1Url);
      failUrl = null;

      // Explicit attach resets lastAttachMode to 'explicit'.
      await manager.attach('http://127.0.0.1:9999', true, false, true);
      expect((manager as any).lastAttachMode).toBe('explicit');
      expect((manager as any).resolveDefaultAttachTarget()).toBe('http://127.0.0.1:9999');

      // Subsequent attach('auto') allocates a new port rather than reusing 9999.
      const freshAuto = await manager.attach('auto', true, false, true, 'proj-x');
      expect(freshAuto.cdpUrl).not.toBe('http://127.0.0.1:9999');
    } finally {
      (chromium as any).connectOverCDP = origConnect;
      if (origShared === undefined) delete process.env.SPECTOR_SHARED_CHROME;
      else process.env.SPECTOR_SHARED_CHROME = origShared;
      await manager.disconnect();
    }
  });

  it('3a. setupPageListeners cleans chrome:// tabs on close and re-registers close cleanup after disconnect', async () => {
    const manager = new CdpSessionManager();
    const chromePage = createEventedPage('chrome://new-tab-page/', 'New Tab');

    await manager.setupPageListeners(chromePage);
    expect((manager as any).pageListeners.has(chromePage)).toBe(true);
    expect(chromePage._handlers.get('close')).toHaveLength(1);
    expect(chromePage._handlers.get('framenavigated')).toHaveLength(1);

    // Closing the chrome:// tab removes it from pageListeners and detaches listeners.
    await chromePage.close();
    expect((manager as any).pageListeners.has(chromePage)).toBe(false);
    expect(chromePage._handlers.get('close')).toHaveLength(0);
    expect(chromePage._handlers.get('framenavigated')).toHaveLength(0);

    // Reused normal page gets close cleanup re-registered after disconnect().
    const reusablePage = createEventedPage('http://127.0.0.1:5173/', 'App');
    await manager.setupPageListeners(reusablePage);
    expect(reusablePage._handlers.get('close')).toHaveLength(1);
    await manager.disconnect();
    expect(reusablePage._handlers.get('close')).toHaveLength(0);

    await manager.setupPageListeners(reusablePage);
    expect(reusablePage._handlers.get('close')).toHaveLength(1);
    await reusablePage.close();
    expect((manager as any).pageListeners.has(reusablePage)).toBe(false);
  });

  it('3b. requestStartTimes uses WeakMap so aborted/SSE requests do not leak', async () => {
    const manager = new CdpSessionManager();
    expect((manager as any).requestStartTimes instanceof WeakMap).toBe(true);

    const page = createEventedPage('http://127.0.0.1:5173/');
    await manager.setupPageListeners(page);

    const sseReq = { method: () => 'GET', url: () => 'http://127.0.0.1:5173/events', resourceType: () => 'eventsource' };
    for (const fn of page._handlers.get('request') ?? []) fn(sseReq);
    expect((manager as any).requestStartTimes.has(sseReq)).toBe(true);

    await manager.disconnect();
    expect((manager as any).requestStartTimes instanceof WeakMap).toBe(true);
    expect((manager as any).requestStartTimes.has(sseReq)).toBe(false);
  });

  it('3c. navigateTab({ openInNewTab: true }) closes newPage and restores this.page on goto failure', async () => {
    const manager = new CdpSessionManager();
    const originalPage = createEventedPage('http://localhost:3000/home', 'Home');
    const brokenNewPage = createEventedPage('about:blank', 'Broken');
    let newPageClosed = false;
    brokenNewPage.close = async () => {
      newPageClosed = true;
    };
    brokenNewPage.goto = async () => {
      throw new Error('net::ERR_CONNECTION_REFUSED');
    };

    const fakeContext: any = {
      pages: () => [originalPage],
      newPage: async () => brokenNewPage,
      on: () => {},
      off: () => {},
      newCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: 't1', type: 'page', title: 'Home', url: 'http://localhost:3000/home' } }),
        detach: async () => {}
      })
    };
    originalPage.context = () => fakeContext;
    brokenNewPage.context = () => fakeContext;

    seedSessionManager(manager, {
      browser: { isConnected: () => true, close: async () => {} } as any,
      context: fakeContext,
      page: originalPage
    });

    await expect(
      manager.navigateTab({ url: 'http://localhost:3000/broken', openInNewTab: true })
    ).rejects.toThrow('net::ERR_CONNECTION_REFUSED');

    expect(newPageClosed).toBe(true);
    expect((manager as any).page).toBe(originalPage);
  });

  it('4. PickerEvidence, DocumentRegistry, and extractPseudoStateDelta succeed on OOPIF pages via CDP fallback & readUrl', async () => {
    const authoritativeUrl = 'https://www.app.test/dashboard';
    let cdpEvalCalls = 0;
    let rawPwEvalCalls = 0;

    const oopifPage: any = {
      isClosed: () => false,
      // Simulate OOPIF mainFrame corruption: page.url() returns empty string.
      url: () => '',
      title: async () => 'Dashboard',
      mainFrame: () => ({}),
      on: () => {},
      off: () => {},
      evaluate: async () => {
        rawPwEvalCalls++;
        throw new Error('Raw page.evaluate must not be called when OOPIF corrupted');
      },
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string, params?: any) => {
            if (method === 'Target.getTargetInfo') {
              return { targetInfo: { targetId: 'p-oopif', type: 'page', title: 'Dashboard', url: authoritativeUrl } };
            }
            if (method === 'Runtime.evaluate') {
              cdpEvalCalls++;
              if (params.expression.includes('__spectorElements')) {
                return { result: { value: 'elem-1' } };
              }
              if (params.expression.includes('scrollX')) {
                return { result: { value: { x: 0, y: 120 } } };
              }
              if (params.expression.includes('getComputedStyle')) {
                const hoverForced = false;
                return {
                  result: {
                    value: {
                      values: {
                        backgroundColor: hoverForced ? 'rgb(0, 0, 255)' : 'rgb(255, 0, 0)',
                        color: 'rgb(0, 0, 0)',
                        borderColor: 'rgb(0, 0, 0)',
                        borderTopColor: 'rgb(0, 0, 0)',
                        boxShadow: 'none',
                        transform: 'none',
                        opacity: '1',
                        outlineColor: 'rgb(0, 0, 0)',
                        outlineWidth: '0px',
                        textDecorationColor: 'rgb(0, 0, 0)',
                        scale: 'none'
                      },
                      transition: { property: 'background-color', duration: '0.2s', timingFunction: 'ease' }
                    }
                  }
                };
              }
              return { result: { value: '<button>Save</button>' } };
            }
            if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
            if (method === 'DOM.querySelector') return { nodeId: 10 };
            if (method === 'CSS.getMatchedStylesForNode') return { matchedCSSRules: [], pseudoElements: [] };
            if (method === 'CSS.getComputedStyleForNode') return { computedStyle: [] };
            return {};
          },
          detach: async () => {}
        })
      })
    };

    const docs = new DocumentRegistry();
    expect(await docs.elementId(oopifPage, '.btn')).toBe('elem-1');

    const delta = await extractPseudoStateDelta(oopifPage, '.btn', ':hover');
    expect(delta?.transition?.duration).toBe('0.2s');

    const pins = new PinStore();
    const evidence = new PickerEvidence(
      docs,
      pins,
      async () => Buffer.from('png'),
      (_page, url, changed) => {
        if (changed || url !== authoritativeUrl) {
          throw new SpectorError('TARGET_CHANGED', `Mismatch: ${url}`);
        }
      },
      () => 'target-1',
      limit => limit,
      () => authoritativeUrl
    );

    const collected = await evidence.collect(
      oopifPage,
      {
        status: 'selected',
        role: 'single',
        pinMode: 'region',
        rect: { x: 10, y: 20, width: 100, height: 40 }
      },
      { includeScreenshot: true, includeHoverState: false }
    );
    expect(collected.tabUrl).toBe(authoritativeUrl);
    expect(collected.sections?.screenshot?.status).toBe('captured');

    // Also test PickerEvidence.enrich on OOPIF page.
    await evidence.enrich(
      oopifPage,
      [{
        id: 'pin-1',
        role: 'single',
        pinMode: 'element',
        status: 'selected',
        selector: '.btn',
        targetId: 'target-1',
        documentId: docs.id(oopifPage),
        elementId: 'elem-1'
      }],
      { includeHoverState: true }
    );

    expect(rawPwEvalCalls).toBe(0);
    expect(cdpEvalCalls).toBeGreaterThanOrEqual(4);
    docs.clear();
  });

  it('5. explainCssCascade handles anonymous and unmatched @layer rules deterministically without throwing', async () => {
    const fakePage: any = {
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) => {
            if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
            if (method === 'DOM.querySelector') return { nodeId: 10 };
            if (method === 'CSS.getComputedStyleForNode') {
              return { computedStyle: [{ name: 'color', value: 'rgb(0, 128, 0)' }] };
            }
            if (method === 'CSS.getLayersForNode') {
              return {
                rootLayer: {
                  name: '',
                  order: 0,
                  subLayers: [
                    { name: '', order: 1 },
                    { name: 'theme', order: 2, subLayers: [{ name: '<anonymous>', order: 3 }] }
                  ]
                }
              };
            }
            if (method === 'CSS.getMatchedStylesForNode') {
              return {
                matchedCSSRules: [
                  {
                    rule: {
                      origin: 'regular',
                      selectorList: { text: '.anon-top' },
                      layers: [{ text: '' }],
                      style: { cssProperties: [{ name: 'color', value: 'red' }] }
                    }
                  },
                  {
                    rule: {
                      origin: 'regular',
                      selectorList: { text: '.anon-nested' },
                      layers: [{ text: 'theme' }, { text: '' }],
                      style: { cssProperties: [{ name: 'color', value: 'blue' }] }
                    }
                  },
                  {
                    rule: {
                      origin: 'regular',
                      selectorList: { text: '.anon-unmatched' },
                      layers: [{ text: 'missing-layer' }],
                      style: { cssProperties: [{ name: 'background-color', value: 'yellow' }] }
                    }
                  },
                  {
                    rule: {
                      origin: 'regular',
                      selectorList: { text: '.unlayered' },
                      style: { cssProperties: [{ name: 'color', value: 'green' }] }
                    }
                  }
                ],
                pseudoElements: []
              };
            }
            return {};
          },
          detach: async () => {}
        })
      })
    };

    const report = await explainCssCascade(fakePage, '.btn', ['color', 'background-color']);
    expect(report.properties.color?.winningValue).toBe('green');
    expect(report.properties.color?.winningSource).toBe('.unlayered');
    expect(report.properties.color?.overridden.map(o => o.source)).toEqual([
      '.anon-nested [layer: theme.(anonymous)]',
      '.anon-top [layer: (anonymous)]'
    ]);
    expect(report.properties['background-color']?.winningValue).toBe('yellow');
    expect(report.properties['background-color']?.winningSource).toBe('.anon-unmatched [layer: missing-layer]');
  });

  it('6. tryAcquireSharedChromeLock recovers from 0-byte and corrupt lockfiles past grace mtimeMs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spector-lock-p1-'));
    tempDirs.push(dir);

    // Fresh 0-byte lockfile (< 2s) is respected as potentially in-flight.
    const freshEmptyLock = join(dir, 'fresh-empty.lock');
    writeFileSync(freshEmptyLock, '');
    expect(tryAcquireSharedChromeLock(freshEmptyLock)).toBe(false);

    // Aged 0-byte lockfile (> 2s) is recovered cleanly.
    const oldDate = new Date(Date.now() - 5_000);
    utimesSync(freshEmptyLock, oldDate, oldDate);
    expect(tryAcquireSharedChromeLock(freshEmptyLock)).toBe(true);
    const acquiredPayload = JSON.parse(readFileSync(freshEmptyLock, 'utf8'));
    expect(acquiredPayload.pid).toBe(process.pid);

    // Aged corrupt JSON lockfile (> 2s) is recovered cleanly.
    const corruptLock = join(dir, 'corrupt.lock');
    writeFileSync(corruptLock, '{truncated-json');
    utimesSync(corruptLock, oldDate, oldDate);
    expect(tryAcquireSharedChromeLock(corruptLock)).toBe(true);

    // Symlink lockfile is never followed or broken.
    const symlinkTarget = join(dir, 'target.txt');
    const symlinkLock = join(dir, 'symlink.lock');
    writeFileSync(symlinkTarget, 'keep-me');
    symlinkSync(symlinkTarget, symlinkLock);
    expect(tryAcquireSharedChromeLock(symlinkLock)).toBe(false);
    expect(readFileSync(symlinkTarget, 'utf8')).toBe('keep-me');
  });

  it('7a. withEmulatedMedia never masks operationError with AggregateError on restore failure', async () => {
    let detached = 0;
    let shouldFailSet = false;
    let closed = false;
    const fakePage: any = {
      isClosed: () => closed,
      url: () => 'http://127.0.0.1:3000/',
      on: () => {},
      off: () => {},
      context: () => ({
        newCDPSession: async () => ({
          send: async () => {
            if (shouldFailSet) {
              throw new Error('Target closed during restore');
            }
            shouldFailSet = true;
            return {};
          },
          detach: async () => {
            detached++;
          }
        })
      })
    };

    const renderer = new RenderCapture(new BrowserOperationEngine(() => {}), () => {});
    const targetChanged = new SpectorError('TARGET_CHANGED', 'Target navigated mid-capture');

    await expect(
      renderer.withEmulatedMedia(fakePage, { colorScheme: 'dark' }, async () => {
        throw targetChanged;
      })
    ).rejects.toBe(targetChanged);
    expect(detached).toBe(1);

    // When runner succeeds and restore fails on an open target, restoreError is thrown.
    shouldFailSet = false;
    await expect(
      renderer.withEmulatedMedia(fakePage, { colorScheme: 'dark' }, async () => 'ok')
    ).rejects.toThrow('Target closed during restore');
    expect(detached).toBe(2);

    // When runner succeeds and target is already closed, restore failure is ignored cleanly.
    shouldFailSet = false;
    closed = true;
    const okResult = await renderer.withEmulatedMedia(fakePage, { colorScheme: 'dark' }, async () => 'ok-closed');
    expect(okResult).toBe('ok-closed');
    expect(detached).toBe(3);
  });

  it('7b. withHiddenSelectors serializes, emits per-selector rules, and cleans only its own unique style element', async () => {
    const events: string[] = [];
    const activeStyles = new Map<string, string>();

    const fakePage: any = {
      isClosed: () => false,
      url: () => 'http://127.0.0.1:3000/',
      on: () => {},
      off: () => {},
      evaluate: async (fn: Function, arg: any) => {
        const src = fn.toString();
        if (src.includes('data-spector-hide-id') && arg && typeof arg === 'object' && 'id' in arg) {
          events.push(`inject:${arg.id}`);
          activeStyles.set(arg.id, arg.css);
        } else if (typeof arg === 'string') {
          events.push(`remove:${arg}`);
          activeStyles.delete(arg);
        }
      }
    };

    const renderer = new RenderCapture(new BrowserOperationEngine(() => {}), () => {});

    const p1 = renderer.withHiddenSelectors(fakePage, ['.toast', '.w-[200px]', '.bad[selector'], async () => {
      events.push('run:1:start');
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(activeStyles.size).toBe(1);
      const css = [...activeStyles.values()][0]!;
      // Per-selector rules instead of comma-joined list.
      expect(css).toContain('.toast { visibility: hidden !important; pointer-events: none !important; }\n');
      expect(css).toContain('.w-\\[200px\\] { visibility: hidden !important; pointer-events: none !important; }\n');
      expect(css).toContain('.bad[selector { visibility: hidden !important; pointer-events: none !important; }');
      events.push('run:1:end');
      return 'one';
    });

    const p2 = renderer.withHiddenSelectors(fakePage, ['#banner'], async () => {
      events.push('run:2');
      expect(activeStyles.size).toBe(1);
      return 'two';
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('one');
    expect(r2).toBe('two');
    expect(activeStyles.size).toBe(0);
    // Strict serialization: p1 inject -> run:1 -> p1 remove -> p2 inject -> run:2 -> p2 remove.
    expect(events[0]).toMatch(/^inject:/);
    expect(events[1]).toBe('run:1:start');
    expect(events[2]).toBe('run:1:end');
    expect(events[3]).toMatch(/^remove:/);
    expect(events[4]).toMatch(/^inject:/);
    expect(events[5]).toBe('run:2');
    expect(events[6]).toMatch(/^remove:/);
    expect(events[0].split(':')[1]).not.toBe(events[4].split(':')[1]);
  });

  it('7c. evaluateInPage enforces timeout, detects OOPIF on failure, and pickElement passes extended timeout', async () => {
    // Healthy page that hangs in page.evaluate rejects with OPERATION_TIMEOUT.
    const hangingPage: any = {
      url: () => 'http://localhost:3000/',
      evaluate: () => new Promise(() => {}),
      context: () => ({
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: 't1', type: 'page', title: 'App', url: 'http://localhost:3000/' } }),
          detach: async () => {}
        })
      })
    };

    await expect(
      evaluateInPage(hangingPage, () => true, undefined, { timeoutMs: 30 })
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    // Page where setMainFrameCorrupted wasn't set yet, but page.evaluate fails and Target.getTargetInfo disagrees -> falls back to CDP.
    let runtimeEvalCalls = 0;
    const unflaggedOopifPage: any = {
      url: () => 'https://hijacked-iframe.example/',
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) => {
            if (method === 'Target.getTargetInfo') {
              return { targetInfo: { targetId: 'p1', type: 'page', title: 'Real', url: 'https://real-app.example/' } };
            }
            if (method === 'Runtime.evaluate') {
              runtimeEvalCalls++;
              return { result: { value: 'recovered-via-cdp' } };
            }
            return {};
          },
          detach: async () => {}
        })
      })
    };

    expect(isMainFrameCorrupted(unflaggedOopifPage)).toBe(false);
    const recovered = await evaluateInPage(unflaggedOopifPage, () => 'x');
    expect(recovered).toBe('recovered-via-cdp');
    expect(runtimeEvalCalls).toBe(1);
    expect(isMainFrameCorrupted(unflaggedOopifPage)).toBe(true);
    setMainFrameCorrupted(unflaggedOopifPage, false);

    // pickElement passes extended timeout (>10s) to evaluateInPage so picker waits don't time out at 10s.
    const manager = new CdpSessionManager();
    const pickerPage = createEventedPage('http://127.0.0.1:5173/', 'Picker');
    pickerPage.evaluate = async () => ({ status: 'cancelled', pins: [] });
    seedSessionManager(manager, {
      browser: { isConnected: () => true, close: async () => {} } as any,
      context: { pages: () => [pickerPage] } as any,
      page: pickerPage
    });

    const timeoutDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: (...args: any[]) => void, delay?: number, ...rest: any[]) => {
      if (typeof delay === 'number') timeoutDelays.push(delay);
      return origSetTimeout(fn, delay, ...rest);
    }) as typeof setTimeout;
    try {
      const pickRes = await manager.pickElement({ timeoutMs: 25_000 });
      expect(pickRes.status).toBe('cancelled');
      expect(timeoutDelays).toContain(27_000);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});
