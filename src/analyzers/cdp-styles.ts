import type { CDPSession, Page } from 'playwright-core';
import type { CssCascadeEntry, CssCascadeReport, PseudoStateDelta } from '../utils/types.js';
import { TIMEOUTS } from '../utils/constants.js';
import { escapeTailwindSelector } from '../utils/selector.js';
import { SpectorError } from '../utils/mcp-response.js';
import { evaluateInPage, withCdpSession } from '../utils/cdp.js';

const PSEUDO_TRACKED_PROPS = [
  'backgroundColor',
  'color',
  'borderColor',
  'borderTopColor',
  'boxShadow',
  'transform',
  'opacity',
  'outlineColor',
  'outlineWidth',
  'textDecorationColor',
  'scale'
] as const;

const DEFAULT_CASCADE_PROPERTIES = [
  'display',
  'position',
  'z-index',
  'width',
  'height',
  'max-width',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'gap',
  'grid-template-columns',
  'overflow',
  'color',
  'background-color',
  'border-radius',
  'box-shadow',
  'transform',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'flex-direction',
  'justify-content',
  'align-items',
  'opacity',
  'visibility'
] as const;

async function resolveNodeId(cdp: CDPSession, escapedSelector: string): Promise<number> {
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: escapedSelector
  });
  return nodeId;
}

export async function extractPseudoStateDelta(
  page: Page,
  selector: string,
  pseudoState: ':hover' | ':focus-visible' = ':hover',
  timeoutMs: number = TIMEOUTS.CDP_CONNECT_MS
): Promise<PseudoStateDelta | undefined> {
  const escaped = escapeTailwindSelector(selector);
  const cdpPseudo = pseudoState === ':focus-visible' ? 'focus-visible' : 'hover';

  const readSnapshot = async () => {
    return await evaluateInPage(
      page,
      ({ sel, props }) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        // Finish finite CSS transitions so the delta describes endpoint styles, including transition-delay.
        for (const animation of el.getAnimations()) {
          if (animation instanceof CSSTransition) animation.finish();
        }
        const cs = window.getComputedStyle(el);
        const values: Record<string, string> = {};
        for (const p of props) {
          values[p] = String((cs as unknown as Record<string, unknown>)[p] ?? '');
        }
        return {
          values,
          transition: {
            property: cs.transitionProperty,
            duration: cs.transitionDuration,
            timingFunction: cs.transitionTimingFunction
          }
        };
      },
      { sel: escaped, props: [...PSEUDO_TRACKED_PROPS] },
      { timeoutMs }
    );
  };

  const snapshots = await withCdpSession(page, timeoutMs, `extractPseudoStateDelta(${pseudoState})`, async (cdp) => {
    // Clear lingering click hover before reading the resting baseline so normal vs active styles separate cleanly.
    if (pseudoState === ':hover') {
      await cdp
        .send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: -1,
          y: -1
        })
        .catch(() => {});
    }

    const baseline = await readSnapshot();
    if (!baseline) return null;

    const nodeId = await resolveNodeId(cdp, escaped);
    if (!nodeId) return null;

    try {
      await cdp.send('CSS.forcePseudoState', {
        nodeId,
        forcedPseudoClasses: [cdpPseudo]
      });
      const after = await readSnapshot();
      return after ? { baseline, after } : null;
    } finally {
      await cdp
        .send('CSS.forcePseudoState', {
          nodeId,
          forcedPseudoClasses: []
        })
        .catch(() => {});
    }
  });

  if (!snapshots) return undefined;
  const { baseline, after: afterSnapshot } = snapshots;

  const changes: Record<string, { normal: string; active: string }> = {};
  for (const prop of PSEUDO_TRACKED_PROPS) {
    const before = baseline.values[prop];
    const after = afterSnapshot.values[prop];
    if (before !== undefined && after !== undefined && before !== after) {
      changes[prop] = { normal: before, active: after };
    }
  }

  const hasTransition =
    baseline.transition.duration &&
    baseline.transition.duration !== '0s' &&
    baseline.transition.property !== 'none';

  if (Object.keys(changes).length === 0 && !hasTransition) {
    return undefined;
  }

  return {
    pseudoState,
    changes,
    ...(hasTransition ? { transition: baseline.transition } : {})
  };
}

interface CascadeDeclaration {
  value: string;
  source: string;
  important: boolean;
  isInline: boolean;
  order: number;
  layerOrder: number;
}

function normalizeLayerName(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed === '<anonymous>' ? '' : trimmed;
}

interface CdpLayerNode {
  name?: string;
  order: number;
  subLayers?: CdpLayerNode[];
}

interface CdpCssProperty {
  name?: string;
  value?: string;
  disabled?: boolean;
  parsedOk?: boolean;
  important?: boolean;
}

interface CdpCssStyle {
  cssProperties?: CdpCssProperty[];
}

interface CdpRuleMatch {
  rule?: {
    origin?: string;
    supports?: Array<{ active?: boolean }>;
    media?: Array<{ mediaList?: Array<{ active?: boolean }> }>;
    selectorList?: { text?: string };
    layers?: Array<{ text?: string; name?: string }>;
    style?: CdpCssStyle;
  };
}

interface CdpMatchedStylesResult {
  matchedCSSRules?: CdpRuleMatch[];
  inlineStyle?: CdpCssStyle;
  pseudoElements?: Array<{
    pseudoType?: string;
    matches?: CdpRuleMatch[];
  }>;
}

async function buildLayerOrderMap(cdp: CDPSession, nodeId: number, rules: CdpRuleMatch[]): Promise<Map<string, number>> {
  const layerOrders = new Map<string, number>();
  if (!rules?.some((entry) => entry.rule?.layers?.length)) {
    return layerOrders;
  }
  const { rootLayer } = await cdp.send('CSS.getLayersForNode', { nodeId });
  const visit = (layer: CdpLayerNode, parent: string, hasParent: boolean) => {
    const name = normalizeLayerName(layer.name);
    const path = hasParent ? `${parent}.${name}` : name;
    layerOrders.set(path, layer.order);
    for (const child of layer.subLayers || []) visit(child, path, true);
  };
  for (const layer of rootLayer?.subLayers || []) visit(layer, '', false);
  return layerOrders;
}

// CDP may supply both authored and expanded copies of the same declaration.
function dedupeStyleDeclarations(style?: CdpCssStyle): Array<CdpCssProperty & { name: string; value: string }> {
  const seen = new Set<string>();
  return [...(style?.cssProperties || [])].reverse().filter((prop): prop is CdpCssProperty & { name: string; value: string } => {
    if (!prop.name || !prop.value || prop.disabled || prop.parsedOk === false) return false;
    const key = `${prop.name.toLowerCase()}|${prop.value.replace(/\s*!important\s*$/i, '').trim()}|${Boolean(prop.important)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).reverse();
}

function collectMatchedDeclarations(
  matchedCSSRules: CdpRuleMatch[] | undefined,
  trackedSet: Set<string>,
  layerOrders: Map<string, number>,
  inlineStyle?: CdpCssStyle
): Map<string, CascadeDeclaration[]> {
  const byProp = new Map<string, CascadeDeclaration[]>();
  let order = 0;

  const pushDecl = (propName: string, value: string, source: string, important: boolean, isInline: boolean, layerOrder: number) => {
    const name = propName.toLowerCase();
    if (!trackedSet.has(name)) return;
    const list = byProp.get(name) || [];
    list.push({ value, source, important, isInline, order: ++order, layerOrder });
    byProp.set(name, list);
  };

  for (const entry of matchedCSSRules || []) {
    const rule = entry.rule;
    if (!rule || rule.origin === 'user-agent') continue;
    if (rule.supports?.some((condition) => condition.active === false)) continue;
    if (rule.media?.some((media) => media.mediaList?.length && !media.mediaList.some((query) => query.active))) continue;
    const selectorText = rule.selectorList?.text || '(rule)';
    const originTag = rule.origin && rule.origin !== 'regular' ? ` [${rule.origin}]` : '';
    const hasLayers = Array.isArray(rule.layers) && rule.layers.length > 0;
    const layerNames = (rule.layers || []).map((layer) => normalizeLayerName(layer?.text ?? layer?.name));
    const forwardPath = layerNames.join('.');
    const reversePath = [...layerNames].reverse().join('.');
    const matchedPath = layerOrders.has(forwardPath)
      ? forwardPath
      : layerOrders.has(reversePath)
        ? reversePath
        : forwardPath;
    const layerOrder = hasLayers
      ? (layerOrders.get(matchedPath) ?? Number.POSITIVE_INFINITY)
      : Number.POSITIVE_INFINITY;
    const displayNames = layerNames.map((n: string) => n || '(anonymous)');
    const layerDisplay = hasLayers
      ? (layerOrders.has(forwardPath)
          ? displayNames.join('.')
          : layerOrders.has(reversePath)
            ? [...displayNames].reverse().join('.')
            : displayNames.join('.'))
      : '';
    const sourceLabel = `${selectorText}${originTag}${layerDisplay ? ` [layer: ${layerDisplay}]` : ''}`;
    for (const prop of dedupeStyleDeclarations(rule.style)) {
      pushDecl(prop.name, prop.value, sourceLabel, Boolean(prop.important), false, layerOrder);
    }
  }

  if (inlineStyle?.cssProperties) {
    for (const prop of dedupeStyleDeclarations(inlineStyle)) {
      pushDecl(prop.name, prop.value, 'element.style (inline)', Boolean(prop.important), true, Number.POSITIVE_INFINITY);
    }
  }

  return byProp;
}

function rankDeclarationsByProperty(
  byProp: Map<string, CascadeDeclaration[]>,
  computedValues?: Map<string, string>
): Record<string, CssCascadeEntry> {
  const resultProps: Record<string, CssCascadeEntry> = {};

  for (const [propName, candidates] of byProp.entries()) {
    if (candidates.length === 0) continue;

    const sorted = [...candidates].sort((a, b) => {
      if (a.important !== b.important) return a.important ? -1 : 1;
      if (a.isInline !== b.isInline) return a.isInline ? -1 : 1;
      if (a.layerOrder !== b.layerOrder) {
        // Important declarations reverse layer priority, including the implicit unlayered scope.
        return a.important ? a.layerOrder - b.layerOrder : b.layerOrder - a.layerOrder;
      }
      return b.order - a.order;
    });

    const winner = sorted[0];
    if (!winner) continue;
    const computedValue = computedValues?.get(propName);
    if (/^(revert|revert-layer)\s*(?:!important)?$/i.test(winner.value.trim())) {
      resultProps[propName] = {
        resolution: 'partial',
        ...(computedValue !== undefined ? { computedValue } : {}),
        limitation: 'Cascade rollback provenance is not resolved; computedValue is observed from Chrome.',
        authoredDeclarations: sorted.map(({ value, source, important }) => ({ value, source, important })),
        overridden: []
      };
      continue;
    }

    const seenOverridden = new Set<string>();
    const overridden: CssCascadeEntry['overridden'] = [];
    for (const loser of sorted.slice(1)) {
      if (loser.source === winner.source && loser.value === winner.value && loser.important === winner.important) {
        continue;
      }
      let reason = 'lower specificity or earlier rule order';
      if (winner.important && !loser.important) {
        reason = 'overridden by !important';
      } else if (winner.isInline && !loser.isInline) {
        reason = 'overridden by inline style';
      } else if (winner.layerOrder !== loser.layerOrder) {
        reason = winner.important ? 'overridden by earlier important cascade layer' : 'overridden by higher cascade layer';
      }
      const dedupeKey = `${loser.source}|${loser.value}|${reason}`;
      if (seenOverridden.has(dedupeKey)) continue;
      seenOverridden.add(dedupeKey);
      overridden.push({ value: loser.value, source: loser.source, reason });
    }

    resultProps[propName] = {
      resolution: 'ranked',
      ...(computedValue !== undefined ? { computedValue } : {}),
      winningValue: winner.value,
      winningSource: winner.source,
      ...(winner.important ? { important: true } : {}),
      overridden
    };
  }

  return resultProps;
}

const FALLBACK_COMPUTED_PROPERTIES = [
  'display',
  'position',
  'width',
  'height',
  'padding',
  'margin',
  'overflow',
  'color',
  'background-color',
  'font-size'
] as const;

export async function explainCssCascade(
  page: Page,
  selector: string,
  properties?: string[],
  timeoutMs: number = TIMEOUTS.CDP_CONNECT_MS
): Promise<CssCascadeReport> {
  const escaped = escapeTailwindSelector(selector);
  const trackedSet = new Set(
    (properties && properties.length > 0 ? properties : [...DEFAULT_CASCADE_PROPERTIES]).map(p => p.toLowerCase())
  );

  return await withCdpSession(page, timeoutMs, 'explainCssCascade', async (cdp) => {
    const nodeId = await resolveNodeId(cdp, escaped);
    if (!nodeId) {
      throw new SpectorError('ELEMENT_NOT_READY', `Element not found for CSS cascade selector "${selector}".`);
    }

    const matched = (await cdp.send('CSS.getMatchedStylesForNode', { nodeId })) as CdpMatchedStylesResult;
    const computed = await cdp.send('CSS.getComputedStyleForNode', { nodeId });
    const computedValues = new Map<string, string>(
      (computed.computedStyle || []).map((property: { name: string; value: string }) => [property.name, property.value])
    );

    const allRules: CdpRuleMatch[] = [
      ...(matched.matchedCSSRules || []),
      ...((matched.pseudoElements || []).flatMap((pe) => pe.matches || []))
    ];
    const layerOrders = await buildLayerOrderMap(cdp, nodeId, allRules);

    const byProp = collectMatchedDeclarations(matched.matchedCSSRules, trackedSet, layerOrders, matched.inlineStyle);
    const resultProps = rankDeclarationsByProperty(byProp, computedValues);

    const pseudoElements: NonNullable<CssCascadeReport['pseudoElements']> = {};
    for (const pseudoEntry of matched.pseudoElements || []) {
      const pseudoType = pseudoEntry.pseudoType;
      if (pseudoType !== 'before' && pseudoType !== 'after') continue;
      const pseudoByProp = collectMatchedDeclarations(pseudoEntry.matches, trackedSet, layerOrders);
      const ranked = rankDeclarationsByProperty(pseudoByProp);
      if (Object.keys(ranked).length > 0) {
        pseudoElements[pseudoType as 'before' | 'after'] = ranked;
      }
    }

    const hasMatchedProps = Object.keys(resultProps).length > 0;
    let computedSummary: Record<string, string> | undefined;
    if (!hasMatchedProps && computedValues.size > 0) {
      const summaryProps = properties && properties.length > 0
        ? properties.map(p => p.toLowerCase())
        : [...FALLBACK_COMPUTED_PROPERTIES];
      const summary: Record<string, string> = {};
      for (const prop of summaryProps) {
        const val = computedValues.get(prop);
        if (val !== undefined) summary[prop] = val;
      }
      if (Object.keys(summary).length > 0) {
        computedSummary = summary;
      }
    }

    return {
      selector,
      properties: resultProps,
      ...(!hasMatchedProps
        ? {
            note: 'No direct author CSS rules matched tracked properties on this element; showing observed computed values.',
            ...(computedSummary ? { computedSummary } : {})
          }
        : {}),
      ...(Object.keys(pseudoElements).length > 0 ? { pseudoElements } : {})
    };
  });
}
