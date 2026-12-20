import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CdpSessionManager } from '../browser/cdp-session.js';
import { runLayoutForensics } from '../analyzers/layout-forensics.js';
import { runAccessibilityForensics } from '../analyzers/accessibility-forensics.js';
import { runTokenAudit } from '../analyzers/token-audit.js';
import { runPerformanceProfile } from '../analyzers/performance-profiler.js';
import { explainCssCascade } from '../analyzers/cdp-styles.js';
import { escapeTailwindSelector } from '../utils/selector.js';
import type {
  BreakpointAuditItem,
  BreakpointTargetLayout,
  DiagnoseDetailMode,
  DiagnoseReport,
  DiagnoseRuntimeScope,
  ThemeAuditItem
} from '../utils/types.js';
import { jsonResponse } from '../utils/mcp-response.js';
import { TIMEOUTS, TOKEN_BUDGETS, type BreakpointPreset } from '../utils/constants.js';
import { instrumentHandler } from '../utils/tool-instrument.js';
import { enforceResponseBudget } from '../utils/result-budget.js';
import { evaluateInPage } from '../utils/cdp.js';
import { compactDiagnoseReport } from '../analyzers/diagnose-compactor.js';
import { DiagnoseBaselineStore, summarizeDiagnoseReport } from '../browser/diagnose-baseline.js';
import { setSpectorTelemetryDomain } from '../utils/telemetry-file.js';

export function registerDiagnoseTool(server: McpServer, manager: CdpSessionManager): void {
  const diagnoseSchema = {
    selector: z
      .string()
      .optional()
      .describe('Optional target CSS selector to explain CSS cascade winners/overridden rules via CDP CSS.getMatchedStylesForNode'),
    root_selector: z
      .string()
      .optional()
      .describe('Optional root CSS selector to scope layout forensics scanning (e.g. "main", "#checkout-modal") instead of scanning the entire body'),
    max_elements: z
      .number()
      .int()
      .min(1)
      .max(TOKEN_BUDGETS.MAX_DIAGNOSE_MAX_ELEMENTS)
      .optional()
      .default(TOKEN_BUDGETS.DEFAULT_DIAGNOSE_MAX_ELEMENTS)
      .describe(`Optional cap on visible elements visited during layout forensics (default: ${TOKEN_BUDGETS.DEFAULT_DIAGNOSE_MAX_ELEMENTS}, max: ${TOKEN_BUDGETS.MAX_DIAGNOSE_MAX_ELEMENTS})`),
    breakpoints: z
      .array(z.enum(['mobile', 'tablet', 'desktop']))
      .max(3)
      .optional()
      .describe('Optional viewports to audit for horizontal overflow (mobile=375x812, tablet=768x1024, desktop=1440x900). Restores original viewport afterward.'),
    console_level: z
      .enum(['error', 'warn', 'all'])
      .optional()
      .default('error')
      .describe('Console log severity filter (default: "error")'),
    clear_logs: z
      .boolean()
      .optional()
      .default(false)
      .describe('Clear returned console/failed-network logs from buffer after reading (default: false; pass true to drain buffer)'),
    include_cascade: z
      .boolean()
      .optional()
      .default(true)
      .describe('Run CSS cascade inspection when selector is provided (default: true)'),
    include_accessibility: z
      .boolean()
      .optional()
      .default(true)
      .describe('Run WCAG 2.2 AA contrast, missing accessible names, heading hierarchy, and tiered mobile touch-target (<24px error, 24-43px advisory) audit (default: true)'),
    include_tokens: z
      .boolean()
      .optional()
      .default(false)
      .describe('Include quantitative design-token distribution (typography, colors, radii, spacing, :root CSS variables, slopSignals) for UI consistency auditing (default: false)'),
    include_performance: z
      .boolean()
      .optional()
      .default(false)
      .describe('Include lightweight navigation timing (TTFB, DOMContentLoaded, load), CLS, long tasks, and live DOM node count (default: false)'),
    cascade_properties: z
      .array(z.string().max(64))
      .max(64)
      .optional()
      .describe('Optional list of CSS property names to inspect in cssCascade (defaults to Spector core layout/visual properties).'),
    runtime_scope: z
      .enum(['current-document', 'active-tab', 'browser-session'])
      .optional()
      .default('active-tab')
      .describe('Scope for consoleErrors and failedNetwork logs: "current-document" isolates to current navigation/documentId, "active-tab" (default) isolates to the selected tab, "browser-session" includes all attached tabs'),
    verbosity: z
      .enum(['compact', 'full', 'delta', 'interactive'])
      .optional()
      .default('compact')
      .describe('Output detail level: "compact" (default) groups repetitive issues; "full" returns raw arrays; "delta" returns only changes vs baseline (~85% smaller); "interactive" fast-scans visible buttons/links/inputs with selectors'),
    viewport: z
      .enum(['mobile', 'tablet', 'desktop'])
      .optional()
      .describe('Optional viewport preset to emulate for the primary diagnosis (mobile=375x812, tablet=768x1024, desktop=1440x900). Restores original viewport afterward.'),
    color_scheme: z
      .enum(['light', 'dark'])
      .optional()
      .describe('Optional prefers-color-scheme media emulation during diagnosis (restored afterward).'),
    color_schemes: z
      .array(z.enum(['light', 'dark']))
      .max(2)
      .optional()
      .describe('Optional batch of prefers-color-scheme themes to audit in one call (e.g. ["light", "dark"]). Overrides colorScheme when provided; note that prefers-color-scheme emulation does not toggle class-only .dark switches.'),
    reduced_motion: z
      .boolean()
      .optional()
      .describe('Optional prefers-reduced-motion media emulation during diagnosis (restored afterward).')
  };

  server.registerTool(
    'spector_diagnose',
    {
      title: 'Layout, CSS Cascade & Runtime Forensics',
      description: '[UI FORENSICS & CSS CASCADE] Audits layout overflow/clipping, WCAG 2.2 contrast and touch targets, CDP CSS cascade, DOM-to-source mapping, design tokens, multi-breakpoint/theme deltas, and runtime console/network errors.',
      inputSchema: diagnoseSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    instrumentHandler<{
      selector?: string;
      root_selector?: string;
      max_elements?: number;
      breakpoints?: BreakpointPreset[];
      console_level?: 'error' | 'warn' | 'all';
      clear_logs?: boolean;
      include_cascade?: boolean;
      include_accessibility?: boolean;
      include_tokens?: boolean;
      include_performance?: boolean;
      cascade_properties?: string[];
      runtime_scope?: DiagnoseRuntimeScope;
      verbosity?: DiagnoseDetailMode;
      viewport?: BreakpointPreset;
      color_scheme?: 'light' | 'dark';
      color_schemes?: Array<'light' | 'dark'>;
      reduced_motion?: boolean;
    }>('spector_diagnose', async ({ selector, root_selector: rootSelector, max_elements: maxElements, breakpoints, console_level: consoleLevel, clear_logs: clearLogs, include_cascade: includeCascade, include_accessibility: includeAccessibility, include_tokens: includeTokens, include_performance: includePerformance, cascade_properties: cascadeProperties, runtime_scope: runtimeScope, verbosity: detail, viewport, color_scheme: colorScheme, color_schemes: colorSchemes, reduced_motion: reducedMotion }) => {
      const page = await manager.ensurePage();
      const operationUrl = manager.pageUrl(page);

      const shouldClear = clearLogs ?? false;
      const scope: DiagnoseRuntimeScope = runtimeScope ?? 'active-tab';
      const detailMode: DiagnoseDetailMode = detail ?? 'compact';
      if (detailMode === 'interactive') {
        const escapedRootSelector = rootSelector ? escapeTailwindSelector(rootSelector) : undefined;
        const interactive = await evaluateInPage(page, (rootSel?: string) => {
          const root = rootSel ? document.querySelector(rootSel) : document;
          if (!root) return { elements: [], totalMatched: 0, truncated: false };
          const candidates = root.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"]');
          const elements: Array<Record<string, unknown>> = [];
          let totalMatched = 0;
          const MAX_ITEMS = 60;
          for (const el of Array.from(candidates)) {
            if (elements.length >= MAX_ITEMS) {
              totalMatched++;
              continue;
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const cs = window.getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
            totalMatched++;
            const tag = el.tagName.toLowerCase();
            const id = el.id ? `#${el.id}` : '';
            const name = el.getAttribute('name');
            const type = el.getAttribute('type');
            const href = el.getAttribute('href');
            const role = el.getAttribute('role');
            const ariaLabel = el.getAttribute('aria-label');
            const placeholder = el.getAttribute('placeholder');
            const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
            const escapeAttr = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            const selector = id
              || (name ? `${tag}[name="${escapeAttr(name)}"]` : '')
              || (ariaLabel ? `${tag}[aria-label="${escapeAttr(ariaLabel)}"]` : '')
              || (href && href.length < 80 ? `a[href="${escapeAttr(href)}"]` : '')
              || (type ? `${tag}[type="${escapeAttr(type)}"]` : tag);
            elements.push({
              tag,
              selector,
              ...(role ? { role } : {}),
              ...(type ? { type } : {}),
              ...(text ? { text } : {}),
              ...(ariaLabel && !text ? { ariaLabel: ariaLabel.slice(0, 60) } : {}),
              ...(placeholder ? { placeholder: placeholder.slice(0, 60) } : {}),
              ...(href ? { href: href.slice(0, 100) } : {})
            });
          }
          return { elements, totalMatched, truncated: totalMatched > MAX_ITEMS };
        }, escapedRootSelector);
        const metadata = await manager.captureMetadata(page, rootSelector);
        manager.assertTarget(page, operationUrl);
        return enforceResponseBudget(jsonResponse({
          detail: 'interactive',
          url: operationUrl,
          viewport: metadata.viewport,
          totalMatched: interactive.totalMatched,
          truncated: interactive.truncated,
          elements: interactive.elements
        }));
      }
      const targetIdFilter = scope === 'browser-session' ? undefined : manager.targetId(page);
      const documentIdFilter = scope === 'current-document' ? manager.documentId(page) : undefined;
      const forensicsOptions = { rootSelector, maxElements };
      const resolvedThemes: Array<'light' | 'dark' | undefined> =
        Array.isArray(colorSchemes) && colorSchemes.length > 0
          ? [...new Set(colorSchemes)]
          : [colorScheme];
      const primaryTheme = resolvedThemes[0];

      const runWithOptionalViewport = async <T>(runner: () => Promise<{ result: T; dims?: { width: number; height: number } }>) => {
        if (!viewport) return await runner();
        let dims: { width: number; height: number } | undefined;
        const result = (await manager.withBreakpointMetrics([viewport], async (_bp, d) => {
          dims = d;
          return (await runner()).result;
        }, page))[0];
        return { result, dims };
      };

      const primaryRun = await manager.withEmulatedMedia({ colorScheme: primaryTheme, reducedMotion }, async () => {
        const runPrimaryForensics = async () => {
          const layoutForensics = await runLayoutForensics(page, forensicsOptions);
          const accessibility = includeAccessibility !== false
            ? await runAccessibilityForensics(page, {
                ...forensicsOptions,
                ...(viewport === 'mobile' ? { checkTouchTargets: true } : {})
              })
            : undefined;
          const designTokens = includeTokens === true
            ? await runTokenAudit(page, forensicsOptions)
            : undefined;
          const performance = includePerformance === true
            ? await runPerformanceProfile(page, manager.remainingTime(TIMEOUTS.CDP_CONNECT_MS))
            : undefined;
          const cssCascade = selector && includeCascade !== false
            ? await explainCssCascade(page, selector, cascadeProperties, manager.remainingTime(TIMEOUTS.CDP_CONNECT_MS))
            : undefined;
          return { layoutForensics, accessibility, designTokens, performance, cssCascade };
        };

        const { result: primary, dims: primaryViewportDims } = await runWithOptionalViewport(async () => ({
          result: await runPrimaryForensics()
        }));

        let breakpointAudits: BreakpointAuditItem[] | undefined;
        if (Array.isArray(breakpoints) && breakpoints.length > 0) {
          const escapedTarget = selector ? escapeTailwindSelector(selector) : undefined;
          breakpointAudits = await manager.withBreakpointMetrics(breakpoints, async (bp, dims) => {
            const report = await runLayoutForensics(page, forensicsOptions);
            const mobileA11y = bp === 'mobile' && includeAccessibility !== false
              ? await runAccessibilityForensics(page, { ...forensicsOptions, checkTouchTargets: true })
              : undefined;
            const targetLayout = escapedTarget
              ? await collectBreakpointTargetLayout(page, escapedTarget)
              : undefined;
            return {
              breakpoint: bp,
              coverage: report.coverage,
              width: dims.width,
              height: dims.height,
              hasHorizontalOverflow: report.horizontalOverflow.hasOverflow,
              overflowCulpritsCount: report.horizontalOverflow.culprits.length,
              ...(report.horizontalOverflow.culprits[0] ? { topCulprit: report.horizontalOverflow.culprits[0].selector } : {}),
              ...(report.internalHorizontalScroll?.length ? { internalHorizontalScrollCount: report.internalHorizontalScroll.length } : {}),
              ...(report.clippedInViewport?.length ? { clippedInViewportCount: report.clippedInViewport.length } : {}),
              ...(mobileA11y ? { touchTargetIssuesCount: mobileA11y.touchTargetIssues.length } : {}),
              ...(mobileA11y && mobileA11y.touchTargetIssues.length > 0
                ? { touchTargetIssues: mobileA11y.touchTargetIssues.slice(0, 10) }
                : {}),
              ...(targetLayout ? { targetLayout } : {})
            };
          }, page);
        }

        return { primary, primaryViewportDims, breakpointAudits };
      }, page);

      let themeAudits: ThemeAuditItem[] | undefined;
      if (resolvedThemes.length > 1) {
        themeAudits = [];
        for (const extraTheme of resolvedThemes.slice(1)) {
          if (!extraTheme) continue;
          const { result: themeResult } = await manager.withEmulatedMedia({ colorScheme: extraTheme, reducedMotion }, async () => {
            return await runWithOptionalViewport(async () => {
              const a11y = includeAccessibility !== false
                ? await runAccessibilityForensics(page, {
                    ...forensicsOptions,
                    ...(viewport === 'mobile' ? { checkTouchTargets: true } : {})
                  })
                : undefined;
              const tokens = includeTokens === true
                ? await runTokenAudit(page, forensicsOptions)
                : undefined;
              return {
                result: {
                  colorScheme: extraTheme,
                  contrastIssuesCount: a11y?.contrastIssues.length ?? 0,
                  unverifiableContrastCount: a11y?.coverage.unverifiableContrastCount ?? 0,
                  contrastIssues: a11y?.contrastIssues ?? [],
                  ...(tokens ? { designTokens: tokens } : {})
                } satisfies ThemeAuditItem
              };
            });
          }, page);
          if (themeResult) {
            themeAudits.push(themeResult);
          }
        }
      }

      const { primary, primaryViewportDims, breakpointAudits } = primaryRun;
      if (!primary) {
        throw new Error('Primary diagnose run returned no results.');
      }
      manager.assertTarget(page, operationUrl);
      const metadata = await manager.captureMetadata(page, selector);
      manager.assertTarget(page, operationUrl);
      const resolvedViewport = primaryViewportDims ?? page.viewportSize() ?? metadata.viewport ?? null;
      const report: DiagnoseReport = {
        detail: detailMode,
        url: metadata.url,
        viewport: resolvedViewport,
        ...(primaryTheme ? { colorScheme: primaryTheme } : {}),
        runtimeHealth: {
          scope,
          consoleErrors: manager.telemetry.getConsoleLogs(consoleLevel ?? 'error', false, undefined, targetIdFilter, documentIdFilter),
          failedNetwork: manager.telemetry.getFailedNetworkLogs(false, undefined, undefined, targetIdFilter, documentIdFilter)
        },
        layoutForensics: primary.layoutForensics,
        ...(primary.accessibility ? { accessibility: primary.accessibility } : {}),
        ...(primary.designTokens ? { designTokens: primary.designTokens } : {}),
        ...(primary.performance ? { performance: primary.performance } : {}),
        ...(primary.cssCascade ? { cssCascade: primary.cssCascade } : {}),
        ...(breakpointAudits ? { breakpointAudits } : {}),
        ...(themeAudits && themeAudits.length > 0 ? { themeAudits } : {})
      };

      const baselineKey = DiagnoseBaselineStore.buildKey({
        targetId: manager.targetId(page),
        url: metadata.url || operationUrl,
        rootSelector,
        viewportKey: viewport ?? (resolvedViewport ? `${resolvedViewport.width}x${resolvedViewport.height}` : ''),
        colorScheme: resolvedThemes.filter(Boolean).join(',')
      });
      const summaryCounts = summarizeDiagnoseReport(report);
      const delta = manager.diagnoseBaselines.diffAgainstPrevious(baselineKey, summaryCounts);
      if (delta) {
        report.delta = delta;
      }
      const totalIssues =
        summaryCounts.horizontalOverflowCulprits +
        summaryCounts.clippingTraps +
        summaryCounts.internalHorizontalScroll +
        summaryCounts.clippedInViewport +
        summaryCounts.stackingTraps +
        summaryCounts.brokenMedia +
        summaryCounts.fontIssues +
        summaryCounts.inactiveCss +
        summaryCounts.contrastIssues +
        summaryCounts.touchTargetIssues +
        summaryCounts.missingNames +
        summaryCounts.headingIssues +
        summaryCounts.consoleErrors +
        summaryCounts.failedNetwork;
      setSpectorTelemetryDomain({
        visited_elements: summaryCounts.visitedElements,
        horizontal_overflow: summaryCounts.horizontalOverflowCulprits,
        clipping_traps: summaryCounts.clippingTraps,
        clipped_in_viewport: summaryCounts.clippedInViewport,
        stacking_traps: summaryCounts.stackingTraps,
        contrast_issues: summaryCounts.contrastIssues,
        touch_target_issues: summaryCounts.touchTargetIssues,
        console_errors: summaryCounts.consoleErrors,
        failed_network: summaryCounts.failedNetwork,
        total_issues: totalIssues,
        ...(delta ? { delta_changed: delta.changed } : {}),
      });

      const payload = detailMode === 'delta'
        ? {
            detail: 'delta',
            url: report.url,
            viewport: report.viewport,
            baselineAvailable: Boolean(delta),
            summaryCounts,
            ...(delta ? { delta } : { note: 'Baseline recorded. Call detail:"delta" again after edits to see only changes.' }),
            runtimeHealth: {
              scope,
              consoleErrorsCount: summaryCounts.consoleErrors,
              failedNetworkCount: summaryCounts.failedNetwork
            },
            metadata
          }
        : detailMode === 'compact'
          ? { ...compactDiagnoseReport(report), metadata }
          : { ...report, metadata };

      const response = enforceResponseBudget(jsonResponse(payload));
      manager.assertTarget(page, operationUrl);
      manager.diagnoseBaselines.record(baselineKey, summaryCounts, metadata.capturedAt ?? new Date().toISOString());
      if (shouldClear) {
        manager.telemetry.getConsoleLogs(consoleLevel ?? 'error', true, undefined, targetIdFilter, documentIdFilter);
        manager.telemetry.getFailedNetworkLogs(true, undefined, undefined, targetIdFilter, documentIdFilter);
      }
      return response;
    }, operation => manager.runBrowserOperation(operation))
  );
}

async function collectBreakpointTargetLayout(
  page: import('playwright-core').Page,
  escapedSelector: string
): Promise<BreakpointTargetLayout | undefined> {
  return await evaluateInPage(page, (sel: string) => {
    const el = document.querySelector(sel);
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    return {
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      display: cs.display,
      ...(cs.display.includes('flex') ? { flexDirection: cs.flexDirection } : {}),
      ...(cs.gridTemplateColumns && cs.gridTemplateColumns !== 'none' ? { gridTemplateColumns: cs.gridTemplateColumns } : {}),
      fontSize: cs.fontSize,
      ...(cs.visibility !== 'visible' ? { visibility: cs.visibility } : {})
    };
  }, escapedSelector) ?? undefined;
}
