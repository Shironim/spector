import { describe, expect, it } from 'bun:test';
import {
  correlateConsoleAndNetworkErrors,
  summarizeResponsiveOverflowSweep,
} from '../../src/analyzers/error-correlation.js';

describe('correlateConsoleAndNetworkErrors', () => {
  it('groups console errors fired within windowMs after a failed network response', () => {
    const report = correlateConsoleAndNetworkErrors(
      [
        { message: 'TypeError: Cannot read properties of undefined', timestampMs: 1200 },
        { message: 'Standalone hydration mismatch', timestampMs: 9000 },
      ],
      [
        { url: 'http://localhost:3000/api/orders', method: 'GET', status: 500, timestampMs: 1000 },
        { url: 'http://localhost:3000/api/metrics', method: 'POST', status: 502, timestampMs: 5000 },
      ],
      1500,
    );

    expect(report.totalConsoleErrors).toBe(2);
    expect(report.totalNetworkErrors).toBe(2);
    expect(report.networkInducedCount).toBe(1);
    expect(report.groups.map((g) => g.kind)).toEqual([
      'network_induced',
      'network_only',
      'console_only',
    ]);
  });

  it('returns empty groups when no errors occurred', () => {
    const report = correlateConsoleAndNetworkErrors([], []);
    expect(report.groups).toEqual([]);
    expect(report.networkInducedCount).toBe(0);
  });
});

describe('summarizeResponsiveOverflowSweep', () => {
  it('identifies the smallest failing breakpoint, worst overflow, and recurring offenders', () => {
    const summary = summarizeResponsiveOverflowSweep([
      { width: 1280, height: 720, horizontalOverflowPx: 0, offenders: [] },
      { width: 768, height: 1024, horizontalOverflowPx: 24, offenders: ['table.orders'] },
      { width: 390, height: 844, horizontalOverflowPx: 96, offenders: ['table.orders', 'div.banner'] },
    ]);

    expect(summary.hasOverflow).toBe(true);
    expect(summary.smallestFailingWidth).toBe(390);
    expect(summary.worstOverflowPx).toBe(96);
    expect(summary.recurringOffenders).toEqual(['table.orders', 'div.banner']);
  });

  it('reports no overflow when all viewports fit cleanly', () => {
    const summary = summarizeResponsiveOverflowSweep([
      { width: 390, height: 844, horizontalOverflowPx: 0, offenders: [] },
      { width: 1440, height: 900, horizontalOverflowPx: 0, offenders: [] },
    ]);
    expect(summary.hasOverflow).toBe(false);
    expect(summary.smallestFailingWidth).toBeNull();
    expect(summary.worstOverflowPx).toBe(0);
  });
});
