import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CdpSessionManager } from '../browser/cdp-session.js';
import { escapeTailwindSelector, isPlaywrightSelectorEngine } from '../utils/selector.js';
import { jsonResponse, SpectorError } from '../utils/mcp-response.js';
import { TIMEOUTS } from '../utils/constants.js';
import { instrumentHandler } from '../utils/tool-instrument.js';
import { evaluateInPage } from '../utils/cdp.js';
import { diagnoseInteractSelector, throwElementNotReady } from '../browser/interact-diagnostics.js';

export function registerInteractTool(server: McpServer, manager: CdpSessionManager): void {
  const interactSchema = {
    action: z
      .enum(['click', 'hover', 'scrollTo', 'fill', 'press'])
      .describe('UI interaction trigger: "click" (open dropdown/tab/modal/navigate same-tab), "hover" (reveal hover state/tooltip), "scrollTo" (scroll selector into view or scroll window to y), "fill" (fill input/textarea with value), or "press" (press keyboard key such as Enter/Escape/Tab)'),
    selector: z
      .string()
      .optional()
      .describe('Target CSS selector or Playwright locator (e.g. text="...", role=button[name="..."]) (required for "click", "hover", and "fill"; optional for "scrollTo" and "press")'),
    value: z
      .string()
      .optional()
      .describe('Text value to enter when action is "fill" (automatically redacted from telemetry and error logs)'),
    key: z
      .string()
      .optional()
      .describe('Keyboard key name when action is "press" (e.g. "Enter", "Escape", "Tab")'),
    y: z
      .number()
      .optional()
      .describe('Vertical pixel offset for action:"scrollTo" when selector is omitted'),
    expected_url: z
      .string()
      .optional()
      .describe('Optional exact URL guard checked before performing the interaction'),
    wait_after_ms: z
      .number()
      .int()
      .min(0)
      .max(3000)
      .optional()
      .default(150)
      .describe('Optional settle delay in milliseconds after triggering the UI state (default: 150, max: 3000)'),
    wait_for_selector_timeout_ms: z
      .number()
      .int()
      .min(100)
      .max(15000)
      .optional()
      .describe('Optional timeout in milliseconds waiting for selector visibility before failing with DOM/candidate diagnostics (default: min(timeoutMs, 2000))'),
    timeout_ms: z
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
      description: '[UI STATE TRIGGER] Triggers UI states (click, hover, scrollTo, fill, press) to open dropdowns/modals, fill forms/filters, submit with keyboard keys, navigate same-tab routes, or scroll sections during visual/CSS inspection.',
      inputSchema: interactSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    instrumentHandler<{
      action: 'click' | 'hover' | 'scrollTo' | 'fill' | 'press';
      selector?: string;
      value?: string;
      key?: string;
      y?: number;
      expected_url?: string;
      wait_after_ms?: number;
      wait_for_selector_timeout_ms?: number;
      timeout_ms?: number;
    }>(
      'spector_interact',
      async ({ action, selector, value, key, y, expected_url: expectedUrl, wait_after_ms: waitAfterMs, wait_for_selector_timeout_ms: waitForSelectorTimeoutMs, timeout_ms: timeoutMs }) => {
        const rawSelector = selector?.trim() || undefined;
        const rawKey = key?.trim() || undefined;
        if ((action === 'click' || action === 'hover' || action === 'fill') && !rawSelector) {
          throw new SpectorError('INVALID_TOOL_INPUT', `selector is required when action is "${action}".`);
        }
        if (action === 'fill' && value === undefined) {
          throw new SpectorError('INVALID_TOOL_INPUT', 'value is required when action is "fill".');
        }
        if (action === 'press' && !rawKey) {
          throw new SpectorError('INVALID_TOOL_INPUT', 'key is required when action is "press".');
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

          const beforeScrollY = action === 'scrollTo'
            ? await evaluateInPage(page, () => Math.round(window.scrollY || document.documentElement.scrollTop || 0)).catch(() => 0)
            : undefined;

          if ((action === 'click' || action === 'hover' || action === 'fill') && rawSelector) {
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
              } else if (action === 'hover') {
                await locator.hover({ timeout });
              } else {
                await locator.fill(value!, { timeout });
              }
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              if (action === 'fill' && /not an <input>|not editable|cannot be filled/i.test(errMsg)) {
                throw new SpectorError(
                  'INVALID_TOOL_INPUT',
                  `Element "${rawSelector}" is not editable and cannot be filled.`,
                  'Target an <input>, <textarea>, or [contenteditable] element for action "fill".',
                  { cause: err, details: { selector: rawSelector, action } }
                );
              }
              const diag = await diagnoseInteractSelector(page, rawSelector, escaped, isEngine);
              if (diag.matchedInDom > 0 && diag.visible && /timeout|timed out/i.test(errMsg)) {
                throw new SpectorError(
                  'OPERATION_TIMEOUT',
                  `Action "${action}" timed out on visible element "${rawSelector}".`,
                  'The element was found and visible, but the action timed out (it may be disabled, obscured by another element, or animating).',
                  { cause: err, details: { selector: rawSelector, action, matchedInDom: diag.matchedInDom, visible: diag.visible } }
                );
              }
              throwElementNotReady(rawSelector, diag, err);
            }
          } else if (action === 'press' && rawKey) {
            if (rawSelector) {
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
                await locator.press(rawKey, { timeout });
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                if (/unknown key/i.test(errMsg)) {
                  throw new SpectorError(
                    'INVALID_TOOL_INPUT',
                    `Unknown keyboard key "${rawKey}".`,
                    'Use a valid Playwright/DOM key name such as "Enter", "Escape", "Tab", or "ArrowDown".',
                    { cause: err, details: { selector: rawSelector, key: rawKey } }
                  );
                }
                const diag = await diagnoseInteractSelector(page, rawSelector, escaped, isEngine);
                if (diag.matchedInDom > 0 && diag.visible && /timeout|timed out/i.test(errMsg)) {
                  throw new SpectorError(
                    'OPERATION_TIMEOUT',
                    `Action "press" timed out on visible element "${rawSelector}".`,
                    'The element was found and visible, but the key press timed out.',
                    { cause: err, details: { selector: rawSelector, key: rawKey, matchedInDom: diag.matchedInDom, visible: diag.visible } }
                  );
                }
                throwElementNotReady(rawSelector, diag, err);
              }
            } else {
              await page.keyboard.press(rawKey);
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

          const mayNavigate = action === 'click' || action === 'press';
          if (mayNavigate && typeof (page as { waitForLoadState?: unknown }).waitForLoadState === 'function') {
            await page.waitForLoadState('domcontentloaded', { timeout: Math.min(1000, timeout) }).catch(() => {});
          }

          if (page.isClosed()) {
            throw new SpectorError('TARGET_CHANGED', 'Active tab closed during interaction.');
          }

          if (typeof (manager as { resolvePageInfo?: unknown }).resolvePageInfo === 'function') {
            await manager.resolvePageInfo(page).catch(() => {});
          }

          if (!mayNavigate) {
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
            ...(rawKey ? { key: rawKey } : {}),
            ...(y !== undefined ? { y } : {}),
            url: currentUrl,
            navigated,
            ...(navigated ? { previousUrl, currentUrl } : {}),
            documentId: currentDocumentId,
            scrollY: state.scrollY,
            ...(beforeScrollY !== undefined ? { scrolled: state.scrollY !== beforeScrollY } : {}),
            ...(state.activeElementTag ? { activeElementTag: state.activeElementTag } : {})
          });
        }, action === 'click' || action === 'press');
      }
    )
  );
}
