import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { CdpSessionManager } from '../browser/cdp-session.js';
import {
  escapeTailwindSelector,
  IN_BROWSER_CSS_SELECTOR_FN,
  IN_BROWSER_SANITIZE_PATH_FN,
  isPlaywrightSelectorEngine
} from '../utils/selector.js';
import { jsonResponse, SpectorError } from '../utils/mcp-response.js';
import { TIMEOUTS } from '../constants.js';
import { instrumentHandler } from '../utils/tool-instrument.js';
import { evaluateInPage } from '../utils/cdp.js';

interface InteractSelectorDiagnostics {
  matchedInDom: number;
  visible: boolean;
  hiddenByAncestor?: string;
  candidates?: Array<{ selector: string; tag: string; text?: string; hrefPath?: string }>;
}

async function diagnoseInteractSelector(
  page: Page,
  rawSelector: string,
  escapedSelector: string,
  isEngineSelector: boolean
): Promise<InteractSelectorDiagnostics> {
  const script = `(() => {
    const rawSelector = ${JSON.stringify(rawSelector)};
    const escapedSelector = ${JSON.stringify(escapedSelector)};
    const isEngineSelector = ${JSON.stringify(isEngineSelector)};
    ${IN_BROWSER_CSS_SELECTOR_FN}
    ${IN_BROWSER_SANITIZE_PATH_FN}

    let matchedInDom = 0;
    let visible = false;
    let hiddenByAncestor;

    if (!isEngineSelector) {
      try {
        const matches = Array.from(document.querySelectorAll(escapedSelector));
        matchedInDom = matches.length;
        if (matches.length > 0) {
          const first = matches[0];
          const rect = first.getBoundingClientRect ? first.getBoundingClientRect() : { width: 0, height: 0 };
          let cur = first;
          let hidden = false;
          while (cur && cur.nodeType === 1) {
            const cs = window.getComputedStyle(cur);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.contentVisibility === 'hidden') {
              hidden = true;
              hiddenByAncestor = cur === first ? undefined : getCssSelector(cur);
              break;
            }
            cur = cur.parentElement;
          }
          visible = !hidden && rect.width > 0 && rect.height > 0;
        }
      } catch {
        // Invalid CSS selector; still surface interactive DOM candidates below.
      }
    }

    const tokens = rawSelector
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter(t => t.length >= 2);

    const interactiveNodes = Array.from(
      document.querySelectorAll('a[href], button, [role="button"], [role="menuitem"], [role="tab"], input:not([type="hidden"]), select')
    );

    const scored = [];
    const fallback = [];
    for (let i = 0; i < interactiveNodes.length && i < 400; i++) {
      const el = interactiveNodes[i];
      if (!(el instanceof HTMLElement) || (el.closest && el.closest('[data-spector-activity]'))) continue;
      const cs = window.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const tag = el.tagName.toLowerCase();
      const href = el.getAttribute('href') || '';
      const hrefPath = href ? sanitizeUrlPath(href) : '';
      const aria = el.getAttribute('aria-label') || '';
      const txt = (el.innerText || el.textContent || aria || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
      const haystack = (el.id + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + hrefPath + ' ' + aria + ' ' + txt).toLowerCase();

      let score = 0;
      for (const tok of tokens) {
        if (haystack.includes(tok)) score += 2;
      }
      if (hrefPath && tokens.some(tok => hrefPath.toLowerCase().includes(tok))) score += 3;
      const candidate = {
        selector: getCssSelector(el),
        tag,
        ...(txt ? { text: txt } : {}),
        ...(hrefPath ? { hrefPath } : {})
      };
      if (score > 0) {
        scored.push({ score, item: candidate });
      } else if (fallback.length < 3) {
        fallback.push(candidate);
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.length > 0 ? scored.slice(0, 3).map(s => s.item) : fallback;

    return {
      matchedInDom,
      visible,
      ...(hiddenByAncestor ? { hiddenByAncestor } : {}),
      ...(candidates.length > 0 ? { candidates } : {})
    };
  })()`;

  try {
    const res = await evaluateInPage(page, script);
    if (res && typeof res === 'object') {
      return res as InteractSelectorDiagnostics;
    }
  } catch {
    // Ignore diagnostic evaluation failure if page is mid-navigation or unavailable.
  }
  return { matchedInDom: 0, visible: false };
}

function throwElementNotReady(rawSelector: string, diag: InteractSelectorDiagnostics, cause?: unknown): never {
  const hint = diag.matchedInDom > 0 && !diag.visible
    ? `Selector "${rawSelector}" matched ${diag.matchedInDom} element(s) in the DOM, but it is hidden${diag.hiddenByAncestor ? ` inside "${diag.hiddenByAncestor}"` : ''}. Open its parent menu/accordion first or pick one of the visible candidates.`
    : `Selector "${rawSelector}" was not found or not visible.${diag.candidates?.length ? ` Try one of the candidate selectors: ${diag.candidates.map(c => c.selector).join(', ')}.` : ''}`;

  throw new SpectorError(
    'ELEMENT_NOT_READY',
    `Element not ready for selector "${rawSelector}".`,
    hint,
    {
      cause,
      details: {
        selector: rawSelector,
        matchedInDom: diag.matchedInDom,
        visible: diag.visible,
        ...(diag.hiddenByAncestor ? { hiddenByAncestor: diag.hiddenByAncestor } : {}),
        ...(diag.candidates ? { candidates: diag.candidates } : {})
      }
    }
  );
}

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
