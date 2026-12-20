export interface ConsoleErrorEvent {
  message: string;
  timestampMs: number;
  url?: string;
}

export interface NetworkErrorEvent {
  url: string;
  method: string;
  status: number;
  timestampMs: number;
  failureText?: string;
}

export interface CorrelatedErrorGroup {
  kind: 'network_induced' | 'console_only' | 'network_only';
  networkError?: NetworkErrorEvent;
  consoleErrors: ConsoleErrorEvent[];
}

export interface ErrorCorrelationReport {
  totalConsoleErrors: number;
  totalNetworkErrors: number;
  networkInducedCount: number;
  groups: CorrelatedErrorGroup[];
}

/**
 * Correlates console errors that occur within `windowMs` after a failed network request
 * so agents can distinguish backend/API failures from standalone frontend runtime errors.
 */
export function correlateConsoleAndNetworkErrors(
  consoleErrors: readonly ConsoleErrorEvent[],
  networkErrors: readonly NetworkErrorEvent[],
  windowMs = 2000,
): ErrorCorrelationReport {
  const safeWindow = Math.max(0, windowMs);
  const sortedNet = [...networkErrors].sort((a, b) => a.timestampMs - b.timestampMs);
  const sortedConsole = [...consoleErrors].sort((a, b) => a.timestampMs - b.timestampMs);
  const assignedConsole = new Set<number>();
  const groups: CorrelatedErrorGroup[] = [];
  let networkInducedCount = 0;

  for (const net of sortedNet) {
    const matched: ConsoleErrorEvent[] = [];
    for (let i = 0; i < sortedConsole.length; i++) {
      if (assignedConsole.has(i)) {
        continue;
      }
      const cErr = sortedConsole[i];
      if (!cErr) {
        continue;
      }
      const delta = cErr.timestampMs - net.timestampMs;
      if (delta >= 0 && delta <= safeWindow) {
        assignedConsole.add(i);
        matched.push(cErr);
      }
    }
    if (matched.length > 0) {
      networkInducedCount += matched.length;
      groups.push({ kind: 'network_induced', networkError: net, consoleErrors: matched });
    } else {
      groups.push({ kind: 'network_only', networkError: net, consoleErrors: [] });
    }
  }

  for (let i = 0; i < sortedConsole.length; i++) {
    if (assignedConsole.has(i)) {
      continue;
    }
    const cErr = sortedConsole[i];
    if (cErr) {
      groups.push({ kind: 'console_only', consoleErrors: [cErr] });
    }
  }

  return {
    totalConsoleErrors: consoleErrors.length,
    totalNetworkErrors: networkErrors.length,
    networkInducedCount,
    groups,
  };
}

export interface ViewportOverflowSample {
  width: number;
  height: number;
  horizontalOverflowPx: number;
  offenders: string[];
}

export interface ResponsiveOverflowSummary {
  hasOverflow: boolean;
  smallestFailingWidth: number | null;
  worstOverflowPx: number;
  failingViewports: ViewportOverflowSample[];
  recurringOffenders: string[];
}

/**
 * Summarizes horizontal overflow measurements across multiple viewports,
 * surfacing the smallest failing breakpoint and offenders that recur across widths.
 */
export function summarizeResponsiveOverflowSweep(
  samples: readonly ViewportOverflowSample[],
): ResponsiveOverflowSummary {
  const failingViewports = samples
    .filter((s) => s.horizontalOverflowPx > 0)
    .sort((a, b) => a.width - b.width);

  if (failingViewports.length === 0) {
    return {
      hasOverflow: false,
      smallestFailingWidth: null,
      worstOverflowPx: 0,
      failingViewports: [],
      recurringOffenders: [],
    };
  }

  const counts = new Map<string, number>();
  let worstOverflowPx = 0;
  for (const vp of failingViewports) {
    if (vp.horizontalOverflowPx > worstOverflowPx) {
      worstOverflowPx = vp.horizontalOverflowPx;
    }
    for (const sel of new Set(vp.offenders)) {
      counts.set(sel, (counts.get(sel) ?? 0) + 1);
    }
  }

  const recurringOffenders = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([sel]) => sel);

  return {
    hasOverflow: true,
    smallestFailingWidth: failingViewports[0]?.width ?? null,
    worstOverflowPx,
    failingViewports,
    recurringOffenders,
  };
}
