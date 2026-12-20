import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  computePinVerificationDiff,
  summarizeCascadeOverrides
} from '../../src/analyzers/pin-forensics.js';
import { PinStore } from '../../src/browser/pin-store.js';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';
import { seedSessionManager } from '../helpers/cdp-session-manager.js';
import { createSpectorServer } from '../../src/index.js';
import type { PickedElementInfo } from '../../src/types.js';

describe('Phase 2: Auto-Forensics on Pin & Before/After Pin Verification', () => {
  test('summarizeCascadeOverrides returns undefined when no rules are overridden and extracts only overridden properties', () => {
    const clean = summarizeCascadeOverrides({
      selector: '.btn',
      properties: {
        padding: { winningValue: '12px', winningSource: '.btn', resolution: 'ranked', overridden: [] }
      }
    });
    expect(clean).toBeUndefined();

    const overridden = summarizeCascadeOverrides({
      selector: '.btn',
      properties: {
        padding: { winningValue: '12px', winningSource: '.btn', resolution: 'ranked', overridden: [] },
        color: {
          winningValue: 'blue',
          winningSource: '.btn-override',
          resolution: 'ranked',
          important: true,
          overridden: [
            { value: 'red', source: '.btn', reason: 'overridden by !important' }
          ]
        }
      }
    });
    expect(overridden).toEqual({
      color: {
        winningValue: 'blue',
        winningSource: '.btn-override',
        overriddenCount: 1,
        topOverridden: { value: 'red', source: '.btn', reason: 'overridden by !important' }
      }
    });
  });

  test('computePinVerificationDiff computes exact rect, style, and forensics deltas', () => {
    const beforePin: PickedElementInfo = {
      id: 'pin-1',
      status: 'selected',
      role: 'single',
      pinMode: 'element',
      selector: '#cta-btn',
      note: 'increase padding and fix overflow',
      rect: { x: 10, y: 20, width: 120, height: 40 },
      computedStyles: { padding: '8px', color: 'rgb(0, 0, 0)' },
      forensics: {
        layoutIssues: [
          { kind: 'horizontal-overflow', detail: 'Element extends 24px past viewport right edge.' }
        ]
      }
    };

    const unchanged = computePinVerificationDiff(beforePin, {
      rect: { x: 10, y: 20, width: 120, height: 40 },
      computedStyles: { padding: '8px', color: 'rgb(0, 0, 0)' },
      forensics: beforePin.forensics
    });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.styleChanges).toEqual({});
    expect(unchanged.forensicsDelta?.resolvedIssues).toEqual([]);
    expect(unchanged.forensicsDelta?.remainingIssues).toHaveLength(1);

    const fixed = computePinVerificationDiff(beforePin, {
      rect: { x: 10, y: 20, width: 144, height: 48 },
      computedStyles: { padding: '16px', color: 'rgb(0, 0, 0)' },
      forensics: undefined
    });
    expect(fixed.changed).toBe(true);
    expect(fixed.note).toBe('increase padding and fix overflow');
    expect(fixed.rectDelta?.widthDiff).toBe(24);
    expect(fixed.rectDelta?.heightDiff).toBe(8);
    expect(fixed.styleChanges).toEqual({
      padding: { before: '8px', after: '16px' }
    });
    expect(fixed.forensicsDelta?.resolvedIssues).toEqual([
      'horizontal-overflow: Element extends 24px past viewport right edge.'
    ]);
    expect(fixed.forensicsDelta?.remainingIssues).toEqual([]);
    expect(fixed.forensicsDelta?.newIssues).toEqual([]);
  });

  test('PinStore.findForVerify prioritizes target > single > latest and skips region pins', () => {
    const store = new PinStore();
    store.add({ status: 'selected', role: 'pin', pinMode: 'region', selector: 'body', rect: { x: 0, y: 0, width: 100, height: 50 } });
    expect(store.findForVerify()).toBeUndefined();

    store.add({ id: 'pin-ref', status: 'selected', role: 'reference', pinMode: 'element', selector: '.ref' });
    store.add({ id: 'pin-target', status: 'selected', role: 'target', pinMode: 'element', selector: '.target' });
    expect(store.findForVerify()?.id).toBe('pin-target');
    expect(store.findForVerify('pin-ref')?.id).toBe('pin-ref');
    expect(store.findForVerify('missing')).toBeUndefined();
  });

  test('spector_picker action:"verify" works over InMemoryTransport MCP protocol and handles element_not_found', async () => {
    const manager = new CdpSessionManager();
    manager.addPin({
      id: 'pin-42',
      status: 'selected',
      role: 'single',
      pinMode: 'element',
      selector: '#hero-cta',
      note: 'make button wider',
      rect: { x: 0, y: 0, width: 100, height: 40 },
      computedStyles: { width: '100px', padding: '8px' }
    });

    let elementExists = true;
    const fakePage = {
      url: () => 'http://localhost:3000/',
      isClosed: () => false,
      on: () => {},
      off: () => {},
      context: () => ({
        newCDPSession: async () => ({
          send: async () => ({}),
          detach: async () => {}
        })
      }),
      evaluate: async (script: unknown) => {
        if (typeof script === 'string' && script.includes('extractDesignBlueprint')) {
          return elementExists
            ? { rect: { x: 0, y: 0, width: 160, height: 40 }, computedStyles: { width: '160px', padding: '12px' } }
            : null;
        }
        return [];
      }
    } as any;

    seedSessionManager(manager, { page: fakePage });
    manager.ensurePage = async () => fakePage;

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'verify-protocol-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.callTool({
        name: 'spector_picker',
        arguments: { action: 'verify', pin_id: 'pin-42', include_screenshot: false }
      });
      expect(res.isError).not.toBe(true);
      const report = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      expect(report.status).toBe('verified');
      expect(report.changed).toBe(true);
      expect(report.rectDelta.widthDiff).toBe(60);
      expect(report.styleChanges.padding).toEqual({ before: '8px', after: '12px' });

      elementExists = false;
      const missingRes = await client.callTool({
        name: 'spector_picker',
        arguments: { action: 'verify', include_screenshot: false }
      });
      const missingReport = JSON.parse((missingRes.content as Array<{ text: string }>)[0].text);
      expect(missingReport.status).toBe('element_not_found');
      expect(missingReport.selector).toBe('#hero-cta');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('PinStore tracks cross-tab queue summary, preserves single pin on append, and archives baseline on consume', () => {
    const store = new PinStore();
    store.add({
      id: 'p-tab-a',
      role: 'single',
      pinMode: 'element',
      selector: '#header',
      targetId: 'tab-a',
      tabUrl: 'http://localhost:3000/a',
      status: 'selected'
    });

    expect(store.getQueueSummary('tab-b')).toEqual({
      total: 1,
      currentTab: 0,
      otherTabs: 1,
      maxPins: 10
    });

    // Appending with role 'pin' from Tab B preserves the prior 'single' pin from Tab A.
    store.add({
      id: 'p-tab-b',
      role: 'pin',
      pinMode: 'element',
      selector: '#footer',
      targetId: 'tab-b',
      tabUrl: 'http://localhost:3000/b',
      status: 'selected'
    });

    expect(store.getQueueSummary('tab-b')).toEqual({
      total: 2,
      currentTab: 1,
      otherTabs: 1,
      maxPins: 10
    });

    const delivered = store.getPins(false, false);
    expect(delivered?.pins.map(p => p.id)).toEqual(['p-tab-a', 'p-tab-b']);

    // Consuming empties active queue but archives into verificationBaseline.
    store.consume(delivered!.pins);
    expect(store.isEmpty()).toBe(true);
    expect(store.getQueueSummary('tab-b').total).toBe(0);
    expect(store.listForVerify().map(p => p.id)).toEqual(['p-tab-a', 'p-tab-b']);
    expect(store.findForVerify('p-tab-a')?.targetId).toBe('tab-a');

    // Overlay clear (includeBaseline: false) preserves verificationBaseline; tool clear removes both.
    expect(store.clear({ includeBaseline: false })).toBe(0);
    expect(store.listForVerify().length).toBe(2);
    store.clear({ includeBaseline: true });
    expect(store.listForVerify().length).toBe(0);
  });

  test('PinStore omits screenshotBase64 from verificationBaseline and enforces queue screenshot byte cap', () => {
    const store = new PinStore();
    const bigShot = 'a'.repeat(5 * 1024 * 1024);
    store.add({
      id: 'p1',
      role: 'reference',
      pinMode: 'element',
      tag: 'div',
      selector: '#a',
      screenshotBase64: bigShot,
    });
    store.add({
      id: 'p2',
      role: 'target',
      pinMode: 'element',
      tag: 'div',
      selector: '#b',
      screenshotBase64: bigShot,
    });
    store.add({
      id: 'p3',
      role: 'item',
      pinMode: 'element',
      tag: 'div',
      selector: '#c',
      screenshotBase64: bigShot,
    });

    const delivered = store.getPins(true, true);
    expect(delivered?.pins.length).toBe(3);
    // Oldest screenshot should have been evicted to stay within 12 MB cap.
    expect(delivered?.pins.find(p => p.id === 'p1')?.screenshotBase64).toBeUndefined();
    expect(delivered?.pins.find(p => p.id === 'p2')?.screenshotBase64).toBeDefined();
    expect(delivered?.pins.find(p => p.id === 'p3')?.screenshotBase64).toBeDefined();

    // Archived baseline must never retain screenshotBase64.
    const baseline = store.listForVerify();
    expect(baseline.every(p => p.screenshotBase64 === undefined)).toBe(true);
  });

  test('OVERLAY_ENGINE_SCRIPT exposes v6 cross-tab queue bridge and Add & Send promotion', async () => {
    const { OVERLAY_ENGINE_SCRIPT, OVERLAY_VERSION } = await import('../../src/browser/overlay-script.js');
    expect(OVERLAY_ENGINE_SCRIPT).toContain(`window.__spectorOverlay.__version === ${OVERLAY_VERSION}`);
    expect(OVERLAY_ENGINE_SCRIPT).toContain(`__version: ${OVERLAY_VERSION}`);
    expect(OVERLAY_ENGINE_SCRIPT).toContain('__spector_get_queue_summary');
    expect(OVERLAY_ENGINE_SCRIPT).toContain('__spector_clear_queue');
    expect(OVERLAY_ENGINE_SCRIPT).toContain('Add & Send');
  });

  test('spector_picker get auto-clears active queue and verifyAll audits across tabs including tab_closed', async () => {
    const manager = new CdpSessionManager();
    let tabBClosed = false;

    const makeFakePage = (url: string, width: number, isClosedFn: () => boolean) => ({
      isClosed: isClosedFn,
      url: () => url,
      on: () => {},
      off: () => {},
      evaluate: async () => ({
        rect: { x: 0, y: 0, width, height: 48 },
        computedStyles: { padding: '12px' }
      }),
      context: () => ({
        newCDPSession: async () => ({
          send: async () => ({ root: { nodeId: 1 }, nodeId: 0 }),
          detach: async () => {}
        })
      })
    });

    const pageA = makeFakePage('http://localhost:3000/page-a', 240, () => false);
    const pageB = makeFakePage('http://localhost:3000/page-b', 320, () => tabBClosed);

    (manager as any).page = pageA;
    (manager as any).context = { pages: () => [pageA, pageB] };
    (manager as any).isAttached = () => true;
    const targetIdA = manager.targetId(pageA as any);
    const targetIdB = manager.targetId(pageB as any);

    manager.pins.add({
      id: 'pin-a',
      role: 'pin',
      pinMode: 'element',
      selector: '#card-a',
      targetId: targetIdA,
      tabUrl: 'http://localhost:3000/page-a',
      tabTitle: 'Page A',
      status: 'selected',
      rect: { x: 0, y: 0, width: 200, height: 48 },
      computedStyles: { padding: '8px' }
    });
    manager.pins.add({
      id: 'pin-b',
      role: 'pin',
      pinMode: 'element',
      selector: '#card-b',
      targetId: targetIdB,
      tabUrl: 'http://localhost:3000/page-b',
      tabTitle: 'Page B',
      status: 'selected',
      rect: { x: 0, y: 0, width: 300, height: 48 },
      computedStyles: { padding: '8px' }
    });

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Default get auto-clears active queue and archives baseline.
      const getRes = await client.callTool({
        name: 'spector_picker',
        arguments: { action: 'get', include_screenshot: false }
      });
      expect(getRes.isError).not.toBe(true);
      const getPayload = JSON.parse((getRes.content as Array<{ text: string }>)[0].text);
      expect(getPayload.mode).toBe('multi-pin');
      expect(getPayload.count).toBe(2);
      expect(manager.pins.isEmpty()).toBe(true);

      // verifyAll audits both tabs from verificationBaseline even after active queue is empty.
      const verifyAllRes = await client.callTool({
        name: 'spector_picker',
        arguments: { action: 'verify', verify_all: true, include_screenshot: false }
      });
      expect(verifyAllRes.isError).not.toBe(true);
      const batch = JSON.parse((verifyAllRes.content as Array<{ text: string }>)[0].text);
      expect(batch.status).toBe('verified_batch');
      expect(batch.count).toBe(2);
      expect(batch.results[0].status).toBe('verified');
      expect(batch.results[0].tabUrl).toBe('http://localhost:3000/page-a');
      expect(batch.results[0].rectDelta.widthDiff).toBe(40);
      expect(batch.results[1].status).toBe('verified');
      expect(batch.results[1].tabUrl).toBe('http://localhost:3000/page-b');
      expect(batch.results[1].rectDelta.widthDiff).toBe(20);

      // Closing Tab B reports tab_closed for pin-b without aborting pin-a.
      tabBClosed = true;
      const partialRes = await client.callTool({
        name: 'spector_picker',
        arguments: { action: 'verify', verify_all: true, include_screenshot: false }
      });
      const partialBatch = JSON.parse((partialRes.content as Array<{ text: string }>)[0].text);
      expect(partialBatch.results[0].status).toBe('verified');
      expect(partialBatch.results[1].status).toBe('tab_closed');
      expect(partialBatch.results[1].changed).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
