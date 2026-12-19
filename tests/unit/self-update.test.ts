import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectInstallChannel,
  handleSpectorUpdate,
  parseChecksumForAsset,
  resolveReleaseAssetName,
} from '../../src/cli/update.js';

describe('spector self-update', () => {
  it('detects standalone, bun-global, and npm-global channels', () => {
    expect(detectInstallChannel('/home/user/.local/bin/spector', '/$bunfs/root/spector')).toBe('standalone');
    expect(detectInstallChannel('/usr/local/bin/bun', '/home/user/.bun/install/global/node_modules/@dimassetoid/spector/dist/index.js')).toBe('bun-global');
    expect(detectInstallChannel('/usr/bin/node', '/usr/lib/node_modules/@dimassetoid/spector/dist/index.js')).toBe('npm-global');
  });

  it('resolves release asset names and parses checksums', () => {
    expect(resolveReleaseAssetName('spector', 'linux', 'arm64')).toBe('spector-linux-arm64');
    const sum = 'd'.repeat(64);
    expect(parseChecksumForAsset(`${sum}  spector-linux-arm64\n`, 'spector-linux-arm64')).toBe(sum);
  });

  it('performs verified standalone binary replacement', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spector-update-test-'));
    const binPath = path.join(tmpDir, 'spector');
    fs.writeFileSync(binPath, 'old-spector');

    const newBytes = Buffer.from('new-spector-v9.9.9');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/checksums.txt')) return new Response(`${hash}  spector-linux-x64\n`, { status: 200 });
      if (u.endsWith('/spector-linux-x64')) return new Response(newBytes, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const res = await handleSpectorUpdate(
      { version: '9.9.9' },
      {
        execPath: binPath,
        entryPath: '/$bunfs/root/spector',
        platform: 'linux',
        arch: 'x64',
        fetchFn: mockFetch,
      }
    );

    expect(res.updated).toBe(true);
    expect(fs.readFileSync(binPath, 'utf8')).toBe('new-spector-v9.9.9');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects invalid semver versions before constructing download URLs', async () => {
    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response('', { status: 500 });
    }) as typeof fetch;

    await expect(
      handleSpectorUpdate(
        { version: '1.2.3/../../evil' },
        {
          execPath: '/home/user/.local/bin/spector',
          entryPath: '/$bunfs/root/spector',
          fetchFn: mockFetch,
        }
      )
    ).rejects.toThrow(/Invalid version/);
    expect(fetchCalled).toBe(false);
  });

  it('restores Windows .old binary if replacing with new binary fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spector-update-win-'));
    const binPath = path.join(tmpDir, 'spector.exe');
    fs.writeFileSync(binPath, 'old-win-spector');

    const newBytes = Buffer.from('new-win-spector-v9.9.9');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/checksums.txt')) return new Response(`${hash}  spector-windows-x64.exe\n`, { status: 200 });
      if (u.endsWith('/spector-windows-x64.exe')) return new Response(newBytes, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    let renameAttempts = 0;
    await expect(
      handleSpectorUpdate(
        { version: '9.9.9' },
        {
          execPath: binPath,
          entryPath: 'B:/~BUN/spector.exe',
          platform: 'win32',
          arch: 'x64',
          fetchFn: mockFetch,
          fsOps: {
            writeFileSync: fs.writeFileSync,
            chmodSync: fs.chmodSync,
            unlinkSync: fs.unlinkSync,
            existsSync: fs.existsSync,
            renameSync: (from, to) => {
              renameAttempts++;
              if (renameAttempts === 2) {
                throw new Error('simulated EPERM on second rename');
              }
              fs.renameSync(from, to);
            },
          },
        }
      )
    ).rejects.toThrow(/simulated EPERM/);

    expect(fs.existsSync(binPath)).toBe(true);
    expect(fs.readFileSync(binPath, 'utf8')).toBe('old-win-spector');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
