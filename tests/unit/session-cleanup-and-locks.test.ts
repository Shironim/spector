import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpectorError } from '../../src/utils/mcp-response.js';
import { escapeTailwindSelector } from '../../src/utils/selector.js';
import { instrumentHandler } from '../../src/utils/tool-instrument.js';

describe('spector P2 cleanup regressions', () => {
  let tempDir: string;
  let logPath: string;
  let origEnvLogPath: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'spector-p2-'));
    logPath = join(tempDir, 'spector.log');
    origEnvLogPath = process.env.SPECTOR_LOG_PATH;
    process.env.SPECTOR_LOG_PATH = logPath;
  });

  afterEach(() => {
    if (origEnvLogPath === undefined) delete process.env.SPECTOR_LOG_PATH;
    else process.env.SPECTOR_LOG_PATH = origEnvLogPath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('escapeTailwindSelector preserves :has, :is, :where, :placeholder-shown, and :: pseudo-elements', () => {
    expect(escapeTailwindSelector('.card:has(img)')).toBe('.card:has(img)');
    expect(escapeTailwindSelector('.nav:is(.active, .open)')).toBe('.nav:is(.active, .open)');
    expect(escapeTailwindSelector('.item:where(.x)')).toBe('.item:where(.x)');
    expect(escapeTailwindSelector('.field:placeholder-shown')).toBe('.field:placeholder-shown');
    expect(escapeTailwindSelector('.card::before')).toBe('.card::before');
    expect(escapeTailwindSelector('.input::placeholder')).toBe('.input::placeholder');
    expect(escapeTailwindSelector('.hover:bg-[#fff]')).toBe('.hover\\:bg-\\[\\#fff\\]');
    expect(escapeTailwindSelector('.before:content-[""]')).toBe('.before\\:content-\\[""\\]');
  });

  it('instrumentHandler records SpectorError.code rather than generic SpectorError name', async () => {
    const wrapped = instrumentHandler('spector_interact', async () => {
      throw new SpectorError('TARGET_CHANGED', 'Active tab navigated away');
    });

    const response = await wrapped({});
    expect(response.isError).toBe(true);
    const [entry] = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(entry.error.code).toBe('TARGET_CHANGED');
  });
});
