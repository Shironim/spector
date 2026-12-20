import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium, type Browser } from 'playwright-core';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';
import { seedSessionManager } from '../helpers/cdp-session-manager.js';
import { runLayoutForensics } from '../../src/analyzers/layout-forensics.js';
import { runAccessibilityForensics } from '../../src/analyzers/accessibility-forensics.js';
import { registerInteractTool } from '../../src/tools/interact.js';
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.SPECTOR_TEST_CHROME || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] }); });
afterAll(async () => { await browser?.close(); });
test('closed selected target never falls back to the other tab', async () => {
  const context = await browser.newContext(); const a = await context.newPage(); const b = await context.newPage();
  const manager = new CdpSessionManager(); seedSessionManager(manager, { page: a, context });
  await manager.setupPageListeners(a); await a.close();
  await expect(manager.ensurePage()).rejects.toMatchObject({code:'TARGET_CHANGED'});
  expect(b.isClosed()).toBe(false); await manager.disconnect(); await context.close();
});
test('queued breakpoint operation rejects a changed target before emulating it', async () => {
  const context = await browser.newContext(); const a = await context.newPage(); const b = await context.newPage();
  const manager = new CdpSessionManager(); seedSessionManager(manager, { page: a });
  let release!: () => void; const gate = new Promise<void>(r => release = r);
  const first = manager.withBreakpointMetrics(['mobile'], async () => { await gate; });
  await new Promise(r => setTimeout(r, 200));
  const second = manager.withBreakpointMetrics(['desktop'], async () => 'unexpected', a);
  seedSessionManager(manager, { page: b }); release();
  const outcomes = await Promise.allSettled([first, second]);
  expect(outcomes.every(r => r.status === 'rejected' && r.reason.code === 'TARGET_CHANGED')).toBe(true);
  await context.close();
}, 20000);
test('selector captures footer at all breakpoints and restores viewport', async () => {
  const page = await browser.newPage({viewport:{width:1111,height:777}}); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
  await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><div style="height:2000px"></div><button id="footer">Footer CTA</button>');
  const captures = await manager.withBreakpointMetrics(['desktop','tablet','mobile'], async (_, dims) => {
    const buffer = await manager.captureScreenshotBuffer(page, {selector:'#footer'});
    expect(buffer.length).toBeGreaterThan(100); expect(await page.locator('#footer').isVisible()).toBe(true);
    expect((await manager.captureMetadata(page)).viewport.width).toBe(dims.width);
    return dims.width;
  }, page);
  expect(captures).toEqual([1440,768,375]); expect(await page.evaluate(() => innerWidth)).toBe(1111); await page.close();
}, 20000);
test('screen-reader caption reproduction retains real clipped content finding', async () => {
 const page = await browser.newPage(); await page.setContent(`<style>.reader{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}.cut{width:40px;overflow:hidden;white-space:nowrap}</style><span id="caption" class="reader">Caption for screen reader only</span><div id="cut" class="cut">Real content that is cut off</div>`);
 const issues = (await runLayoutForensics(page)).clippingTraps;
 expect(issues.some(i => i.selector === '#caption' && i.issue === 'content-clipped')).toBe(false);
 expect(issues.some(i => i.selector === '#cut' && i.issue === 'content-clipped')).toBe(true); await page.close();
});

test('spector_interact triggers click/scrollTo and URL mismatch prevents mutation', async () => {
  const page = await browser.newPage(); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
  let handler!: Function;
  registerInteractTool({ registerTool: (_name: string, _cfg: unknown, fn: Function) => { handler = fn; } } as any, manager);
  await page.setContent('<button id="toggle">Open</button><output>closed</output><div style="height:2000px"></div><script>document.querySelector("#toggle").addEventListener("click", () => document.querySelector("output").textContent = "open")</script>');
  const clicked = await handler({ action: 'click', selector: '#toggle', wait_after_ms: 0 });
  expect(clicked.isError).not.toBe(true);
  expect(await page.locator('output').textContent()).toBe('open');
  const scrolled = await handler({ action: 'scrollTo', y: 400, wait_after_ms: 0 });
  expect(scrolled.isError).not.toBe(true);
  expect(JSON.parse(scrolled.content[0].text).scrollY).toBeGreaterThanOrEqual(300);
  const blocked = await handler({ action: 'click', selector: '#toggle', expected_url: 'http://unexpected.test', wait_after_ms: 0 });
  expect(blocked.isError).toBe(true);
  expect(JSON.stringify(blocked)).toContain('TARGET_CHANGED');
  await page.close();
});

test('spector_interact click navigation succeeds same-tab and hidden selector fails fast with DOM hints', async () => {
  const page = await browser.newPage(); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
  let handler!: Function;
  registerInteractTool({ registerTool: (_name: string, _cfg: unknown, fn: Function) => { handler = fn; } } as any, manager);
  await page.route('http://nav-interact.test/**', route => {
    const url = route.request().url();
    if (url.endsWith('/next')) {
      return route.fulfill({ contentType: 'text/html', body: '<h1>Next Page</h1>' });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: '<a id="go-next" href="/next">Next</a><div id="submenu" style="display:none"><a id="hidden-link" href="/penjualan">Penjualan</a></div><button id="menu-btn">Penjualan</button>'
    });
  });
  await page.goto('http://nav-interact.test/');

  const startedAt = Date.now();
  const hiddenFail = await handler({ action: 'click', selector: '#hidden-link', wait_for_selector_timeout_ms: 300, wait_after_ms: 0 });
  expect(Date.now() - startedAt).toBeLessThan(2000);
  expect(hiddenFail.isError).toBe(true);
  const failBody = JSON.parse(hiddenFail.content[0].text);
  expect(failBody.data.code).toBe('ELEMENT_NOT_READY');
  expect(failBody.data.matchedInDom).toBe(1);
  expect(failBody.data.visible).toBe(false);
  expect(failBody.data.hiddenByAncestor).toBe('#submenu');

  const navRes = await handler({ action: 'click', selector: '#go-next', wait_after_ms: 100 });
  expect(navRes.isError).not.toBe(true);
  const navBody = JSON.parse(navRes.content[0].text);
  expect(navBody.status).toBe('ok');
  expect(navBody.navigated).toBe(true);
  expect(navBody.previousUrl).toBe('http://nav-interact.test/');
  expect(navBody.currentUrl).toBe('http://nav-interact.test/next');
  await page.close();
}, 15000);

test('metadata redacts credentials, query values and fragment but keeps target identity', async () => {
 const page = await browser.newPage(); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
 await page.route('http://fixture.test/**', route => route.fulfill({body:'<div>Fixture</div>'}));
 await page.goto('http://fixture.test/path?token=secret&view=mobile#private');
 const meta = await manager.captureMetadata(page);
 expect(meta.url).not.toContain('secret'); expect(meta.url).not.toContain('private');
 expect(meta.targetId).toBe(manager.targetId(page));
 expect(() => manager.assertTarget(page, 'http://fixture.test/path?token=secret&view=desktop#private')).toThrow();
 await page.close();
});

test('reattach preserves selection and explicit selection recovers after target closes', async () => {
 const context = await browser.newContext(); const a = await context.newPage(); const b = await context.newPage();
 const manager = new CdpSessionManager(); seedSessionManager(manager, { browser, context, page: a });
 await manager.attach('http://localhost:9222', true, false);
 expect(await manager.ensurePage()).toBe(a);
 await a.close(); await expect(manager.attach('http://localhost:9222', true, false)).rejects.toMatchObject({code:'TARGET_CHANGED'});
 await manager.selectTab({index:0}); expect(await manager.ensurePage()).toBe(b);
 seedSessionManager(manager, { browser: null }); await manager.disconnect(); await context.close();
});

test('navigation during breakpoint run is rejected and old scroll is not restored', async () => {
 const page = await browser.newPage(); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
 await page.setContent('<div style="height:3000px">Old</div>'); await page.evaluate(() => scrollTo(0, 400));
 await expect(manager.withBreakpointMetrics(['mobile'], async () => { await page.goto('data:text/html,<div>New</div>'); }, page)).rejects.toMatchObject({code:'TARGET_CHANGED'});
 expect(await page.evaluate(() => scrollY)).toBe(0); await page.close();
}, 15000);

test('same-URL reload invalidates capture and does not restore old scroll', async () => {
 const page = await browser.newPage(); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
 await page.route('http://reload.test/**', route => route.fulfill({body:'<div style="height:3000px">Reload</div>'}));
 await page.goto('http://reload.test/'); await page.evaluate(() => scrollTo(0, 400));
 await expect(manager.withBreakpointMetrics(['mobile'], async () => { await page.reload(); await page.evaluate(() => scrollTo(0, 120)); }, page)).rejects.toMatchObject({code:'TARGET_CHANGED'});
 expect(await page.evaluate(() => scrollY)).toBe(120); await page.close();
}, 15000);

test('operation context cannot silently follow another selected page', async () => {
 const context = await browser.newContext(); const a = await context.newPage(); const b = await context.newPage();
 const manager = new CdpSessionManager(); seedSessionManager(manager, { page: a });
 await expect(manager.runBrowserOperation(async () => { seedSessionManager(manager, { page: b }); await manager.ensurePage(); })).rejects.toMatchObject({code:'TARGET_CHANGED'});
 await context.close();
});

test('page and full-page PNG widths match the emulated breakpoint', async () => {
 const page = await browser.newPage({viewport:{width:1111,height:777}}); const manager = new CdpSessionManager(); seedSessionManager(manager, { page });
 await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><div style="height:2300px">Tall page</div>');
 for (const fullPage of [false, true]) {
   await manager.withBreakpointMetrics(['mobile','desktop'], async (_, dims) => {
     const buffer = await manager.captureScreenshotBuffer(page, { fullPage });
     expect(buffer.readUInt32BE(16)).toBe(dims.width);
     expect(await page.evaluate(() => innerWidth)).toBe(dims.width);
   }, page);
 }
 await page.close();
}, 15000);

test('interact accepts CSS attributes alongside explicit CSS and Tailwind classes', async () => {
  const page = await browser.newPage();
  try {
    const manager = new CdpSessionManager();
    seedSessionManager(manager, { page });
    let handler!: (args: { action: 'click'; selector: string; waitAfterMs: number; timeout: number }) => Promise<{ isError?: boolean }>;
    registerInteractTool({ registerTool: (_name: string, _cfg: unknown, fn: typeof handler) => { handler = fn; } } as Parameters<typeof registerInteractTool>[0], manager);
    await page.setContent('<button class="card w-[200px]" data-url="/foo.bar" data-label="].hover:bg" data-state>Card</button>');
    for (const selector of ['css=.card[data-url="/foo.bar"]', '.card', '.w-[200px]', '.card[data-state]', '.card[data-url="/foo.bar"]', '.card[data-label="].hover:bg"]']) {
      const result = await handler({ action: 'click', selector, waitAfterMs: 0, timeout: 500 });
      expect(result.isError).not.toBe(true);
    }
  } finally {
    await page.close();
  }
});

test('audit recognizes native button names and prefers aria-labelledby over aria-label', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <span id="primary">Primary name</span>
      <input id="image" type="image" alt="Search">
      <input id="submit" type="submit" value="Save changes">
      <input id="default-submit" type="submit">
      <input id="unnamed" type="image" style="width:48px;height:48px">
      <input id="aria" type="image" alt="Fallback" aria-label="Secondary name" aria-labelledby="primary">
    `);
    expect(await page.getByRole('button', { name: 'Search', exact: true }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Save changes', exact: true }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Primary name', exact: true }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Secondary name', exact: true }).count()).toBe(0);
    const audit = await runAccessibilityForensics(page);
    expect(audit?.missingNames.map(item => item.selector)).toEqual(['#unnamed']);
  } finally {
    await page.close();
  }
});
