import { describe, expect, it } from 'bun:test';
import { escapeTailwindSelector } from '../../src/utils/selector.js';
import { throwElementNotReady } from '../../src/browser/interact-diagnostics.js';
import { failSafeResponse, SpectorError } from '../../src/utils/mcp-response.js';
import { registerInteractTool } from '../../src/tools/interact.js';

describe('Spector 1.2.2 runtime bug regressions', () => {
  it('escapeTailwindSelector preserves chained CSS pseudo-classes while still escaping Tailwind variant chains', () => {
    expect(escapeTailwindSelector('.card:focus:hover')).toBe('.card:focus:hover');
    expect(escapeTailwindSelector('.item:first-child:hover')).toBe('.item:first-child:hover');
    expect(escapeTailwindSelector('.btn:focus-visible:not(:disabled)')).toBe('.btn:focus-visible:not(:disabled)');
    expect(escapeTailwindSelector('.btn:hover::after')).toBe('.btn:hover::after');
    expect(escapeTailwindSelector('css=.card:focus:hover')).toBe('css=.card:focus:hover');

    // Tailwind variant chains must remain escaped
    expect(escapeTailwindSelector('.hover:bg-blue-500')).toBe('.hover\\:bg-blue-500');
    expect(escapeTailwindSelector('.md:hover:bg-blue-500')).toBe('.md\\:hover\\:bg-blue-500');
    expect(escapeTailwindSelector('.dark:focus:ring-2')).toBe('.dark\\:focus\\:ring-2');
  });

  it('throwElementNotReady gives an accurate hint when element is matched and visible', () => {
    try {
      throwElementNotReady('#btn', { matchedInDom: 1, visible: true });
      throw new Error('Expected throwElementNotReady to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SpectorError);
      const spErr = err as SpectorError;
      expect(spErr.code).toBe('ELEMENT_NOT_READY');
      expect(spErr.recommendation).toContain('matched 1 visible element(s)');
      expect(spErr.recommendation).not.toContain('was not found or not visible');
    }
  });

  it('failSafeResponse classifies unknown key and non-editable errors as INVALID_TOOL_INPUT', () => {
    const keyRes = failSafeResponse('spector_interact', new Error('keyboard.press: Unknown key: "NotARealKey"'));
    const keyPayload = JSON.parse(keyRes.content[0]!.text);
    expect(keyPayload.data.code).toBe('INVALID_TOOL_INPUT');

    const fillRes = failSafeResponse('spector_interact', new Error('locator.fill: Error: Element is not an <input>, <textarea> or [contenteditable] element'));
    const fillPayload = JSON.parse(fillRes.content[0]!.text);
    expect(fillPayload.data.code).toBe('INVALID_TOOL_INPUT');
  });

  it('spector_interact reports INVALID_TOOL_INPUT for non-editable fill and unknown press key', async () => {
    let registeredHandler: ((args: Record<string, unknown>) => Promise<any>) | undefined;
    const fakeServer = {
      registerTool: (_name: string, _schema: unknown, handler: (args: Record<string, unknown>) => Promise<any>) => {
        registeredHandler = handler;
      }
    };

    const fakePage = {
      url: () => 'http://localhost:3000/',
      isClosed: () => false,
      locator: () => ({
        first: () => ({
          waitFor: async () => {},
          fill: async () => {
            throw new Error('locator.fill: Error: Element is not an <input>, <textarea> or [contenteditable] element');
          },
          press: async () => {
            throw new Error('locator.press: Unknown key: "BogusKey"');
          }
        })
      }),
      keyboard: {
        press: async () => {
          throw new Error('keyboard.press: Unknown key: "BogusKey"');
        }
      },
      evaluate: async () => ({ matchedInDom: 1, visible: true })
    };

    const fakeManager = {
      runBrowserOperation: async <T>(fn: () => Promise<T>) => fn(),
      ensurePage: async () => fakePage,
      pageUrl: () => 'http://localhost:3000/',
      documentId: () => 'doc-1',
      assertTarget: () => {},
      readPageInfo: () => ({ url: 'http://localhost:3000/', title: 'Test' })
    };

    registerInteractTool(fakeServer as any, fakeManager as any);
    expect(registeredHandler).toBeDefined();

    const fillResp = await registeredHandler!({ action: 'fill', selector: '.card', value: 'hello' });
    const fillJson = JSON.parse(fillResp.content[0].text);
    expect(fillJson.success).toBe(false);
    expect(fillJson.data.code).toBe('INVALID_TOOL_INPUT');

    const pressWithSelResp = await registeredHandler!({ action: 'press', selector: 'input', key: 'BogusKey' });
    const pressWithSelJson = JSON.parse(pressWithSelResp.content[0].text);
    expect(pressWithSelJson.success).toBe(false);
    expect(pressWithSelJson.data.code).toBe('INVALID_TOOL_INPUT');

    const pressNoSelResp = await registeredHandler!({ action: 'press', key: 'BogusKey' });
    const pressNoSelJson = JSON.parse(pressNoSelResp.content[0].text);
    expect(pressNoSelJson.success).toBe(false);
    expect(pressNoSelJson.data.code).toBe('INVALID_TOOL_INPUT');
  });
});
