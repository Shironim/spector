import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';
import { RenderCapture } from '../../src/browser/render-capture.js';
import { BrowserOperationEngine } from '../../src/browser/operation-engine.js';
import { SpectorError } from '../../src/utils/mcp-response.js';

function createFakePage(initialUrl: string) {
  const emitter = new EventEmitter();
  let currentUrl = initialUrl;
  const exposed = new Map<string, (...args: unknown[]) => unknown>();
  const initScripts: string[] = [];
  const mainFrame = {};

  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    setUrl: (nextUrl: string) => {
      currentUrl = nextUrl;
    },
    mainFrame: () => mainFrame,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return page;
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return page;
    },
    emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args),
    listenerCount: (event: string) => emitter.listenerCount(event),
    exposeFunction: async (name: string, fn: (...args: unknown[]) => unknown) => {
      exposed.set(name, fn);
    },
    addInitScript: async (script: string) => {
      initScripts.push(script);
    },
    evaluate: async () => undefined,
    exposed,
    initScripts
  };

  return page;
}

describe('audit fixes regressions', () => {
  it('withHiddenSelectors rejects CSS-breaking selectors before style injection', async () => {
    const ops = new BrowserOperationEngine(() => {}, () => 'http://localhost:3000');
    const renderer = new RenderCapture(ops, () => {}, () => 'http://localhost:3000');
    const fakePage = createFakePage('http://localhost:3000') as unknown as Page;

    const badSelectors = [
      'body { display: none; } .x',
      '.foo } .bar { color: red',
      '.foo\nbody { display: none; }',
      '.foo\r.bar',
      '.foo</style><script>alert(1)</script>'
    ];

    for (const bad of badSelectors) {
      let caught: unknown;
      try {
        await renderer.withHiddenSelectors(fakePage, [bad], async () => 'ok');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SpectorError);
      expect((caught as SpectorError).code).toBe('INVALID_TOOL_INPUT');
    }
  });

  it('exposed picker bindings reject calls with missing or mismatched nonce', async () => {
    const manager = new CdpSessionManager();
    const fakePage = createFakePage('http://localhost:3000');

    await manager.setupPageListeners(fakePage as unknown as Page);

    // Seed one pin so we can verify __spector_clear_queue does not clear it on bad nonce
    manager.pins.add({
      id: 'pin-1',
      status: 'selected',
      role: 'single',
      pinMode: 'element',
      selector: '#hero',
      capturedAt: new Date().toISOString()
    });

    const onPicked = fakePage.exposed.get('__spector_on_element_picked');
    const getSummary = fakePage.exposed.get('__spector_get_queue_summary');
    const clearQueue = fakePage.exposed.get('__spector_clear_queue');

    expect(onPicked).toBeDefined();
    expect(getSummary).toBeDefined();
    expect(clearQueue).toBeDefined();

    // Extract the injected nonce from the init script
    const initScript = fakePage.initScripts[0] ?? '';
    const nonceMatch = initScript.match(/const BRIDGE_NONCE = "([0-9a-f]{32})";/);
    expect(nonceMatch).not.toBeNull();
    const validNonce = nonceMatch![1];

    // Mismatched / missing nonce must be ignored/rejected
    await onPicked!('wrong-nonce', { status: 'selected', selector: '#evil' });
    await onPicked!(undefined, { status: 'selected', selector: '#evil' });
    expect(getSummary!('wrong-nonce')).toBeNull();
    expect(clearQueue!('wrong-nonce')).toEqual({ cleared: 0 });
    expect(manager.pins.getQueueSummary().total).toBe(1);

    // Valid nonce succeeds
    const summary = getSummary!(validNonce) as { total: number };
    expect(summary.total).toBe(1);
    expect(clearQueue!(validNonce)).toEqual({ cleared: 1 });
    expect(manager.pins.getQueueSummary().total).toBe(0);
  });

  it('removes one-shot framenavigated watcher after chrome:// tab navigates to http://', async () => {
    const manager = new CdpSessionManager();
    const fakePage = createFakePage('chrome://newtab/');

    await manager.setupPageListeners(fakePage as unknown as Page);
    expect(fakePage.listenerCount('framenavigated')).toBe(1);

    // Simulate navigation from chrome://newtab/ to http://localhost:3000/
    fakePage.setUrl('http://localhost:3000/');
    fakePage.emit('framenavigated', fakePage.mainFrame());

    // Wait a tick for async setupPageListeners to complete
    await new Promise(resolve => setTimeout(resolve, 10));

    // Only the normal main-frame authoritativeUrls listener should remain (watcher removed)
    expect(fakePage.listenerCount('framenavigated')).toBe(1);
  });
});
