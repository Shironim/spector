import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { instrumentHandler } from '../../src/utils/tool-instrument.js';
import {
  formatSpectorStatsText,
  runWithSpectorTelemetry,
  setSpectorTelemetryDomain,
  SpectorTelemetryStore,
} from '../../src/utils/telemetry-file.js';

describe('SpectorTelemetryStore', () => {
  let tempDir: string;
  let logPath: string;
  let origEnvLogPath: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'spector-telemetry-'));
    logPath = join(tempDir, 'spector.log');
    origEnvLogPath = process.env.SPECTOR_LOG_PATH;
    process.env.SPECTOR_LOG_PATH = logPath;
  });

  afterEach(() => {
    if (origEnvLogPath === undefined) delete process.env.SPECTOR_LOG_PATH;
    else process.env.SPECTOR_LOG_PATH = origEnvLogPath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists canonical JSONL metrics and diagnose domain findings via instrumentHandler', async () => {
    const wrapped = instrumentHandler('spector_diagnose', async () => {
      setSpectorTelemetryDomain({ total_issues: 3, contrast_issues: 1, delta_changed: true });
      return { content: [{ type: 'text', text: '{"ok":true}' }] };
    });

    const response = await wrapped({});
    expect(response.isError).toBeUndefined();
    expect(existsSync(logPath)).toBe(true);

    const lines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      server: 'spector',
      event: 'tool_call_completed',
      tool: 'spector_diagnose',
      status: 'success',
      bloat_alert: false,
      domain: { total_issues: 3, contrast_issues: 1, delta_changed: true },
    });
    expect(lines[0].metrics.bytes_out).toBe(11);
    expect(lines[0].metrics.response_bytes).toBeGreaterThan(11);
  });

  it('uses workspace .spector/spector.log when .spector already exists and env override is unset', async () => {
    delete process.env.SPECTOR_LOG_PATH;
    const ws = join(tempDir, 'ws');
    mkdirSync(join(ws, '.spector'), { recursive: true });
    await runWithSpectorTelemetry(async () => {
      setSpectorTelemetryDomain({ total_issues: 0 });
      SpectorTelemetryStore.recordToolResponse(
        { tool: 'spector_diagnose', durationMs: 42, status: 'success' },
        { content: [{ type: 'text', text: 'clean' }] },
        ws
      );
    });

    const localLog = join(ws, '.spector', 'spector.log');
    expect(existsSync(localLog)).toBe(true);
    const summary = SpectorTelemetryStore.getSummary({ workspaceRoot: ws });
    expect(summary.totalCalls).toBe(1);
    expect(summary.diagnoseTrends).toMatchObject({
      runs: 1,
      cleanRuns: 1,
      runsWithIssues: 0,
      totalIssuesObserved: 0,
    });
    expect(formatSpectorStatsText(summary)).toContain('Diagnose Audits: 1 runs (1 clean');
  });

  it('rotates log when exceeding MAX_LOG_SIZE_BYTES and summarizes via CLI stats --json', () => {
    writeFileSync(logPath, 'x'.repeat(SpectorTelemetryStore.MAX_LOG_SIZE_BYTES + 10));
    SpectorTelemetryStore.recordToolResponse(
      { tool: 'spector_picker', durationMs: 12, status: 'success' },
      { content: [{ type: 'text', text: '{"selector":"button.cta"}' }] },
      tempDir
    );
    expect(existsSync(`${logPath}.1`)).toBe(true);

    const entry = resolve(import.meta.dir, '../../src/index.ts');
    const cliRes = spawnSync(process.execPath, [entry, 'stats', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, SPECTOR_LOG_PATH: logPath },
    });
    expect(cliRes.status).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.totalCalls).toBe(1);
    expect(parsed.toolBreakdown.spector_picker.calls).toBe(1);
  });
});
