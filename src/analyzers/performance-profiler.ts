import type { Page } from 'playwright-core';
import type { PerformanceLongTaskItem, PerformanceMetricsReport } from '../utils/types.js';
import { evaluateInPage } from '../utils/cdp.js';

export const MAX_LONG_TASK_ENTRIES = 10;

export interface RawPerformanceSnapshot {
  navigation?: {
    startTime?: number;
    requestStart?: number;
    responseStart?: number;
    domContentLoadedEventEnd?: number;
    loadEventEnd?: number;
    type?: string;
  } | null;
  layoutShifts?: Array<{
    value?: number;
    hadRecentInput?: boolean;
  }>;
  longTasksSupported?: boolean;
  longTasks?: Array<{
    name?: string;
    startTime?: number;
    duration?: number;
  }>;
  domNodeCount?: number;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function toNonNegativeMs(value: number | undefined, baseline: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const delta = value - baseline;
  if (!Number.isFinite(delta) || delta < 0) return null;
  return roundMs(delta);
}

export function normalizePerformanceSnapshot(raw: RawPerformanceSnapshot | null | undefined): PerformanceMetricsReport {
  const nav = raw?.navigation ?? null;
  const startTime = nav && typeof nav.startTime === 'number' && Number.isFinite(nav.startTime) && nav.startTime >= 0
    ? nav.startTime
    : 0;

  const ttfbBaseline = nav && typeof nav.requestStart === 'number' && Number.isFinite(nav.requestStart) && nav.requestStart > 0
    ? nav.requestStart
    : startTime;

  const ttfbMs = nav ? toNonNegativeMs(nav.responseStart, ttfbBaseline) : null;
  const domContentLoadedMs = nav ? toNonNegativeMs(nav.domContentLoadedEventEnd, startTime) : null;
  const loadEventEndMs = nav ? toNonNegativeMs(nav.loadEventEnd, startTime) : null;
  const navigationType = nav && typeof nav.type === 'string' && nav.type.length > 0 ? nav.type : null;

  let clsScore = 0;
  let clsCount = 0;
  if (Array.isArray(raw?.layoutShifts)) {
    for (const shift of raw.layoutShifts) {
      if (!shift || shift.hadRecentInput === true) continue;
      if (typeof shift.value === 'number' && Number.isFinite(shift.value) && shift.value >= 0) {
        clsScore += shift.value;
        clsCount += 1;
      }
    }
  }

  const longTasksSupported = Boolean(raw?.longTasksSupported);
  const validLongTasks: PerformanceLongTaskItem[] = [];
  let totalDurationMs = 0;
  let maxDurationMs = 0;

  if (longTasksSupported && Array.isArray(raw?.longTasks)) {
    for (const task of raw.longTasks) {
      if (!task || typeof task.duration !== 'number' || !Number.isFinite(task.duration) || task.duration < 0) continue;
      const startTimeMs = typeof task.startTime === 'number' && Number.isFinite(task.startTime) && task.startTime >= 0
        ? roundMs(task.startTime)
        : 0;
      const durationMs = roundMs(task.duration);
      totalDurationMs += durationMs;
      if (durationMs > maxDurationMs) maxDurationMs = durationMs;
      validLongTasks.push({
        name: typeof task.name === 'string' && task.name.length > 0 ? task.name.slice(0, 60) : 'self',
        startTimeMs,
        durationMs
      });
    }
  }

  const domNodeCount = typeof raw?.domNodeCount === 'number' && Number.isFinite(raw.domNodeCount) && raw.domNodeCount >= 0
    ? Math.floor(raw.domNodeCount)
    : 0;

  return {
    navigation: {
      ttfbMs,
      domContentLoadedMs,
      loadEventEndMs,
      navigationType
    },
    cls: {
      score: Math.round(clsScore * 10000) / 10000,
      entryCount: clsCount
    },
    longTasks: {
      supported: longTasksSupported,
      count: validLongTasks.length,
      totalDurationMs: roundMs(totalDurationMs),
      maxDurationMs: roundMs(maxDurationMs),
      entries: validLongTasks.slice(0, MAX_LONG_TASK_ENTRIES)
    },
    domNodeCount
  };
}

export async function runPerformanceProfile(
  page: Page,
  timeoutMs?: number
): Promise<PerformanceMetricsReport> {
  const raw = await evaluateInPage<RawPerformanceSnapshot>(
    page,
    () => {
      const perf = typeof performance !== 'undefined' ? performance : undefined;
      let navigation: RawPerformanceSnapshot['navigation'] = null;
      if (perf && typeof perf.getEntriesByType === 'function') {
        try {
          const navEntries = perf.getEntriesByType('navigation');
          const first = navEntries[0] as PerformanceNavigationTiming | undefined;
          if (first) {
            navigation = {
              startTime: first.startTime,
              requestStart: first.requestStart,
              responseStart: first.responseStart,
              domContentLoadedEventEnd: first.domContentLoadedEventEnd,
              loadEventEnd: first.loadEventEnd,
              type: first.type
            };
          }
        } catch {
          navigation = null;
        }
      }

      const layoutShifts: NonNullable<RawPerformanceSnapshot['layoutShifts']> = [];
      if (perf && typeof perf.getEntriesByType === 'function') {
        try {
          const shifts = perf.getEntriesByType('layout-shift') as Array<PerformanceEntry & { value?: number; hadRecentInput?: boolean }>;
          for (const entry of shifts) {
            layoutShifts.push({
              value: entry.value,
              hadRecentInput: entry.hadRecentInput
            });
          }
        } catch {
          // Unsupported in this runtime
        }
      }

      let longTasksSupported = false;
      const longTasks: NonNullable<RawPerformanceSnapshot['longTasks']> = [];
      if (perf && typeof perf.getEntriesByType === 'function') {
        try {
          const supportedTypes = typeof PerformanceObserver !== 'undefined' && Array.isArray(PerformanceObserver.supportedEntryTypes)
            ? PerformanceObserver.supportedEntryTypes
            : null;
          if (!supportedTypes || supportedTypes.includes('longtask')) {
            longTasksSupported = true;
            const entries = perf.getEntriesByType('longtask');
            for (const entry of entries) {
              longTasks.push({
                name: entry.name,
                startTime: entry.startTime,
                duration: entry.duration
              });
            }
          }
        } catch {
          longTasksSupported = false;
        }
      }

      const domNodeCount = typeof document !== 'undefined' && document.getElementsByTagName
        ? document.getElementsByTagName('*').length
        : 0;

      return {
        navigation,
        layoutShifts,
        longTasksSupported,
        longTasks,
        domNodeCount
      };
    },
    undefined,
    timeoutMs !== undefined ? { timeoutMs } : undefined
  );

  return normalizePerformanceSnapshot(raw);
}
