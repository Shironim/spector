import { randomBytes } from 'node:crypto';
import type { BrowserContext, Page } from 'playwright-core';
import type {
  BoundingRect,
  ComparisonDiff,
  PickedElementInfo,
  PinRole,
  PinSelectionMode,
  PinVerificationReport
} from '../utils/types.js';
import { TIMEOUTS } from '../utils/constants.js';
import { buildHotkeyBindingScript, buildOverlayEngineScript } from './overlay-script.js';
import { SpectorError } from '../utils/mcp-response.js';
import { logger } from '../utils/logger.js';
import type { BrowserOperationEngine } from './operation-engine.js';
import type { DocumentRegistry } from './document-registry.js';
import type { RenderCapture } from './render-capture.js';
import { parsePickerPayload, type BrowserPickedPin } from './picker-payload.js';
import type { PickerEvidence } from './picker-evidence.js';
import type { PinStore } from './pin-store.js';
import { evaluateInPage } from '../utils/cdp.js';
import { escapeTailwindSelector } from '../utils/selector.js';
import { BLUEPRINT_LIMITS, IN_BROWSER_BLUEPRINT_EXTRACTOR_FN } from '../analyzers/design-blueprint.js';
import { collectPinForensics, computePinVerificationDiff } from '../analyzers/pin-forensics.js';

export interface PickerCoordinatorDeps {
  ensurePage: () => Promise<Page>;
  getActivePage: () => Page | null;
  setActivePage: (page: Page) => void;
  getContext: () => BrowserContext | null;
  isPageTracked: (page: Page) => boolean;
  targetId: (page: Page) => string;
  pageUrl: (page: Page) => string;
  assertTarget: (page: Page, expectedUrl: string, documentChanged?: boolean, allowBackgroundTab?: boolean) => void;
  documents: DocumentRegistry;
  operations: BrowserOperationEngine;
  renderer: RenderCapture;
  evidence: PickerEvidence;
  pins: PinStore;
}

export class PickerCoordinator {
  private pageBridgeNonces = new WeakMap<Page, string>();

  public constructor(private readonly deps: PickerCoordinatorDeps) {}

  private getBridgeNonce(page: Page): string {
    let nonce = this.pageBridgeNonces.get(page);
    if (!nonce) {
      nonce = randomBytes(16).toString('hex');
      this.pageBridgeNonces.set(page, nonce);
    }
    return nonce;
  }

  private async collectAndStorePins(
    page: Page,
    documentId: string,
    items: BrowserPickedPin[],
    options: { includeScreenshot: boolean; includeHoverState: boolean | ((item: BrowserPickedPin) => boolean) }
  ): Promise<PickedElementInfo[]> {
    const collected: PickedElementInfo[] = [];
    await this.deps.operations.run(page, async () => {
      this.deps.assertTarget(page, this.deps.pageUrl(page), this.deps.documents.id(page) !== documentId);
      for (const item of items) {
        const includeHoverState = typeof options.includeHoverState === 'function'
          ? options.includeHoverState(item)
          : options.includeHoverState;
        const pin = await this.deps.evidence.collect(page, item, {
          includeScreenshot: options.includeScreenshot,
          includeHoverState
        });
        this.deps.pins.add(pin);
        collected.push(pin);
      }
    });
    return collected;
  }

  public async pickElement(options: {
    timeoutMs?: number;
    includeScreenshot?: boolean;
    includeStyles?: boolean;
    includeHoverState?: boolean;
    role?: PinRole;
    selectionMode?: PinSelectionMode;
  } = {}): Promise<{ status: 'selected' | 'cancelled' | 'timeout'; pins: PickedElementInfo[]; comparison?: ComparisonDiff }> {
    const page = await this.deps.ensurePage();
    const {
      timeoutMs = TIMEOUTS.PICKER_HOTKEY_DEFAULT_MS,
      includeScreenshot = true,
      includeStyles = true,
      includeHoverState = false,
      role = 'single',
      selectionMode = 'element'
    } = options;
    const documentId = this.deps.documents.id(page);

    await evaluateInPage(page, buildOverlayEngineScript(this.getBridgeNonce(page)));

    const rawResult: unknown = await evaluateInPage(
      page,
      ({ timeout, withStyles, pinRole, selMode, queueSummary }) => {
        return (window as any).__spectorOverlay.start({
          source: 'tool',
          timeoutMs: timeout,
          includeStyles: withStyles,
          role: pinRole,
          selectionMode: selMode,
          queueSummary
        });
      },
      {
        timeout: timeoutMs,
        withStyles: includeStyles,
        pinRole: role,
        selMode: selectionMode,
        queueSummary: this.deps.pins.getQueueSummary(this.deps.targetId(page))
      },
      { timeoutMs: Math.max(TIMEOUTS.CDP_CONNECT_MS, timeoutMs + 2_000) }
    );

    const parsed = parsePickerPayload(rawResult);
    if (parsed.status !== 'selected') {
      return { status: parsed.status, pins: [] };
    }

    const enrichedPins = await this.collectAndStorePins(page, documentId, parsed.pins, {
      includeScreenshot,
      includeHoverState
    });

    const comparison = this.deps.pins.buildComparison();

    return {
      status: 'selected',
      pins: enrichedPins,
      ...(comparison ? { comparison } : {})
    };
  }

  public async getLastPicked(options: {
    includeScreenshot?: boolean;
    clearAfterRead?: boolean;
    includeHoverState?: boolean;
    includeFocusState?: boolean;
  } = {}): Promise<{ pins: PickedElementInfo[]; comparison?: ComparisonDiff } | null> {
    if (this.deps.pins.isEmpty()) return null;

    const snapshot = this.deps.pins.getPins(false, options.includeScreenshot ?? true)!;

    const activePage = this.deps.getActivePage();
    if ((options.includeHoverState || options.includeFocusState) && activePage && !activePage.isClosed()) {
      const page = await this.deps.ensurePage();
      await this.deps.operations.run(page, () => this.deps.evidence.enrich(page, snapshot.pins, options));
    }

    const comparison = this.deps.pins.buildComparison(snapshot.pins);
    if (options.clearAfterRead) {
      this.deps.pins.consume(snapshot.pins);
    }

    return {
      pins: snapshot.pins,
      ...(comparison ? { comparison } : {})
    };
  }

  public async snapshotSelector(options: {
    selector: string;
    role?: PinRole;
    note?: string;
    includeScreenshot?: boolean;
    includeHoverState?: boolean;
  }): Promise<{ pin: PickedElementInfo; comparison?: ComparisonDiff }> {
    const rawSelector = options.selector.trim();
    if (!rawSelector) {
      throw new SpectorError('INVALID_TOOL_INPUT', 'selector is required when action is "snapshot".');
    }
    const page = await this.deps.ensurePage();
    const escaped = escapeTailwindSelector(rawSelector);
    const role: PinRole = options.role ?? 'single';
    const includeScreenshot = options.includeScreenshot ?? false;
    const includeHoverState = options.includeHoverState ?? false;

    return await this.deps.operations.run(page, async () => {
      const extracted = await this.extractElementBlueprint(page, escaped, true);

      if (!extracted) {
        throw new SpectorError('ELEMENT_NOT_READY', `Element not found for snapshot selector "${rawSelector}".`);
      }

      const collected = await this.deps.evidence.collect(
        page,
        {
          status: 'selected',
          role,
          pinMode: 'element',
          selector: rawSelector,
          ...(options.note ? { note: options.note } : {}),
          ...(extracted.tagName ? { tagName: extracted.tagName } : {}),
          ...(extracted.rect ? { rect: extracted.rect } : {}),
          ...(extracted.computedStyles ? { computedStyles: extracted.computedStyles } : {}),
          ...(extracted.subtreeSummary ? { subtreeSummary: extracted.subtreeSummary } : {}),
          ...(extracted.assets ? { assets: extracted.assets } : {})
        },
        { includeScreenshot, includeHoverState, includeForensics: true }
      );

      this.deps.pins.add(collected);
      const comparison = this.deps.pins.buildComparison();
      return {
        pin: collected,
        ...(comparison ? { comparison } : {})
      };
    });
  }

  private findPageByTargetId(targetId?: string): Page | undefined {
    const context = this.deps.getContext();
    if (!targetId || !context) return undefined;
    for (const p of context.pages()) {
      if (!p.isClosed() && this.deps.targetId(p) === targetId) {
        return p;
      }
    }
    return undefined;
  }

  private async verifyResolvedPin(
    pin: PickedElementInfo,
    includeScreenshot: boolean
  ): Promise<{ report: PinVerificationReport; screenshotBase64?: string }> {
    const selector = pin.selector!;
    const tabMeta = {
      ...(pin.targetId ? { targetId: pin.targetId } : {}),
      ...(pin.tabUrl ? { tabUrl: pin.tabUrl } : {}),
      ...(pin.tabTitle ? { tabTitle: pin.tabTitle } : {})
    };

    let page: Page | undefined;
    if (pin.targetId) {
      page = this.findPageByTargetId(pin.targetId);
      if (!page) {
        return {
          report: {
            status: 'tab_closed',
            pinId: pin.id,
            ...tabMeta,
            selector,
            ...(pin.note ? { note: pin.note } : {}),
            changed: false,
            styleChanges: {},
            verifiedAt: new Date().toISOString()
          }
        };
      }
    } else {
      page = await this.deps.ensurePage();
    }

    const escaped = escapeTailwindSelector(selector);

    return await this.deps.operations.run(page, async () => {
      const afterSnapshot = await this.extractElementBlueprint(page, escaped, false);

      if (!afterSnapshot) {
        return {
          report: {
            status: 'element_not_found',
            pinId: pin.id,
            ...tabMeta,
            selector,
            ...(pin.note ? { note: pin.note } : {}),
            changed: true,
            styleChanges: {},
            verifiedAt: new Date().toISOString()
          }
        };
      }

      const afterForensics = await collectPinForensics(
        page,
        selector,
        this.deps.operations.remainingTime(TIMEOUTS.CDP_CONNECT_MS)
      ).catch(() => undefined);

      const report: PinVerificationReport = {
        ...computePinVerificationDiff(pin, {
          rect: afterSnapshot.rect,
          computedStyles: afterSnapshot.computedStyles,
          forensics: afterForensics
        }),
        ...tabMeta
      };

      let screenshotBase64: string | undefined;
      if (includeScreenshot) {
        try {
          const buf = await this.deps.renderer.captureScreenshotBuffer(page, { selector });
          screenshotBase64 = buf.toString('base64');
        } catch (err: unknown) {
          logger.warn('verify_pin_screenshot_fallback', {
            selector,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      return { report, ...(screenshotBase64 ? { screenshotBase64 } : {}) };
    }, { allowBackgroundTab: true });
  }

  public async extractElementBlueprint(
    page: Page,
    escapedSelector: string,
    includeDetails: boolean
  ): Promise<{
    tagName?: string;
    rect?: BoundingRect;
    computedStyles?: Record<string, string>;
    subtreeSummary?: PickedElementInfo['subtreeSummary'];
    assets?: PickedElementInfo['assets'];
  } | null> {
    const script = `(() => {
      ${IN_BROWSER_BLUEPRINT_EXTRACTOR_FN}
      const el = document.querySelector(${JSON.stringify(escapedSelector)});
      if (!el) return null;
      const bp = extractDesignBlueprint(el, true, ${BLUEPRINT_LIMITS.maxSubtreeElements}, ${BLUEPRINT_LIMITS.maxInlineSvgBytes});
      return ${includeDetails
        ? `{
          tagName: el.tagName ? el.tagName.toLowerCase() : undefined,
          rect: bp.rect,
          computedStyles: bp.computedStyles,
          subtreeSummary: bp.subtreeSummary,
          assets: bp.assets
        }`
        : `{ rect: bp.rect, computedStyles: bp.computedStyles }`};
    })()`;

    return await evaluateInPage(page, script) as {
      tagName?: string;
      rect?: BoundingRect;
      computedStyles?: Record<string, string>;
      subtreeSummary?: PickedElementInfo['subtreeSummary'];
      assets?: PickedElementInfo['assets'];
    } | null;
  }

  public async verifyPin(options: {
    pinId?: string;
    includeScreenshot?: boolean;
  } = {}): Promise<{ report: PinVerificationReport; screenshotBase64?: string }> {
    const pin = this.deps.pins.findForVerify(options.pinId);
    if (!pin || !pin.selector) {
      throw new SpectorError(
        'NO_PICKED_ELEMENT',
        options.pinId
          ? `No verifiable element pin found with id "${options.pinId}".`
          : 'No verifiable element pin is cached in Spector.',
        'Pin an element with Alt+P or spector_picker({ action: "pick" }) before running action: "verify".'
      );
    }

    return this.verifyResolvedPin(pin, options.includeScreenshot ?? true);
  }

  public async verifyAllPins(options: {
    includeScreenshot?: boolean;
  } = {}): Promise<Array<{ report: PinVerificationReport; screenshotBase64?: string }>> {
    const pins = this.deps.pins.listForVerify();
    if (pins.length === 0) {
      throw new SpectorError(
        'NO_PICKED_ELEMENT',
        'No verifiable element pins are cached in Spector.',
        'Pin element(s) with Alt+P or spector_picker({ action: "pick" }) before running action: "verify".'
      );
    }

    const includeScreenshot = options.includeScreenshot ?? true;
    const results: Array<{ report: PinVerificationReport; screenshotBase64?: string }> = [];
    for (const pin of pins) {
      results.push(await this.verifyResolvedPin(pin, includeScreenshot));
    }
    return results;
  }

  public async setupHotkeyPicker(page: Page): Promise<void> {
    if (page.isClosed()) return;
    try {
      const currentUrl = page.url();
      if (currentUrl.startsWith('chrome://') || currentUrl.startsWith('chrome-extension://')) {
        return;
      }
    } catch {
      // Ignore transient URL read error before commit.
    }

    const bridgeNonce = this.getBridgeNonce(page);
    const hotkeyScript = buildHotkeyBindingScript(bridgeNonce);

    try {
      await page.exposeFunction('__spector_on_element_picked', async (nonce: unknown, data: unknown) => {
        if (nonce !== bridgeNonce) return;
        if (!this.deps.isPageTracked(page)) return;
        const parsed = parsePickerPayload(data);
        if (parsed.status !== 'selected') return;
        this.deps.setActivePage(page);

        const documentId = this.deps.documents.id(page);
        try {
          const collected = await this.collectAndStorePins(page, documentId, parsed.pins, {
            includeScreenshot: true,
            includeHoverState: item => item.role === 'target' || item.role === 'reference'
          });
          for (const pin of collected) {
            logger.info('element_picked_via_hotkey', {
              id: pin.id,
              role: pin.role,
              pinMode: pin.pinMode,
              selector: pin.selector
            });
          }
        } catch (err) {
          logger.error('hotkey_pick_failed', err, { documentId });
          const message = err instanceof Error ? err.message : 'Failed to store pinned element.';
          throw new Error(message.replace(/[\r\n]+/g, ' ').slice(0, 200));
        }
      });
    } catch {
      // Function already exposed during earlier attach pass.
    }

    try {
      await page.exposeFunction('__spector_get_queue_summary', (nonce: unknown) => {
        if (nonce !== bridgeNonce) return null;
        return this.deps.pins.getQueueSummary(this.deps.targetId(page));
      });
    } catch {
      // Function already exposed during earlier attach pass.
    }

    try {
      await page.exposeFunction('__spector_clear_queue', (nonce: unknown) => {
        if (nonce !== bridgeNonce) return { cleared: 0 };
        const cleared = this.deps.pins.clear({ includeBaseline: false });
        return { cleared };
      });
    } catch {
      // Function already exposed during earlier attach pass.
    }

    try {
      await page.addInitScript(hotkeyScript);
    } catch {
      // Frame may close before init script binds.
    }

    try {
      await evaluateInPage(page, hotkeyScript);
    } catch {
      // Document not yet ready on empty initial tab.
    }
  }
}
