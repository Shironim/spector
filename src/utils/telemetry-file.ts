import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { McpToolResponse } from '../types.js';
import { logger } from './logger.js';

export type SpectorDomainValue = string | number | boolean;

export interface SpectorToolCallEvent {
  timestamp: string;
  server: 'spector';
  event: 'tool_call_completed' | 'tool_call_failed';
  tool: string;
  trace_id?: string;
  duration_ms: number;
  status: 'success' | 'error';
  workspace_name: string;
  workspace_id: string;
  metrics: {
    bytes_out: number;
    lines_out: number;
    estimated_tokens: number;
    response_bytes: number;
  };
  bloat_alert: boolean;
  empty_result?: boolean;
  domain?: Record<string, SpectorDomainValue>;
  error?: {
    code?: string;
    message: string;
  };
}

export interface SpectorToolMetricSummary {
  calls: number;
  errors: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  totalBytesOut: number;
}

export interface SpectorObservabilitySummary {
  logPath: string;
  totalCalls: number;
  successCount: number;
  errorCount: number;
  errorRatePercent: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  slowCallsCount: number;
  totalBytesOut: number;
  bloatAlertsCount: number;
  toolBreakdown: Record<string, SpectorToolMetricSummary>;
  diagnoseTrends: {
    runs: number;
    runsWithIssues: number;
    cleanRuns: number;
    totalIssuesObserved: number;
    deltaChangedRuns: number;
  };
  recentErrors: Array<{
    timestamp: string;
    tool: string;
    code?: string;
    message: string;
  }>;
}

const domainMetricsStorage = new AsyncLocalStorage<{ domain?: Record<string, SpectorDomainValue> }>();

export function runWithSpectorTelemetry<T>(fn: () => Promise<T>): Promise<T> {
  return domainMetricsStorage.run({}, fn);
}

export function setSpectorTelemetryDomain(fields: Record<string, SpectorDomainValue>): void {
  const store = domainMetricsStorage.getStore();
  if (!store) return;
  store.domain = { ...(store.domain ?? {}), ...fields };
}

export function getSpectorTelemetryDomain(): Record<string, SpectorDomainValue> | undefined {
  return domainMetricsStorage.getStore()?.domain;
}

export function computeWorkspaceIdentity(workspaceRoot: string = process.cwd()): {
  workspace_name: string;
  workspace_id: string;
} {
  let canonical = resolve(workspaceRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Fallback to resolved path when workspace directory is transient.
  }
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return {
    workspace_name: (basename(canonical) || 'workspace').slice(0, 64),
    workspace_id: digest,
  };
}

export function resolveSpectorLogPath(workspaceRoot: string = process.cwd()): string {
  const envPath = process.env.SPECTOR_LOG_PATH?.trim();
  if (envPath) return envPath;
  const localDir = join(workspaceRoot, '.spector');
  if (existsSync(localDir)) {
    return join(localDir, 'spector.log');
  }
  return join(homedir(), '.spector', 'spector.log');
}

function calcPercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? 0;
}

export class SpectorTelemetryStore {
  public static readonly MAX_LOG_SIZE_BYTES = 2 * 1024 * 1024;
  public static readonly MAX_EVENT_BYTES = 4096;
  public static readonly SLOW_EXECUTION_THRESHOLD_MS = 1500;
  public static readonly BLOAT_BYTE_THRESHOLD = 16 * 1024;

  public static recordToolResponse(
    meta: {
      tool: string;
      traceId?: string;
      durationMs: number;
      status: 'success' | 'error';
      errorCode?: string;
      errorMessage?: string;
      domain?: Record<string, SpectorDomainValue>;
    },
    response: McpToolResponse,
    workspaceRoot: string = process.cwd()
  ): void {
    try {
      const texts = (response.content ?? [])
        .map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean);
      const combinedText = texts.join('\n');
      const bytesOut = Buffer.byteLength(combinedText, 'utf8');
      const linesOut = combinedText ? combinedText.split('\n').length : 0;
      const responseBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
      const bloatAlert = bytesOut >= this.BLOAT_BYTE_THRESHOLD;
      const emptyResult = meta.status === 'success' && (response.content?.length ?? 0) === 0 ? true : undefined;
      const identity = computeWorkspaceIdentity(workspaceRoot);
      const mergedDomain: Record<string, SpectorDomainValue> = {
        ...(getSpectorTelemetryDomain() ?? {}),
        ...(meta.domain ?? {}),
      };
      if (meta.status === 'success' && combinedText.trimStart().startsWith('{') && combinedText.length <= 65536) {
        try {
          const parsed = JSON.parse(combinedText) as Record<string, unknown>;
          const consoleErrors = Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors.length : 0;
          const failedRequests = Array.isArray(parsed.failedRequests) ? parsed.failedRequests.length : 0;
          const layoutIssues = Array.isArray(parsed.layoutIssues) ? parsed.layoutIssues.length : 0;
          const defects = consoleErrors + failedRequests + layoutIssues;
          if (defects > 0 || 'consoleErrors' in parsed || 'failedRequests' in parsed) {
            mergedDomain.defects_found = defects;
          }
          if (typeof parsed.sessionId === 'string' && !mergedDomain.session_id) {
            mergedDomain.session_id = parsed.sessionId.slice(0, 64);
          }
        } catch {
          // Ignore non-JSON tool text.
        }
      }

      const payload: SpectorToolCallEvent = {
        timestamp: new Date().toISOString(),
        server: 'spector',
        event: meta.status === 'error' ? 'tool_call_failed' : 'tool_call_completed',
        tool: meta.tool.slice(0, 64),
        ...(meta.traceId ? { trace_id: meta.traceId.slice(0, 128) } : {}),
        duration_ms: Math.max(0, Math.round(meta.durationMs)),
        status: meta.status,
        workspace_name: identity.workspace_name,
        workspace_id: identity.workspace_id,
        metrics: {
          bytes_out: bytesOut,
          lines_out: linesOut,
          estimated_tokens: Math.round(bytesOut / 4),
          response_bytes: responseBytes,
        },
        bloat_alert: bloatAlert,
        ...(emptyResult ? { empty_result: true } : {}),
        ...(mergedDomain && Object.keys(mergedDomain).length > 0 ? { domain: mergedDomain } : {}),
        ...(meta.status === 'error'
          ? {
              error: {
                ...(meta.errorCode ? { code: meta.errorCode.slice(0, 64) } : {}),
                message: (meta.errorMessage || 'Tool execution failed.').slice(0, 256),
              },
            }
          : {}),
      };

      let line = JSON.stringify(payload);
      if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) {
        delete payload.domain;
        if (payload.error) payload.error.message = payload.error.message.slice(0, 96);
        line = JSON.stringify(payload);
      }
      if (Buffer.byteLength(line, 'utf8') + 1 > this.MAX_EVENT_BYTES) return;

      if (meta.status === 'success' && bloatAlert) {
        logger.warn('tool_bloat', { tool: payload.tool, responseBytes });
      } else if (meta.status === 'success' && payload.duration_ms >= this.SLOW_EXECUTION_THRESHOLD_MS) {
        logger.warn('tool_slow', { tool: payload.tool, durationMs: payload.duration_ms });
      }

      const logPath = resolveSpectorLogPath(workspaceRoot);
      const logDir = dirname(logPath);
      if (!existsSync(logDir)) {
        mkdirSync(logDir, { recursive: true, mode: 0o700 });
      }
      try {
        const st = statSync(logPath);
        if (st.size + Buffer.byteLength(line, 'utf8') + 1 > this.MAX_LOG_SIZE_BYTES) {
          renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // File does not exist yet or rotated concurrently; fall through to append.
      }
      appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Telemetry failures must never affect MCP responses.
    }
  }

  public static getSummary(options: {
    workspaceRoot?: string;
    filterWorkspace?: string;
    days?: number;
    limit?: number;
  } = {}): SpectorObservabilitySummary {
    const workspaceRoot = options.workspaceRoot ?? process.cwd();
    const logPath = resolveSpectorLogPath(workspaceRoot);
    const limit = options.limit ?? 500;
    const cutoffMs = typeof options.days === 'number' && options.days > 0
      ? Date.now() - options.days * 24 * 60 * 60 * 1000
      : null;
    const targetWorkspaceId = options.filterWorkspace
      ? computeWorkspaceIdentity(options.filterWorkspace).workspace_id
      : undefined;

    const emptySummary: SpectorObservabilitySummary = {
      logPath,
      totalCalls: 0,
      successCount: 0,
      errorCount: 0,
      errorRatePercent: 0,
      avgDurationMs: 0,
      p50DurationMs: 0,
      p95DurationMs: 0,
      slowCallsCount: 0,
      totalBytesOut: 0,
      bloatAlertsCount: 0,
      toolBreakdown: {},
      diagnoseTrends: {
        runs: 0,
        runsWithIssues: 0,
        cleanRuns: 0,
        totalIssuesObserved: 0,
        deltaChangedRuns: 0,
      },
      recentErrors: [],
    };

    const rawLines: string[] = [];
    for (const candidate of [`${logPath}.1`, logPath]) {
      if (!existsSync(candidate)) continue;
      try {
        const lines = readFileSync(candidate, 'utf8').split('\n').filter((l) => l.trim().length > 0);
        rawLines.push(...lines);
      } catch {
        // Ignore unreadable rotation slices.
      }
    }
    if (rawLines.length === 0) return emptySummary;

    const events: SpectorToolCallEvent[] = [];
    for (const line of rawLines.slice(-limit)) {
      try {
        const parsed = JSON.parse(line) as SpectorToolCallEvent;
        if (parsed.event !== 'tool_call_completed' && parsed.event !== 'tool_call_failed') continue;
        if (cutoffMs !== null && parsed.timestamp) {
          const ms = Date.parse(parsed.timestamp);
          if (Number.isFinite(ms) && ms < cutoffMs) continue;
        }
        if (targetWorkspaceId && parsed.workspace_id !== targetWorkspaceId) continue;
        events.push(parsed);
      } catch {
        // Ignore malformed JSON lines.
      }
    }

    if (events.length === 0) return emptySummary;

    let successCount = 0;
    let errorCount = 0;
    let slowCallsCount = 0;
    let totalBytesOut = 0;
    let bloatAlertsCount = 0;
    const durations: number[] = [];
    const recentErrors: SpectorObservabilitySummary['recentErrors'] = [];
    const toolMap: Record<string, { calls: number; errors: number; durations: number[]; bytesOut: number }> = {};
    const diagnoseTrends = {
      runs: 0,
      runsWithIssues: 0,
      cleanRuns: 0,
      totalIssuesObserved: 0,
      deltaChangedRuns: 0,
    };

    for (const ev of events) {
      const toolName = ev.tool || 'unknown';
      if (!toolMap[toolName]) {
        toolMap[toolName] = { calls: 0, errors: 0, durations: [], bytesOut: 0 };
      }
      toolMap[toolName].calls++;
      toolMap[toolName].durations.push(ev.duration_ms || 0);
      durations.push(ev.duration_ms || 0);
      const bytes = ev.metrics?.bytes_out ?? 0;
      totalBytesOut += bytes;
      toolMap[toolName].bytesOut += bytes;
      if (ev.duration_ms >= this.SLOW_EXECUTION_THRESHOLD_MS) slowCallsCount++;
      if (ev.bloat_alert) bloatAlertsCount++;

      if (ev.status === 'error') {
        errorCount++;
        toolMap[toolName].errors++;
        recentErrors.push({
          timestamp: ev.timestamp || '',
          tool: toolName,
          ...(ev.error?.code ? { code: ev.error.code } : {}),
          message: ev.error?.message || 'Unknown error',
        });
      } else {
        successCount++;
        if (toolName === 'spector_diagnose' && ev.domain) {
          diagnoseTrends.runs++;
          const issues = typeof ev.domain.total_issues === 'number' ? ev.domain.total_issues : 0;
          diagnoseTrends.totalIssuesObserved += issues;
          if (issues > 0) diagnoseTrends.runsWithIssues++;
          else diagnoseTrends.cleanRuns++;
          if (ev.domain.delta_changed === true) diagnoseTrends.deltaChangedRuns++;
        }
      }
    }

    const toolBreakdown: Record<string, SpectorToolMetricSummary> = {};
    for (const [tool, stats] of Object.entries(toolMap)) {
      toolBreakdown[tool] = {
        calls: stats.calls,
        errors: stats.errors,
        avgDurationMs: stats.durations.length
          ? Math.round(stats.durations.reduce((a, b) => a + b, 0) / stats.durations.length)
          : 0,
        p50DurationMs: calcPercentile(stats.durations, 50),
        p95DurationMs: calcPercentile(stats.durations, 95),
        totalBytesOut: stats.bytesOut,
      };
    }

    return {
      logPath,
      totalCalls: events.length,
      successCount,
      errorCount,
      errorRatePercent: Math.round((errorCount / events.length) * 1000) / 10,
      avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
      p50DurationMs: calcPercentile(durations, 50),
      p95DurationMs: calcPercentile(durations, 95),
      slowCallsCount,
      totalBytesOut,
      bloatAlertsCount,
      toolBreakdown,
      diagnoseTrends,
      recentErrors: recentErrors.slice(-10).reverse(),
    };
  }
}

export function formatSpectorStatsText(summary: SpectorObservabilitySummary): string {
  const lines: string[] = [
    '# Spector Observability Telemetry',
    `- Log: ${summary.logPath}`,
    `- Calls: ${summary.totalCalls} (${summary.successCount} succeeded, ${summary.errorCount} failed, ${summary.errorRatePercent}% error rate)`,
    `- Latency (p50 / p95 / avg): ${summary.p50DurationMs}ms / ${summary.p95DurationMs}ms / ${summary.avgDurationMs}ms`,
    `- Slow (>1500ms) / Bloat (>=16KB): ${summary.slowCallsCount} slow, ${summary.bloatAlertsCount} bloat`,
    `- Payload Streamed: ${(summary.totalBytesOut / 1024).toFixed(1)} KB`,
    `- Diagnose Audits: ${summary.diagnoseTrends.runs} runs (${summary.diagnoseTrends.cleanRuns} clean, ${summary.diagnoseTrends.runsWithIssues} with issues, ${summary.diagnoseTrends.totalIssuesObserved} issues logged)`,
  ];

  const tools = Object.keys(summary.toolBreakdown).sort();
  if (tools.length > 0) {
    lines.push('', 'Per-Tool Breakdown:');
    for (const tool of tools) {
      const t = summary.toolBreakdown[tool]!;
      lines.push(`  - ${tool}: ${t.calls} calls (${t.errors} err), p50/p95 ${t.p50DurationMs}/${t.p95DurationMs}ms, ${(t.totalBytesOut / 1024).toFixed(1)} KB`);
    }
  }

  if (summary.recentErrors.length > 0) {
    lines.push('', 'Recent Errors:');
    for (const err of summary.recentErrors) {
      lines.push(`  - [${err.timestamp}] ${err.tool}${err.code ? ` (${err.code})` : ''}: ${err.message}`);
    }
  }

  return lines.join('\n');
}
