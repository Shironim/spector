import { randomUUID } from 'node:crypto';
import type { Page, Frame, CDPSession } from 'playwright-core';
import { TIMEOUTS, TOKEN_BUDGETS, VIEWPORT_PRESETS, type BreakpointPreset } from '../utils/constants.js';
import type { EmulatedMediaOptions, ScreenshotWaitUntil } from '../utils/types.js';
import { escapeTailwindSelector } from '../utils/selector.js';
import { SpectorError } from '../utils/mcp-response.js';
import { logger } from '../utils/logger.js';
import { evaluateInPage, withCdpSession } from '../utils/cdp.js';
import type { BrowserOperationEngine } from './operation-engine.js';

export const DEVTOOLS_OVERLAY_SELECTORS: readonly string[] = [
  '#nuxt-devtools-container',
  '[data-nuxt-devtools]',
  'nuxt-devtools-frame',
  '#__vue-devtools-container__',
  '.vue-devtools__anchor',
  'nextjs-portal',
  '#__next-build-watcher',
  '[data-nextjs-toast]',
  '[data-nextjs-dialog-overlay]',
  'vite-error-overlay',
  '.tsqd-parent-container'
];

export type ScreenshotTimeoutPhase = 'waitUntil' | 'evaluate' | 'cdp_capture';

export interface ScreenshotTimeoutDiagnostics extends Record<string, unknown> {
  phase: ScreenshotTimeoutPhase;
  timeoutMs: number;
  pageResponsive: boolean;
  readyState?: string;
  fontsStatus?: string;
}

export function isTimeoutError(err: unknown): boolean {
  if (err instanceof SpectorError && err.code === 'OPERATION_TIMEOUT') return true;
  if (err instanceof Error && (err.name === 'TimeoutError' || /timed?\s*out/i.test(err.message))) return true;
  return false;
}

export async function collectTimeoutDiagnostics(
  page: Page,
  phase: ScreenshotTimeoutPhase,
  timeoutMs: number
): Promise<ScreenshotTimeoutDiagnostics> {
  const probeTimeoutMs = Math.max(100, Math.min(500, timeoutMs));
  try {
    const probe = await evaluateInPage(
      page,
      () => ({
        readyState: typeof document !== 'undefined' ? document.readyState : 'unavailable',
        fontsStatus: typeof document !== 'undefined' && document.fonts ? String(document.fonts.status) : 'unavailable'
      }),
      undefined,
      { timeoutMs: probeTimeoutMs }
    );
    return {
      phase,
      timeoutMs,
      pageResponsive: true,
      readyState: probe?.readyState ?? 'unknown',
      fontsStatus: probe?.fontsStatus ?? 'unknown'
    };
  } catch {
    return {
      phase,
      timeoutMs,
      pageResponsive: false
    };
  }
}

export function formatTimeoutError(
  phase: ScreenshotTimeoutPhase,
  timeoutMs: number,
  diagnostics: ScreenshotTimeoutDiagnostics,
  cause: unknown
): SpectorError {
  const readyState = diagnostics.readyState ?? 'unknown';
  const fontsStatus = diagnostics.fontsStatus ?? 'unknown';
  const responsiveSuffix = diagnostics.pageResponsive ? '' : ', pageResponsive=false';
  const message = `Screenshot capture timed out during phase "${phase}" after ${timeoutMs}ms (readyState=${readyState}, fontsStatus=${fontsStatus}${responsiveSuffix}).`;
  return new SpectorError('OPERATION_TIMEOUT', message, undefined, {
    cause,
    details: diagnostics
  });
}

export class RenderCapture {
  public constructor(
    private readonly operations: BrowserOperationEngine,
    private readonly assertTarget: (page: Page, url: string, navigated?: boolean) => void,
    private readonly readUrl: (page: Page) => string = page => page.url()
  ) {}

  public async captureScreenshotBuffer(
    page: Page,
    options: { selector?: string; fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number }; timeoutMs?: number; selectorWaitTimeoutMs?: number; format?: 'png' | 'jpeg' | 'webp'; quality?: number; waitUntil?: ScreenshotWaitUntil } = {}
  ): Promise<Buffer> {
    return this.operations.run(page, () => this.captureProductScreenshot(page, options), { timeoutMs: options.timeoutMs });
  }

  private async captureProductScreenshot(
    page: Page,
    options: {
      selector?: string;
      fullPage?: boolean;
      clip?: { x: number; y: number; width: number; height: number };
      timeoutMs?: number;
      selectorWaitTimeoutMs?: number;
      format?: 'png' | 'jpeg' | 'webp';
      quality?: number;
      waitUntil?: ScreenshotWaitUntil;
    } = {}
  ): Promise<Buffer> {
    const requestedTimeout = options.timeoutMs ?? TIMEOUTS.SCREENSHOT_DEFAULT_MS;
    const remaining = () => this.operations.remainingTime(requestedTimeout);

    if (options.waitUntil && options.waitUntil !== 'none') {
      const waitTimeout = remaining();
      try {
        await page.waitForLoadState(options.waitUntil, { timeout: waitTimeout });
      } catch (err) {
        if (isTimeoutError(err)) {
          const diagnostics = await collectTimeoutDiagnostics(page, 'waitUntil', waitTimeout);
          throw formatTimeoutError('waitUntil', waitTimeout, diagnostics, err);
        }
        throw err;
      }
    }

    const timeout = remaining();
    let clip = options.clip;
    if (!clip && options.selector) {
      const effectiveSelector = escapeTailwindSelector(options.selector);
      const locator = page.locator(effectiveSelector).first();
      const waitTimeout = options.selectorWaitTimeoutMs !== undefined
        ? Math.min(timeout, options.selectorWaitTimeoutMs)
        : timeout;
      try {
        await locator.waitFor({ state: 'visible', timeout: waitTimeout });
      } catch (err) {
        throw new SpectorError(
          'ELEMENT_NOT_READY',
          `Element with selector "${options.selector}" was not visible on the page after ${waitTimeout / 1000}s timeout.`,
          undefined,
          { cause: err }
        );
      }
      await locator.scrollIntoViewIfNeeded({ timeout: remaining() });
      const box = await locator.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) throw new SpectorError('ELEMENT_NOT_READY', 'Element has no capture area.');
      const evalTimeout = remaining();
      try {
        const scroll = await evaluateInPage(page, () => ({ x: scrollX, y: scrollY }), undefined, { timeoutMs: evalTimeout });
        clip = { x: box.x + scroll.x, y: box.y + scroll.y, width: box.width, height: box.height };
      } catch (err) {
        if (isTimeoutError(err)) {
          const diagnostics = await collectTimeoutDiagnostics(page, 'evaluate', evalTimeout);
          throw formatTimeoutError('evaluate', evalTimeout, diagnostics, err);
        }
        throw err;
      }
    }
    if (!clip) {
      const evalTimeout = remaining();
      try {
        clip = await evaluateInPage(page, fullPage => fullPage
          ? { x: 0, y: 0, width: Math.max(innerWidth, document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), height: Math.max(innerHeight, document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0) }
          : { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight }, options.fullPage ?? false, { timeoutMs: evalTimeout });
      } catch (err) {
        if (isTimeoutError(err)) {
          const diagnostics = await collectTimeoutDiagnostics(page, 'evaluate', evalTimeout);
          throw formatTimeoutError('evaluate', evalTimeout, diagnostics, err);
        }
        throw err;
      }
    }
    const dprTimeout = remaining();
    let dpr: number;
    try {
      dpr = await evaluateInPage(page, () => window.devicePixelRatio, undefined, { timeoutMs: dprTimeout });
    } catch (err) {
      if (isTimeoutError(err)) {
        const diagnostics = await collectTimeoutDiagnostics(page, 'evaluate', dprTimeout);
        throw formatTimeoutError('evaluate', dprTimeout, diagnostics, err);
      }
      throw err;
    }
    if (![clip.x, clip.y, clip.width, clip.height, dpr].every(Number.isFinite) || clip.width <= 0 || clip.height <= 0 || dpr <= 0) {
      throw new SpectorError('ELEMENT_NOT_READY', 'Capture geometry is not finite and positive.');
    }
    const pixels = Math.ceil(clip.width * dpr) * Math.ceil(clip.height * dpr);
    if (pixels > TOKEN_BUDGETS.MAX_SCREENSHOT_PIXELS) {
      throw new SpectorError('RESOURCE_LIMIT_EXCEEDED', 'Screenshot area exceeds the pixel budget.', undefined,
        { details: { pixels, limitPixels: TOKEN_BUDGETS.MAX_SCREENSHOT_PIXELS } });
    }
    const cdpTimeout = remaining();
    // Reserve brief headroom inside the operation deadline so withCdpSession can fire and detach cleanly.
    const sessionTimeout = cdpTimeout > 40 ? cdpTimeout - 20 : cdpTimeout;
    try {
      return await withCdpSession(page, sessionTimeout, 'Screenshot capture', async (cdp) => {
        // Pause script execution during compositor readback so continuous rAF/canvas loops cannot starve fullPage capture.
        let scriptPaused = false;
        try {
          await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
          scriptPaused = true;
        } catch {
          // Best-effort: proceed even if the target does not support script pausing.
        }
        try {
          // Playwright screenshots can restore cached viewport sizes over CDP breakpoint emulation.
          const format = options.format ?? 'png';
          const quality = format === 'png' ? undefined : Math.max(1, Math.min(100, Math.round(options.quality ?? 80)));
          const result = await cdp.send('Page.captureScreenshot', {
            format,
            ...(quality !== undefined ? { quality } : {}),
            captureBeyondViewport: true,
            clip: { ...clip, scale: 1 }
          });
          if (Buffer.byteLength(result.data, 'base64') > TOKEN_BUDGETS.MAX_SCREENSHOT_BYTES) {
            throw new SpectorError('RESOURCE_LIMIT_EXCEEDED', 'Screenshot exceeds the encoded image byte budget.');
          }
          return Buffer.from(result.data, 'base64');
        } finally {
          if (scriptPaused) {
            await cdp.send('Emulation.setScriptExecutionDisabled', { value: false }).catch(() => {});
          }
        }
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        const diagnostics = await collectTimeoutDiagnostics(page, 'cdp_capture', cdpTimeout);
        throw formatTimeoutError('cdp_capture', cdpTimeout, diagnostics, err);
      }
      throw err;
    }
  }

  public async withBreakpointMetrics<T>(
    breakpoints: BreakpointPreset[],
    runner: (bp: BreakpointPreset, dims: { width: number; height: number }, cdp: CDPSession) => Promise<T>,
    target: Page
  ): Promise<T[]> {
    const operationPage = target;
    const operationUrl = this.readUrl(operationPage);
    let navigated = false;
    const onNavigation = (frame: Frame) => { if (frame === operationPage.mainFrame()) navigated = true; };
    // Serialize CDP device emulation mutations so concurrent diagnose/screenshot calls cannot clobber each other.
    const collect = async () => {
      const page = operationPage;
      this.assertTarget(page, operationUrl, navigated);
      const viewport = page.viewportSize();
      const readMetrics = () => evaluateInPage(page, () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        deviceScaleFactor: window.devicePixelRatio,
        screenWidth: window.screen.width,
        screenHeight: window.screen.height,
        scrollX: window.scrollX,
        scrollY: window.scrollY
      }));
      const before = await readMetrics();
      const sameMetrics = (value: typeof before) =>
        value.width === before.width && value.height === before.height &&
        value.deviceScaleFactor === before.deviceScaleFactor &&
        value.screenWidth === before.screenWidth && value.screenHeight === before.screenHeight;
      const cdp = await page.context().newCDPSession(page);
      const results: T[] = [];
      let operationError: unknown;
      let restoreFailure: Error | undefined;
      try {
        for (const bp of breakpoints) {
          this.assertTarget(page, operationUrl, navigated);
          const preset = VIEWPORT_PRESETS[bp];
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: preset.width,
            height: preset.height,
            deviceScaleFactor: preset.deviceScaleFactor,
            mobile: preset.mobile
          });
          await page.waitForTimeout(100);
          results.push(await runner(bp, { width: preset.width, height: preset.height }, cdp));
          this.assertTarget(page, operationUrl, navigated);
        }
      } catch (error) {
        operationError = error;
        throw error;
      } finally {
        try {
          try {
            await cdp.send('Emulation.clearDeviceMetricsOverride');
          } finally {
            await cdp.detach();
          }
          if (!navigated && this.readUrl(page) === operationUrl && viewport && !sameMetrics(await readMetrics())) {
            // Playwright caches its last metrics. A size change forces the owning session to reapply DPR too.
            await page.setViewportSize({ width: viewport.width + 1, height: viewport.height });
            await page.setViewportSize(viewport);
          }
          if (!navigated && this.readUrl(page) === operationUrl) {
            await evaluateInPage(page, ({ x, y }) => window.scrollTo(x, y), { x: before.scrollX, y: before.scrollY });
          }
          if (!navigated && this.readUrl(page) === operationUrl && !sameMetrics(await readMetrics())) {
            // CDP acknowledges clearing metrics before the renderer always observes the resize.
            await page.waitForFunction(expected =>
              innerWidth === expected.width && innerHeight === expected.height &&
              devicePixelRatio === expected.deviceScaleFactor &&
              screen.width === expected.screenWidth && screen.height === expected.screenHeight,
              before, { timeout: 3000 });
          }
        } catch (restoreError) {
          if (operationError) {
            logger.warn('viewport_restore_failed_after_error', {
              error: restoreError instanceof Error ? restoreError.message : String(restoreError)
            });
          } else {
            restoreFailure = new AggregateError(
              [restoreError],
              'Breakpoint audit failed to restore the original viewport.'
            );
          }
        }
      }
      if (restoreFailure) throw restoreFailure;
      return results;
    };
    return this.operations.run(operationPage, async () => {
      operationPage.on('framenavigated', onNavigation);
      try { return await collect(); }
      finally { operationPage.off('framenavigated', onNavigation); }
    });
  }

  public async withEmulatedMedia<T>(
    target: Page,
    media: EmulatedMediaOptions | undefined,
    runner: () => Promise<T>
  ): Promise<T> {
    if (!media || (media.colorScheme === undefined && media.reducedMotion === undefined)) {
      return await runner();
    }

    const features: Array<{ name: string; value: string }> = [];
    if (media.colorScheme !== undefined) {
      features.push({ name: 'prefers-color-scheme', value: media.colorScheme });
    }
    if (media.reducedMotion !== undefined) {
      features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion ? 'reduce' : 'no-preference' });
    }

    return this.operations.run(target, async () => {
      const cdp = await target.context().newCDPSession(target);
      let hasOperationError = false;
      let restoreFailure: Error | undefined;
      let result!: T;
      try {
        await cdp.send('Emulation.setEmulatedMedia', { features });
        result = await runner();
      } catch (error) {
        hasOperationError = true;
        throw error;
      } finally {
        try {
          await cdp.send('Emulation.setEmulatedMedia', { media: '', features: [] });
        } catch (restoreError) {
          if (hasOperationError) {
            logger.warn('emulated_media_restore_failed_after_error', {
              error: restoreError instanceof Error ? restoreError.message : String(restoreError)
            });
          } else {
            const isClosed = typeof (target as { isClosed?: unknown }).isClosed === 'function' && target.isClosed();
            if (!isClosed) {
              restoreFailure = restoreError instanceof Error ? restoreError : new Error(String(restoreError));
            }
          }
        } finally {
          await cdp.detach().catch(() => {});
        }
      }
      if (restoreFailure !== undefined) throw restoreFailure;
      return result;
    });
  }

  public async withHiddenSelectors<T>(
    target: Page,
    selectors: string[] | undefined,
    runner: () => Promise<T>
  ): Promise<T> {
    const cleaned = (selectors ?? []).map(s => s.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      return await runner();
    }

    const UNSAFE_CSS_SELECTOR_RE = /[{}\r\n]|<\/style/i;
    for (const selector of cleaned) {
      if (UNSAFE_CSS_SELECTOR_RE.test(selector)) {
        throw new SpectorError(
          'INVALID_TOOL_INPUT',
          `Invalid CSS selector in hideSelectors: "${selector}".`,
          'Selectors must not contain "{", "}", newlines, or "</style".'
        );
      }
    }

    const cssText = cleaned
      .map(s => `${escapeTailwindSelector(s)} { visibility: hidden !important; pointer-events: none !important; }`)
      .join('\n');
    const styleId = randomUUID();

    return this.operations.run(target, async () => {
      await evaluateInPage(
        target,
        ({ css, id }: { css: string; id: string }) => {
          const style = document.createElement('style');
          style.setAttribute('data-spector-hide-overlay', 'true');
          style.setAttribute('data-spector-hide-id', id);
          style.textContent = css;
          (document.head || document.documentElement).appendChild(style);
        },
        { css: cssText, id: styleId }
      );

      try {
        return await runner();
      } finally {
        const isClosed = typeof (target as { isClosed?: unknown }).isClosed === 'function' && target.isClosed();
        if (!isClosed) {
          await evaluateInPage(
            target,
            (id: string) => {
              const style = document.querySelector(`style[data-spector-hide-id="${id}"]`);
              if (style) style.remove();
            },
            styleId
          ).catch(() => {});
        }
      }
    });
  }

}
