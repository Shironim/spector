import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { SPECTOR_VERSION } from '../../src/constants.js';
import { BrowserOperationEngine } from '../../src/browser/operation-engine.js';
import {
  RenderCapture,
  collectTimeoutDiagnostics,
  formatTimeoutError
} from '../../src/browser/render-capture.js';
import {
  MAX_LONG_TASK_ENTRIES,
  normalizePerformanceSnapshot,
  runPerformanceProfile
} from '../../src/analyzers/performance-profiler.js';
import { SpectorError } from '../../src/utils/mcp-response.js';

function createMockPage(overrides: Record<string, unknown> = {}): Page {
  const cdpSession = {
    send: async (method: string) => {
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('fake-png-bytes').toString('base64') };
      }
      return {};
    },
    detach: async () => {}
  };

  return {
    url: () => 'http://localhost:3000/dashboard',
    isClosed: () => false,
    on: () => {},
    off: () => {},
    mainFrame: () => ({}),
    waitForLoadState: async () => {},
    evaluate: async (fn: (...args: any[]) => unknown, arg?: unknown) => {
      const src = fn.toString();
      if (src.includes('devicePixelRatio')) return 1;
      if (src.includes('readyState')) return { readyState: 'complete', fontsStatus: 'loaded' };
      if (src.includes('scrollWidth')) return { x: 0, y: 0, width: 800, height: 600 };
      if (typeof arg === 'boolean') return { x: 0, y: 0, width: 800, height: 600 };
      return { x: 0, y: 0 };
    },
    context: () => ({
      newCDPSession: async () => cdpSession
    }),
    ...overrides
  } as unknown as Page;
}

describe('SPECTOR_VERSION sync', () => {
  test('matches package.json version', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    expect(SPECTOR_VERSION).toBe(pkg.version);
  });
});

describe('RenderCapture timeoutMs propagation, waitUntil, and timeout diagnostics', () => {
  test('calls page.waitForLoadState when waitUntil is domcontentloaded/load/networkidle and skips for none/omitted', async () => {
    const ops = new BrowserOperationEngine(() => {}, page => page.url());
    const capture = new RenderCapture(ops, () => {}, page => page.url());

    const calls: Array<{ state: string; timeout?: number }> = [];
    const page = createMockPage({
      waitForLoadState: async (state: string, opts?: { timeout?: number }) => {
        calls.push({ state, timeout: opts?.timeout });
      }
    });

    await capture.captureScreenshotBuffer(page, { timeoutMs: 25000 });
    expect(calls).toHaveLength(0);

    await capture.captureScreenshotBuffer(page, { waitUntil: 'none', timeoutMs: 25000 });
    expect(calls).toHaveLength(0);

    await capture.captureScreenshotBuffer(page, { waitUntil: 'networkidle', timeoutMs: 25000 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state).toBe('networkidle');
    expect(calls[0]?.timeout).toBeGreaterThan(20000);
    expect(calls[0]?.timeout).toBeLessThanOrEqual(25000);
  });

  test('propagates timeoutMs to evaluateInPage and formats evaluate timeout diagnostics', async () => {
    const ops = new BrowserOperationEngine(() => {}, page => page.url());
    const capture = new RenderCapture(ops, () => {}, page => page.url());

    let evalCount = 0;
    const page = createMockPage({
      evaluate: async (fn: (...args: any[]) => unknown) => {
        const src = fn.toString();
        if (src.includes('readyState')) {
          return { readyState: 'interactive', fontsStatus: 'loading' };
        }
        evalCount++;
        // Hang longer than custom timeoutMs=60ms
        await new Promise(resolve => setTimeout(resolve, 250));
        return { x: 0, y: 0, width: 800, height: 600 };
      }
    });

    let caught: unknown;
    try {
      await capture.captureScreenshotBuffer(page, { timeoutMs: 60 });
    } catch (err) {
      caught = err;
    }

    expect(evalCount).toBe(1);
    expect(caught).toBeInstanceOf(SpectorError);
    const spectorErr = caught as SpectorError;
    expect(spectorErr.code).toBe('OPERATION_TIMEOUT');
    expect(spectorErr.message).toContain('phase "evaluate"');
    expect(spectorErr.message).toContain('readyState=interactive');
    expect(spectorErr.message).toContain('fontsStatus=loading');
    expect(spectorErr.details?.phase).toBe('evaluate');
    expect(spectorErr.details?.pageResponsive).toBe(true);
  });

  test('formats waitUntil timeout diagnostics without throwing secondary error when page is unresponsive', async () => {
    const ops = new BrowserOperationEngine(() => {}, page => page.url());
    const capture = new RenderCapture(ops, () => {}, page => page.url());

    const page = createMockPage({
      waitForLoadState: async () => {
        const err = new Error('page.waitForLoadState: Timeout 80ms exceeded.');
        err.name = 'TimeoutError';
        throw err;
      },
      evaluate: async () => {
        throw new Error('Target crashed');
      }
    });

    let caught: unknown;
    try {
      await capture.captureScreenshotBuffer(page, { waitUntil: 'load', timeoutMs: 80 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SpectorError);
    const spectorErr = caught as SpectorError;
    expect(spectorErr.code).toBe('OPERATION_TIMEOUT');
    expect(spectorErr.message).toContain('phase "waitUntil"');
    expect(spectorErr.message).toContain('pageResponsive=false');
    expect(spectorErr.details?.phase).toBe('waitUntil');
    expect(spectorErr.details?.pageResponsive).toBe(false);
  });

  test('collectTimeoutDiagnostics and formatTimeoutError handle responsive and unresponsive pages', async () => {
    const responsivePage = createMockPage({
      evaluate: async () => ({ readyState: 'complete', fontsStatus: 'loaded' })
    });
    const diagOk = await collectTimeoutDiagnostics(responsivePage, 'cdp_capture', 5000);
    expect(diagOk).toEqual({
      phase: 'cdp_capture',
      timeoutMs: 5000,
      pageResponsive: true,
      readyState: 'complete',
      fontsStatus: 'loaded'
    });
    const errOk = formatTimeoutError('cdp_capture', 5000, diagOk, new Error('timeout'));
    expect(errOk.message).toContain('phase "cdp_capture" after 5000ms (readyState=complete, fontsStatus=loaded)');

    const hungPage = createMockPage({
      evaluate: async () => { throw new Error('frozen'); }
    });
    const diagHung = await collectTimeoutDiagnostics(hungPage, 'cdp_capture', 5000);
    expect(diagHung.pageResponsive).toBe(false);
    const errHung = formatTimeoutError('cdp_capture', 5000, diagHung, new Error('timeout'));
    expect(errHung.message).toContain('pageResponsive=false');
  });
});

describe('Performance profiler normalization and collection', () => {
  test('normalizes navigation timing, filters hadRecentInput CLS, and bounds long tasks', () => {
    const longTasks = Array.from({ length: MAX_LONG_TASK_ENTRIES + 5 }, (_, i) => ({
      name: `task-${i}`,
      startTime: 100 + i * 10,
      duration: 50.126 + i
    }));

    const report = normalizePerformanceSnapshot({
      navigation: {
        startTime: 0,
        requestStart: 12.5,
        responseStart: 47.75,
        domContentLoadedEventEnd: 320.444,
        loadEventEnd: 810.999,
        type: 'navigate'
      },
      layoutShifts: [
        { value: 0.05, hadRecentInput: false },
        { value: 0.25, hadRecentInput: true },
        { value: 0.0312, hadRecentInput: false },
        { value: Number.NaN, hadRecentInput: false }
      ],
      longTasksSupported: true,
      longTasks,
      domNodeCount: 412.8
    });

    expect(report.navigation).toEqual({
      ttfbMs: 35.25,
      domContentLoadedMs: 320.44,
      loadEventEndMs: 811,
      navigationType: 'navigate'
    });
    expect(report.cls).toEqual({
      score: 0.0812,
      entryCount: 2
    });
    expect(report.longTasks.supported).toBe(true);
    expect(report.longTasks.count).toBe(MAX_LONG_TASK_ENTRIES + 5);
    expect(report.longTasks.entries).toHaveLength(MAX_LONG_TASK_ENTRIES);
    expect(report.longTasks.maxDurationMs).toBe(64.13);
    expect(report.domNodeCount).toBe(412);
  });

  test('handles missing/empty performance data gracefully', () => {
    const report = normalizePerformanceSnapshot(null);
    expect(report).toEqual({
      navigation: {
        ttfbMs: null,
        domContentLoadedMs: null,
        loadEventEndMs: null,
        navigationType: null
      },
      cls: { score: 0, entryCount: 0 },
      longTasks: { supported: false, count: 0, totalDurationMs: 0, maxDurationMs: 0, entries: [] },
      domNodeCount: 0
    });
  });

  test('runPerformanceProfile evaluates in page and returns normalized metrics', async () => {
    const page = createMockPage({
      evaluate: async () => ({
        navigation: {
          startTime: 0,
          requestStart: 10,
          responseStart: 60,
          domContentLoadedEventEnd: 200,
          loadEventEnd: 500,
          type: 'reload'
        },
        layoutShifts: [{ value: 0.01, hadRecentInput: false }],
        longTasksSupported: true,
        longTasks: [{ name: 'self', startTime: 120, duration: 75 }],
        domNodeCount: 150
      })
    });

    const report = await runPerformanceProfile(page, 5000);
    expect(report.navigation.ttfbMs).toBe(50);
    expect(report.navigation.navigationType).toBe('reload');
    expect(report.cls.score).toBe(0.01);
    expect(report.longTasks.count).toBe(1);
    expect(report.domNodeCount).toBe(150);
  });
});
