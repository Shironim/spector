import { logger } from './logger.js';
import { failSafeResponse, SpectorError } from './mcp-response.js';
import type { McpToolResponse } from '../types.js';
import { TELEMETRY_LIMITS } from '../constants.js';
import { enforceResponseBudget } from './result-budget.js';
import { runWithSpectorTelemetry, SpectorTelemetryStore } from './telemetry-file.js';

const SENSITIVE_KEY_PATTERNS = [
  /password/i,
  /token/i,
  /secret/i,
  /api[_-]?key/i,
  /private[_-]?key/i,
  /auth/i,
  /credentials/i,
  /^value$/i,
  /^(expectedUrl|url)$/i
];

const MAX_SANITIZE_DEPTH = 5;

export function instrumentHandler<TArgs = Record<string, unknown>>(
  toolName: string,
  handler: (args: TArgs) => Promise<McpToolResponse>,
  execute: (operation: () => Promise<McpToolResponse>, args: TArgs) => Promise<McpToolResponse> = operation => operation()
): (args: TArgs) => Promise<McpToolResponse> {
  return async (args: TArgs): Promise<McpToolResponse> => {
    const start = Date.now();
    const traceId =
      args !== null && typeof args === 'object' && 'trace_id' in args && typeof (args as { trace_id?: unknown }).trace_id === 'string'
        ? (args as { trace_id: string }).trace_id
        : undefined;
    logger.debug('tool_invoked', { tool: toolName, args: sanitizeArgs(args) });

    return await runWithSpectorTelemetry(async () => {
      try {
        const response = enforceResponseBudget(await execute(() => handler(args), args));
        const durationMs = Date.now() - start;
        if (response.isError) {
          const textItem = response.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text');
          const errText = textItem?.text;
          let errorCode: string | undefined;
          if (errText) {
            try {
              const parsed = JSON.parse(errText) as { error?: { code?: unknown } };
              if (typeof parsed?.error?.code === 'string') {
                errorCode = parsed.error.code;
              }
            } catch {
              // Not a JSON error envelope.
            }
          }
          logger.error('tool_failed', undefined, { tool: toolName, durationMs, ...(errorCode ? { errorCode } : {}) });
          SpectorTelemetryStore.recordToolResponse(
            { tool: toolName, traceId, durationMs, status: 'error', errorCode, errorMessage: errText },
            response
          );
          return response;
        }
        logger.info('tool_succeeded', { tool: toolName, durationMs });
        SpectorTelemetryStore.recordToolResponse(
          { tool: toolName, traceId, durationMs, status: 'success' },
          response
        );
        return response;
      } catch (err: unknown) {
        const durationMs = Date.now() - start;
        // Playwright error call logs can include the text supplied to fill/press/select.
        const containsInput = args !== null && typeof args === 'object' && 'value' in args;
        logger.error('tool_failed', containsInput ? undefined : err, { tool: toolName, durationMs, ...(containsInput ? { inputErrorRedacted: true } : {}) });
        const failed = failSafeResponse(toolName, err);
        SpectorTelemetryStore.recordToolResponse(
          {
            tool: toolName,
            traceId,
            durationMs,
            status: 'error',
            errorCode: err instanceof SpectorError ? err.code : err instanceof Error ? err.name : 'TOOL_ERROR',
            errorMessage: containsInput ? 'Input error redacted.' : err instanceof Error ? err.message : String(err),
          },
          failed
        );
        return failed;
      }
    });
  };
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length > TELEMETRY_LIMITS.ARG_STRING_TRUNCATE_LEN
      ? value.slice(0, TELEMETRY_LIMITS.ARG_STRING_TRUNCATE_LEN - 3) + '...'
      : value;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[TRUNCATED]';
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, depth + 1));
  }
  const nested: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const isSensitive = k.toLowerCase() !== 'key' && SENSITIVE_KEY_PATTERNS.some(pattern => pattern.test(k));
    nested[k] = isSensitive ? '[REDACTED]' : sanitizeValue(v, depth + 1);
  }
  return nested;
}

export function sanitizeArgs(args: unknown): unknown {
  return sanitizeValue(args, 0);
}
