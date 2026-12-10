import { describe, it } from 'bun:test';
import assert from 'node:assert';
import {
  formatLiveCommandText,
  handleLiveCommand,
  parseLiveCommandOptions,
  type LiveCommandDeps,
} from '../../src/cli/live.js';
import { buildChromeLaunchArgs } from '../../src/browser/chrome-launcher.js';

describe('spector live CLI command', () => {
  it('parses default and explicit flags cleanly', () => {
    assert.deepStrictEqual(parseLiveCommandOptions([]), {
      port: 9222,
      url: undefined,
      profileKey: undefined,
      headless: undefined,
      json: false,
    });

    assert.deepStrictEqual(
      parseLiveCommandOptions(['http://localhost:3000', '--port', '9225', '--profile=work', '--headless', '--json']),
      {
        port: 9225,
        url: 'http://localhost:3000/',
        profileKey: 'work',
        headless: true,
        json: true,
      }
    );

    assert.deepStrictEqual(parseLiveCommandOptions(['--help']), { help: true });
  });

  it('rejects invalid ports, protocols, and unknown flags', () => {
    assert.throws(() => parseLiveCommandOptions(['--port', '0']), /between 1 and 65535/);
    assert.throws(() => parseLiveCommandOptions(['--port=99999']), /between 1 and 65535/);
    assert.throws(() => parseLiveCommandOptions(['--url', 'file:///etc/passwd']), /Only http:\/\/ and https:\/\//);
    assert.throws(() => parseLiveCommandOptions(['--bogus']), /Unknown option/);
  });

  it('returns alreadyRunning=true without launching duplicate Chrome when CDP is already listening', async () => {
    let launchCalled = false;
    const deps: LiveCommandDeps = {
      findChromeExecutable: () => '/usr/bin/google-chrome',
      waitForCdp: async () => true,
      launchChromeForCdp: async () => {
        launchCalled = true;
        return true;
      },
      resolveDevProfileDir: () => '/tmp/spector_chrome_profile_test',
      shouldUseHeadlessChrome: (explicit) => Boolean(explicit),
    };

    const result = await handleLiveCommand({ port: 9222, json: false }, deps);
    assert.strictEqual(launchCalled, false);
    assert.strictEqual(result.ready, true);
    assert.strictEqual(result.alreadyRunning, true);
    assert.strictEqual(result.cdpUrl, 'http://127.0.0.1:9222');
    assert.ok(formatLiveCommandText(result).includes('already running'));
  });

  it('launches Chrome with port, profile, headless, and initialUrl when CDP is not listening', async () => {
    let capturedUrl = '';
    let capturedOpts: { headless?: boolean; profileKey?: string; initialUrl?: string } | undefined;
    const deps: LiveCommandDeps = {
      findChromeExecutable: () => '/usr/bin/google-chrome',
      waitForCdp: async () => false,
      launchChromeForCdp: async (cdpUrl, opts) => {
        capturedUrl = cdpUrl;
        capturedOpts = opts;
        return true;
      },
      resolveDevProfileDir: (key) => `/tmp/spector_chrome_profile_${key ?? 'default'}`,
      shouldUseHeadlessChrome: (explicit) => Boolean(explicit),
    };

    const result = await handleLiveCommand(
      { port: 9230, url: 'http://localhost:5173/', profileKey: 'demo', headless: false, json: false },
      deps
    );
    assert.strictEqual(result.ready, true);
    assert.strictEqual(result.alreadyRunning, false);
    assert.strictEqual(capturedUrl, 'http://127.0.0.1:9230');
    assert.deepStrictEqual(capturedOpts, {
      headless: false,
      profileKey: 'demo',
      initialUrl: 'http://localhost:5173/',
    });
    assert.ok(formatLiveCommandText(result).includes('Launched Chrome ready for Spector'));
  });

  it('includes initialUrl in buildChromeLaunchArgs when provided', () => {
    const args = buildChromeLaunchArgs(9222, '/tmp/profile', false, 'http://localhost:3000');
    assert.deepStrictEqual(args, [
      '--remote-debugging-port=9222',
      '--user-data-dir=/tmp/profile',
      'http://localhost:3000',
    ]);
  });
});
