import type { Page } from 'playwright-core';
import { IN_BROWSER_CSS_SELECTOR_FN, IN_BROWSER_SANITIZE_PATH_FN } from '../utils/selector.js';
import { SpectorError } from '../utils/mcp-response.js';
import { evaluateInPage } from '../utils/cdp.js';

export interface InteractSelectorDiagnostics {
  matchedInDom: number;
  visible: boolean;
  hiddenByAncestor?: string;
  candidates?: Array<{ selector: string; tag: string; text?: string; hrefPath?: string }>;
}

export async function diagnoseInteractSelector(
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

export function throwElementNotReady(rawSelector: string, diag: InteractSelectorDiagnostics, cause?: unknown): never {
  const hint = diag.matchedInDom > 0 && !diag.visible
    ? `Selector "${rawSelector}" matched ${diag.matchedInDom} element(s) in the DOM, but it is hidden${diag.hiddenByAncestor ? ` inside "${diag.hiddenByAncestor}"` : ''}. Open its parent menu/accordion first or pick one of the visible candidates.`
    : diag.matchedInDom > 0 && diag.visible
      ? `Selector "${rawSelector}" matched ${diag.matchedInDom} visible element(s), but the element could not receive the interaction (it may be disabled, obscured, or detached mid-action).`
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
