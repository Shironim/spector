import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CDPSession, Page } from 'playwright-core';
import { validateNavigationUrl } from '../../src/browser/tab-navigator.js';
import { registerInspectTools } from '../../src/tools/inspect.js';
import { registerDiagnoseTool } from '../../src/tools/diagnose.js';
import { withCdpSession } from '../../src/utils/cdp.js';
import { SpectorError } from '../../src/utils/mcp-response.js';
import { handleSpectorUpdate } from '../../src/cli/update.js';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';

describe('security and timeout audit regressions', () => {
  it('blocks IPv4-mapped IPv6 cloud metadata hosts in validateNavigationUrl', () => {
    const blockedUrls = [
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[::ffff:169.254.170.2]/v2/credentials',
      'http://[::ffff:100.100.100.200]/latest/meta-data/'
    ];

    for (const url of blockedUrls) {
      let thrown: unknown;
      try {
        validateNavigationUrl(url);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SpectorError);
      expect((thrown as SpectorError).code).toBe('NAVIGATION_DENIED');
    }

    // Non-metadata IPv4-mapped IPv6 host should remain allowed when no SPECTOR_ALLOWED_ORIGINS restricts it
    expect(validateNavigationUrl('http://[::ffff:127.0.0.1]:3000/app')).toContain('3000/app');
  });

  it('forwards args.timeoutMs from spector_capture_screenshot to runBrowserOperation', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const fakeServer = {
      registerTool: (name: string, _meta: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
      }
    } as unknown as McpServer;

    const observed: Array<{ allowNavigation?: boolean; timeoutMs?: number }> = [];
    const fakePage = { isClosed: () => false, url: () => 'http://localhost:3000' } as unknown as Page;
    const fakeManager = {
      ensurePage: async () => fakePage,
      pageUrl: () => 'http://localhost:3000',
      assertTarget: () => {},
      withEmulatedMedia: async (_media: unknown, runner: () => Promise<unknown>) => runner(),
      captureScreenshotBuffer: async () => Buffer.from('png'),
      captureMetadata: async () => ({
        targetId: 't-1',
        documentId: 'd-1',
        url: 'http://localhost:3000',
        viewport: { width: 1280, height: 720 },
        capturedAt: new Date().toISOString()
      }),
      runBrowserOperation: async <T>(op: () => Promise<T>, allowNavigation?: boolean, timeoutMs?: number) => {
        observed.push({ allowNavigation, timeoutMs });
        return op();
      }
    } as unknown as CdpSessionManager;

    registerInspectTools(fakeServer, fakeManager);
    const handler = handlers.get('spector_capture_screenshot');
    expect(handler).toBeDefined();

    await handler!({ timeout_ms: 90000 });
    expect(observed).toEqual([{ allowNavigation: false, timeoutMs: 90000 }]);
  });

  it('enforces deadline on newCDPSession in withCdpSession and detaches late sessions', async () => {
    let resolveSession!: (session: CDPSession) => void;
    let detached = false;
    const fakeSession = {
      detach: async () => {
        detached = true;
      }
    } as unknown as CDPSession;

    const fakePage = {
      context: () => ({
        newCDPSession: () => new Promise<CDPSession>(resolve => {
          resolveSession = resolve;
        })
      })
    } as unknown as Page;

    let thrown: unknown;
    try {
      await withCdpSession(fakePage, 25, 'test_cdp_attach', async () => 'ok');
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpectorError);
    expect((thrown as SpectorError).code).toBe('OPERATION_TIMEOUT');

    // Simulate late resolution after timeout and verify detach is called
    resolveSession(fakeSession);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(detached).toBe(true);
  });

  it('serializes CdpSessionManager.disconnect() with attachQueue', async () => {
    const manager = new CdpSessionManager();
    const order: string[] = [];
    let releaseAttach!: () => void;

    (manager as unknown as { attachQueue: Promise<unknown> }).attachQueue = new Promise<void>(resolve => {
      releaseAttach = () => {
        order.push('attach-finished');
        resolve();
      };
    });

    const disconnectPromise = manager.disconnect().then(() => {
      order.push('disconnect-finished');
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual([]);

    releaseAttach();
    await disconnectPromise;
    expect(order).toEqual(['attach-finished', 'disconnect-finished']);
  });

  it('escapes Tailwind rootSelector in spector_diagnose interactive mode', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const fakeServer = {
      registerTool: (name: string, _meta: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
      }
    } as unknown as McpServer;

    let receivedSelector: unknown;
    const fakePage = {
      isClosed: () => false,
      url: () => 'http://localhost:3000',
      evaluate: async (_fn: unknown, arg?: unknown) => {
        receivedSelector = arg;
        return { elements: [], totalMatched: 0, truncated: false };
      }
    } as unknown as Page;

    const fakeManager = {
      ensurePage: async () => fakePage,
      pageUrl: () => 'http://localhost:3000',
      assertTarget: () => {},
      captureMetadata: async () => ({
        targetId: 't-1',
        documentId: 'd-1',
        url: 'http://localhost:3000',
        viewport: { width: 1280, height: 720 },
        capturedAt: new Date().toISOString()
      }),
      runBrowserOperation: async <T>(op: () => Promise<T>) => op()
    } as unknown as CdpSessionManager;

    registerDiagnoseTool(fakeServer, fakeManager);
    const handler = handlers.get('spector_diagnose');
    expect(handler).toBeDefined();

    await handler!({ verbosity: 'interactive', root_selector: '.md:w-1/2' });
    expect(receivedSelector).toBe('.md\\:w-1\\/2');
  });

  it('passes AbortSignal timeout to fetchFn for standalone checksums.txt and binary downloads', async () => {
    const binaryBytes = Buffer.from('fake-binary-payload');
    const hash = createHash('sha256').update(binaryBytes).digest('hex');
    const calls: Array<{ url: string; hasSignal: boolean }> = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, hasSignal: init?.signal instanceof AbortSignal });
      if (url.endsWith('checksums.txt')) {
        return new Response(`${hash}  spector-linux-x64\n`, { status: 200 });
      }
      if (url.endsWith('spector-linux-x64')) {
        return new Response(binaryBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await handleSpectorUpdate(
      { version: '99.0.0' },
      {
        execPath: '/usr/local/bin/spector',
        entryPath: '/$bunfs/root/spector',
        platform: 'linux',
        arch: 'x64',
        timeoutMs: 5000,
        fetchFn,
        fsOps: {
          writeFileSync: () => {},
          chmodSync: () => {},
          renameSync: () => {},
          unlinkSync: () => {},
          existsSync: () => false
        }
      }
    );

    expect(result.updated).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain('checksums.txt');
    expect(calls[0]!.hasSignal).toBe(true);
    expect(calls[1]!.url).toContain('spector-linux-x64');
    expect(calls[1]!.hasSignal).toBe(true);
  });
});
