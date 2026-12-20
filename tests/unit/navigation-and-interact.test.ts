import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSpectorServer } from '../../src/index.js';
import { CdpSessionManager, validateNavigationUrl } from '../../src/browser/cdp-session.js';
import { SpectorError } from '../../src/utils/mcp-response.js';
import { escapeTailwindSelector } from '../../src/utils/selector.js';

describe('Wave 3 Read-Safe Navigation & Minimal Interaction', () => {
  test('validateNavigationUrl allows local dev hosts, relative paths, and public http/https URLs while blocking dangerous protocols, metadata SSRF hosts, and non-allowlisted origins when SPECTOR_ALLOWED_ORIGINS is set', () => {
    expect(validateNavigationUrl('http://localhost:3001/admin/product')).toBe('http://localhost:3001/admin/product');
    expect(validateNavigationUrl('http://127.0.0.1:8080/health')).toBe('http://127.0.0.1:8080/health');
    expect(validateNavigationUrl('https://pos.test/orders')).toBe('https://pos.test/orders');
    expect(validateNavigationUrl('/admin/product?page=2', 'http://localhost:3001/admin')).toBe('http://localhost:3001/admin/product?page=2');
    expect(validateNavigationUrl('https://staging.example.com/orders', 'https://staging.example.com/dashboard')).toBe('https://staging.example.com/orders');
    expect(validateNavigationUrl('https://ende.digital/', 'http://localhost:3001/admin')).toBe('https://ende.digital/');

    // Optional SPECTOR_ALLOWED_ORIGINS allowlist enforcement
    expect(validateNavigationUrl('https://ende.digital/work', 'http://localhost:3001/admin', 'https://ende.digital,https://staging.example.com')).toBe('https://ende.digital/work');
    expect(() => validateNavigationUrl('https://evil.example.com/', 'http://localhost:3001/admin', 'https://ende.digital')).toThrow(/blocked/i);

    // Mandatory SSRF / cloud metadata host blocklist
    expect(() => validateNavigationUrl('http://169.254.169.254/latest/meta-data/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://metadata.google.internal/computeMetadata/v1/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://[fd00:ec2::254]/latest/meta-data/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://metadata.google.internal./', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://metadata.goog./', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://metadata.azure.com/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://0.0.0.0/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://[::ffff:0.0.0.0]/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://169.254.1.1/', 'http://localhost:3001/admin')).toThrow(/blocked/i);
    expect(() => validateNavigationUrl('http://[fe80::1]/', 'http://localhost:3001/admin')).toThrow(/blocked/i);

    // Dangerous protocols
    expect(() => validateNavigationUrl('javascript:alert(1)', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('file:///etc/passwd', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('chrome://settings', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('chrome-extension://abcdef/popup.html', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('data:text/html,<h1>x</h1>', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('about:blank', 'http://localhost:3001/admin')).toThrow(/not allowed/i);
    expect(() => validateNavigationUrl('   ', 'http://localhost:3001/admin')).toThrow(/required/i);
  });

  test('spector_tabs supports action:"navigate" and action:"reload" over MCP with origin enforcement', async () => {
    const manager = new CdpSessionManager();
    let currentUrl = 'http://localhost:3001/admin';
    const actions: string[] = [];

    const fakePage = {
      isClosed: () => false,
      url: () => currentUrl,
      title: async () => 'POS Admin',
      viewportSize: () => ({ width: 1440, height: 900 }),
      goto: async (url: string) => {
        actions.push(`goto:${url}`);
        currentUrl = url;
      },
      reload: async () => {
        actions.push('reload');
      },
      on: () => {},
      off: () => {}
    } as any;

    (manager as any).page = fakePage;
    manager.ensurePage = async () => fakePage;
    manager.pageUrl = () => currentUrl;
    (manager as any).setupPageListeners = async () => {};
    (manager as any).resolvePageInfo = async () => ({ title: 'POS Admin', url: currentUrl });

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wave3-tabs-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const navRes = await client.callTool({
        name: 'spector_tabs',
        arguments: { action: 'navigate', url: '/admin/product', wait_until: 'networkidle' }
      });
      expect(navRes.isError).not.toBe(true);
      const navBody = JSON.parse((navRes.content as Array<{ text: string }>)[0].text);
      expect(navBody.status).toBe('navigated');
      expect(navBody.activeTab.url).toBe('http://localhost:3001/admin/product');

      const reloadRes = await client.callTool({
        name: 'spector_tabs',
        arguments: { action: 'reload' }
      });
      expect(reloadRes.isError).not.toBe(true);
      expect(JSON.parse((reloadRes.content as Array<{ text: string }>)[0].text).status).toBe('reloaded');

      const externalRes = await client.callTool({
        name: 'spector_tabs',
        arguments: { action: 'navigate', url: 'https://external.example/landing' }
      });
      expect(externalRes.isError).not.toBe(true);
      expect(JSON.parse((externalRes.content as Array<{ text: string }>)[0].text).activeTab.url).toBe('https://external.example/landing');

      const deniedRes = await client.callTool({
        name: 'spector_tabs',
        arguments: { action: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' }
      });
      expect(deniedRes.isError).toBe(true);
      expect((deniedRes.content as Array<{ text: string }>)[0].text).toContain('NAVIGATION_DENIED');

      expect(actions).toEqual(['goto:http://localhost:3001/admin/product', 'reload', 'goto:https://external.example/landing']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('spector_interact handles click, hover, scrollTo, expectedUrl guard, and input validation over MCP', async () => {
    const manager = new CdpSessionManager();
    const calls: string[] = [];
    let scrollY = 0;

    const fakePage = {
      isClosed: () => false,
      url: () => 'http://localhost:3001/admin',
      locator: (sel: string) => ({
        first: () => ({
          click: async () => { calls.push(`click:${sel}`); },
          hover: async () => { calls.push(`hover:${sel}`); }
        })
      }),
      evaluate: async (_fn: Function, arg?: unknown) => {
        if (typeof arg === 'number') {
          scrollY = arg;
          calls.push(`scrollY:${arg}`);
          return undefined;
        }
        if (typeof arg === 'string') {
          calls.push(`scrollIntoView:${arg}`);
          return arg !== '#missing';
        }
        return { scrollY, activeElementTag: 'button' };
      }
    } as any;

    (manager as any).page = fakePage;
    manager.ensurePage = async () => fakePage;
    manager.pageUrl = () => 'http://localhost:3001/admin';
    manager.assertTarget = (_page, expectedUrl) => {
      if (expectedUrl !== 'http://localhost:3001/admin') {
        throw new SpectorError('TARGET_CHANGED', 'URL mismatch');
      }
    };
    manager.runBrowserOperation = (async (fn: () => Promise<unknown>) => fn()) as any;

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wave3-interact-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const clickRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'click', selector: '.w-[200px]', wait_after_ms: 0 }
      });
      expect(clickRes.isError).not.toBe(true);
      expect(JSON.parse((clickRes.content as Array<{ text: string }>)[0].text).status).toBe('ok');

      const hoverRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'hover', selector: '#menu-trigger', wait_after_ms: 0 }
      });
      expect(hoverRes.isError).not.toBe(true);

      const scrollRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'scrollTo', y: 420, wait_after_ms: 0 }
      });
      expect(scrollRes.isError).not.toBe(true);
      expect(JSON.parse((scrollRes.content as Array<{ text: string }>)[0].text).scrollY).toBe(420);

      const missingTargetRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'scrollTo', selector: '#missing', wait_after_ms: 0 }
      });
      expect(missingTargetRes.isError).toBe(true);
      expect((missingTargetRes.content as Array<{ text: string }>)[0].text).toContain('ELEMENT_NOT_READY');

      const wrongUrlRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'click', selector: '#btn', expected_url: 'http://localhost:3001/other', wait_after_ms: 0 }
      });
      expect(wrongUrlRes.isError).toBe(true);
      expect((wrongUrlRes.content as Array<{ text: string }>)[0].text).toContain('TARGET_CHANGED');

      const invalidRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'click' }
      });
      expect(invalidRes.isError).toBe(true);
      expect((invalidRes.content as Array<{ text: string }>)[0].text).toContain('INVALID_TOOL_INPUT');

      expect(calls).toEqual([
        'click:.w-\\[200px\\]',
        'hover:#menu-trigger',
        'scrollY:420',
        'scrollIntoView:#missing'
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('spector_interact allows same-tab click navigation, preserves Playwright engines, and returns DOM diagnostics on missing/hidden selectors', async () => {
    expect(escapeTailwindSelector('text="v1.0"')).toBe('text="v1.0"');
    expect(escapeTailwindSelector('role=button[name="Save.Now"]')).toBe('role=button[name="Save.Now"]');

    const manager = new CdpSessionManager();
    let currentUrl = 'http://localhost:3001/dashboard';
    let currentDocId = 'document-1';
    let clickShouldTimeout = false;

    const fakePage = {
      isClosed: () => false,
      url: () => currentUrl,
      locator: () => ({
        first: () => ({
          waitFor: async () => {
            if (clickShouldTimeout) throw new Error('Timeout 2000ms exceeded');
          },
          click: async () => {
            currentUrl = 'http://localhost:3001/services?tabs=siap-diambil';
            currentDocId = 'document-2';
          },
          hover: async () => {}
        })
      }),
      evaluate: async (fnOrExpr: Function | string) => {
        if (typeof fnOrExpr === 'string' && fnOrExpr.includes('matchedInDom')) {
          return {
            matchedInDom: 1,
            visible: false,
            hiddenByAncestor: '#sidebar-submenu',
            candidates: [{ selector: '#nav-penjualan-toggle', tag: 'button', text: 'Penjualan' }]
          };
        }
        return { scrollY: 0, activeElementTag: 'a' };
      }
    } as any;

    (manager as any).page = fakePage;
    manager.ensurePage = async () => fakePage;
    manager.pageUrl = () => currentUrl;
    manager.documentId = () => currentDocId;
    manager.resolvePageInfo = async () => ({ targetId: 'target-1', type: 'page', title: 'Services', url: currentUrl });
    manager.assertTarget = (_page, expectedUrl) => {
      if (expectedUrl !== currentUrl) {
        throw new SpectorError('TARGET_CHANGED', 'URL mismatch');
      }
    };
    manager.runBrowserOperation = (async (fn: () => Promise<unknown>, allowNavigation = false) => {
      const prev = currentUrl;
      const res = await fn();
      if (!allowNavigation && currentUrl !== prev) {
        throw new SpectorError('TARGET_CHANGED', 'Navigation blocked');
      }
      return res;
    }) as any;

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wave3-nav-click-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const navClickRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'click', selector: 'a[href="/services"]', wait_after_ms: 0 }
      });
      expect(navClickRes.isError).not.toBe(true);
      const navBody = JSON.parse((navClickRes.content as Array<{ text: string }>)[0].text);
      expect(navBody.status).toBe('ok');
      expect(navBody.navigated).toBe(true);
      expect(navBody.previousUrl).toBe('http://localhost:3001/dashboard');
      expect(navBody.currentUrl).toBe('http://localhost:3001/services?tabs=siap-diambil');
      expect(navBody.documentId).toBe('document-2');

      clickShouldTimeout = true;
      const hiddenRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'click', selector: 'a[href$="/penjualan"]', wait_after_ms: 0 }
      });
      expect(hiddenRes.isError).toBe(true);
      const hiddenBody = JSON.parse((hiddenRes.content as Array<{ text: string }>)[0].text);
      expect(hiddenBody.data.code).toBe('ELEMENT_NOT_READY');
      expect(hiddenBody.data.matchedInDom).toBe(1);
      expect(hiddenBody.data.visible).toBe(false);
      expect(hiddenBody.data.hiddenByAncestor).toBe('#sidebar-submenu');
      expect(hiddenBody.data.candidates[0].selector).toBe('#nav-penjualan-toggle');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('spector_interact supports fill, press (selector and global), and reports scrolled on scrollTo', async () => {
    const manager = new CdpSessionManager();
    const events: string[] = [];
    let currentScrollY = 0;

    const fakePage = {
      isClosed: () => false,
      url: () => 'https://staging.example.com/login',
      viewportSize: () => ({ width: 1440, height: 900 }),
      keyboard: {
        press: async (key: string) => {
          events.push(`keyboard.press:${key}`);
        }
      },
      locator: (selector: string) => ({
        first: () => ({
          waitFor: async () => {
            events.push(`waitFor:${selector}`);
          },
          fill: async (val: string) => {
            events.push(`fill:${selector}=${val.length}`);
          },
          press: async (key: string) => {
            events.push(`locator.press:${selector}:${key}`);
          }
        })
      }),
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (typeof arg === 'number') {
          if (arg > 0) currentScrollY = arg;
          return undefined;
        }
        if (typeof _fn === 'function' && String(_fn).includes('activeElementTag')) {
          return { scrollY: currentScrollY, activeElementTag: 'input' };
        }
        return currentScrollY;
      }
    };

    (manager as any).ensurePage = async () => fakePage;
    (manager as any).assertTarget = () => {};
    (manager as any).documentId = () => 'document-1';
    (manager as any).runBrowserOperation = async (fn: () => Promise<unknown>) => await fn();

    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'interact-fill-press-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const fillRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'fill', selector: 'input[type="email"]', value: 'dimas@kmcomp.com', wait_after_ms: 0 }
      });
      expect(fillRes.isError).not.toBe(true);
      expect(JSON.parse((fillRes.content as Array<{ text: string }>)[0].text).action).toBe('fill');

      const missingValRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'fill', selector: 'input[type="email"]' }
      });
      expect(missingValRes.isError).toBe(true);

      const pressSelRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'press', selector: 'input[type="password"]', key: 'Enter', wait_after_ms: 0 }
      });
      expect(pressSelRes.isError).not.toBe(true);
      expect(JSON.parse((pressSelRes.content as Array<{ text: string }>)[0].text).key).toBe('Enter');

      const pressGlobalRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'press', key: 'Escape', wait_after_ms: 0 }
      });
      expect(pressGlobalRes.isError).not.toBe(true);

      const missingKeyRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'press' }
      });
      expect(missingKeyRes.isError).toBe(true);

      const scrollMovedRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'scrollTo', y: 400, wait_after_ms: 0 }
      });
      expect(JSON.parse((scrollMovedRes.content as Array<{ text: string }>)[0].text).scrolled).toBe(true);

      const scrollNoOpRes = await client.callTool({
        name: 'spector_interact',
        arguments: { action: 'scrollTo', y: 0, wait_after_ms: 0 }
      });
      expect(JSON.parse((scrollNoOpRes.content as Array<{ text: string }>)[0].text).scrolled).toBe(false);

      expect(events).toEqual([
        'waitFor:input[type="email"]',
        'fill:input[type="email"]=16',
        'waitFor:input[type="password"]',
        'locator.press:input[type="password"]:Enter',
        'keyboard.press:Escape'
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
