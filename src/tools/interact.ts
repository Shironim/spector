import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CdpSessionManager } from '../browser/cdp-session.js';
import { escapeTailwindSelector, isPlaywrightSelectorEngine } from '../utils/selector.js';
import { jsonResponse, SpectorError } from '../utils/mcp-response.js';
import { TIMEOUTS } from '../constants.js';
import { instrumentHandler } from '../utils/tool-instrument.js';
import { evaluateInPage } from '../utils/cdp.js';
import { diagnoseInteractSelector, throwElementNotReady } from '../browser/interact-diagnostics.js';

export function registerInteractTool(server: McpServer, manager: CdpSessionManager): void {
  const interactSchema = {
    action: z
      .enum(['click', 'hover', 'scrollTo'])
      .describe('Minimal inspection UI trigger: "click" (open dropdown/tab/modal/navigate same-tab), "hover" (reveal hover state/tooltip), or "scrollTo" (scroll selector into view or scroll window to y)'),
    selector: z
      .string()
      .optional()
      .describe('Target CSS selector or Playwright locator (e.g. text="...", role=button[name="..."]) (required for "click" and "hover"; optional for "scrollTo" when y is provided)'),
    y: z
      .number()
      .optional()
      .describe('Vertical pixel offset for action:"scrollTo" when selector is omitted'),
    expectedUrl: z
      .string()
      .optional()
      .describe('Optional exact URL guard checked before performing the interaction'),
    waitAfterMs: z
      .number()
      .int()
      .min(0)
      .max(3000)
      .optional()
      .default(150)
      .describe('Optional settle delay in milliseconds after triggering the UI state (default: 150, max: 3000)'),
    waitForSelectorTimeoutMs: z
      .number()
      .int()
      .min(100)
      .max(15000)
      .optional()
      .describe('Optional timeout in milliseconds waiting for selector visibility before failing with DOM/candidate diagnostics (default: min(timeoutMs, 2000))'),
    timeoutMs: z
      .number()
      .int()
      .min(500)
      .max(15000)
      .optional()
      .default(TIMEOUTS.INTERACT_DEFAULT_MS)
      .describe(`Action timeout in milliseconds (default: ${TIMEOUTS.INTERACT_DEFAULT_MS})`)
  };

  server.registerTool(
    'spector_interact',
    {
      title: 'Minimal UI Inspection Trigger',
      description: '[MINIMAL UI STATE TRIGGER] Triggers lightweight UI states (click, hover, scrollTo) to open dropdowns, tabs, modals, navigate same-tab routes, or scroll sections during visual/CSS inspection. For multi-step forms or E2E flows, use a dedicated browser automation tool.',
      inputSchema: interactSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    instrumentHandler<{
      action: 'click' | 'hover' | 'scrollTo';
      selector?: string;
      y?: number;
      expectedUrl?: string;
      waitAfterMs?: number;
      waitForSelectorTimeoutMs?: number;
      timeoutMs?: number;
    }>(
      'spector_interact',
      async ({ action, selector, y, expectedUrl, waitAfterMs, waitForSelectorTimeoutMs, timeoutMs }) => {
        const rawSelector = selector?.trim() || undefined;
        if ((action === 'click' || action === 'hover') && !rawSelector) {
          throw new SpectorError('INVALID_TOOL_INPUT', `selector is required when action is "${action}".`);
        }
        if (action === 'scrollTo' && !rawSelector && y === undefined) {
          throw new SpectorError('INVALID_TOOL_INPUT', 'Provide either selector or y when action is "scrollTo".');
        }

        const timeout = timeoutMs ?? TIMEOUTS.INTERACT_DEFAULT_MS;
        const selectorTimeout = Math.min(timeout, waitForSelectorTimeoutMs ?? 2000);
        const settleMs = waitAfterMs ?? 150;

        return await manager.runBrowserOperation(async () => {
          const page = await manager.ensurePage();
          const previousUrl = manager.pageUrl(page);
          const previousDocumentId = manager.documentId(page);
          const operationUrl = expectedUrl ?? previousUrl;
          manager.assertTarget(page, operationUrl);

          if ((action === 'click' || action === 'hover') && rawSelector) {
            const isEngine = isPlaywrightSelectorEngine(rawSelector);
            const escaped = escapeTailwindSelector(rawSelector);
            const locator = page.locator(escaped).first();
            if (typeof (locator as { waitFor?: unknown }).waitFor === 'function') {
              try {
                await locator.waitFor({ state: 'visible', timeout: selectorTimeout });
              } catch (err) {
                const diag = await diagnoseInteractSelector(page, rawSelector, escaped, isEngine);
                throwElementNotReady(rawSelector, diag, err);
              }
            }
            try {
              if (action === 'click') {
                await locator.click({ timeout });
              } else {
                await locator.hover({ timeout });
              }
            } catch (err) {
              const diag = await diagnoseInteractSelector(page, rawSelector, escaped, isEngine);
              throwElementNotReady(rawSelector, diag, err);
            }
          } else if (action === 'scrollTo') {
            if (rawSelector) {
              const isEngine = isPlaywrightSelectorEngine(rawSelector);
              const escaped = escapeTailwindSelector(rawSelector);
              if (isEngine) {
                const locator = page.locator(escaped).first();
                if (typeof (locator as { scrollIntoViewIfNeeded?: unknown }).scrollIntoViewIfNeeded === 'function') {
                  try {
                    await locator.scrollIntoViewIfNeeded({ timeout: selectorTimeout });
                  } catch (err) {
                    const diag = await diagnoseInteractSelector(page, rawSelector, escaped, true);
                    throwElementNotReady(rawSelector, diag, err);
                  }
                }
              } else {
                const found = await evaluateInPage(page, (sel: string) => {
                  const el = document.querySelector(sel);
                  if (!el) return false;
                  el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
                  return true;
                }, escaped);
                if (!found) {
                  const diag = await diagnoseInteractSelector(page, rawSelector, escaped, false);
                  throwElementNotReady(rawSelector, diag);
                }
              }
            } else if (y !== undefined) {
              await evaluateInPage(page, (targetY: number) => {
                window.scrollTo(0, targetY);
              }, y);
            }
          }

          if (settleMs > 0) {
            await new Promise(resolve => setTimeout(resolve, settleMs));
          }

          if (action === 'click' && typeof (page as { waitForLoadState?: unknown }).waitForLoadState === 'function') {
            await page.waitForLoadState('domcontentloaded', { timeout: Math.min(1000, timeout) }).catch(() => {});
          }

          if (page.isClosed()) {
            throw new SpectorError('TARGET_CHANGED', 'Active tab closed during interaction.');
          }

          if (typeof (manager as { resolvePageInfo?: unknown }).resolvePageInfo === 'function') {
            await manager.resolvePageInfo(page).catch(() => {});
          }

          if (action !== 'click') {
            manager.assertTarget(page, operationUrl);
          }

          const currentUrl = manager.pageUrl(page);
          const currentDocumentId = manager.documentId(page);
          const navigated = currentUrl !== previousUrl || currentDocumentId !== previousDocumentId;

          const state = await evaluateInPage(page, () => ({
            scrollY: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
            activeElementTag: document.activeElement?.tagName?.toLowerCase()
          })).catch(() => ({ scrollY: 0, activeElementTag: undefined }));

          return jsonResponse({
            status: 'ok',
            action,
            ...(rawSelector ? { selector: rawSelector } : {}),
            ...(y !== undefined ? { y } : {}),
            url: currentUrl,
            navigated,
            ...(navigated ? { previousUrl, currentUrl } : {}),
            documentId: currentDocumentId,
            scrollY: state.scrollY,
            ...(state.activeElementTag ? { activeElementTag: state.activeElementTag } : {})
          });
        }, action === 'click');
      }
    )
  );
}
