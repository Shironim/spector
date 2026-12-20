import type { BrowserContext, Page } from 'playwright-core';
import type { ActiveTabInfo, TabInfo, TabSelectCriteria } from '../utils/types.js';
import { TIMEOUTS } from '../utils/constants.js';
import { SpectorError } from '../utils/mcp-response.js';
import { logger } from '../utils/logger.js';
import type { BrowserOperationEngine } from './operation-engine.js';
import type { TelemetryStore } from './telemetry-store.js';

export interface PageTabEntry {
  page: Page;
  targetId: string;
  title: string;
  url: string;
}

type TabMatcher = {
  key: keyof TabSelectCriteria;
  matches: (criteria: TabSelectCriteria, tabs: PageTabEntry[]) => Promise<PageTabEntry | undefined>;
};

const TAB_MATCHERS: ReadonlyArray<TabMatcher> = [
  {
    key: 'index',
    matches: async (criteria, tabs) => {
      const idx = criteria.index!;
      if (idx < 0 || idx >= tabs.length) {
        throw new SpectorError('TAB_NOT_FOUND', `Tab index ${idx} is out of bounds (0-${tabs.length - 1}).`);
      }
      return tabs[idx];
    }
  },
  {
    key: 'url',
    matches: async (criteria, tabs) => {
      const rawQuery = criteria.url!.trim();
      if (!rawQuery) return undefined;
      if (rawQuery.includes('*')) {
        const collapsed = rawQuery.replace(/\*+/g, '*');
        const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        const globRe = new RegExp(escaped, 'i');
        return tabs.find(t => globRe.test(t.url));
      }
      const needle = rawQuery.toLowerCase();
      return tabs.find(t => t.url.toLowerCase().includes(needle));
    }
  },
  {
    key: 'title',
    matches: async (criteria, tabs) => {
      const titleQuery = criteria.title!.trim().toLowerCase();
      if (!titleQuery) return undefined;
      return tabs.find(t => t.title.toLowerCase().includes(titleQuery));
    }
  },
  {
    key: 'latest',
    matches: async (_criteria, tabs) => tabs[tabs.length - 1]
  }
];

const BLOCKED_METADATA_HOSTS = new Set([
  '0.0.0.0',
  '::',
  '[::]',
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'fd00:ec2::254',
  '[fd00:ec2::254]'
]);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

function isBlockedIpv4(ip: string): boolean {
  if (ip === '0.0.0.0') return true;
  if (ip.startsWith('169.254.')) return true;
  return BLOCKED_METADATA_HOSTS.has(ip);
}

function isBlockedIpv6(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const lower = bare.toLowerCase();
  if (lower === '::' || lower === 'fd00:ec2::254') return true;
  // Link-local IPv6 fe80::/10 (fe80:: - febf::)
  if (/^fe[89ab][0-9a-f]?:/i.test(lower)) return true;
  return false;
}

function extractMappedIpv4(hostname: string): string | null {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const lower = bare.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1]!;
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function parseAllowedOrigins(raw?: string): Set<string> | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const origins = new Set<string>();
  for (const entry of value.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      origins.add(new URL(trimmed).origin.toLowerCase());
    } catch {
      origins.add(trimmed.toLowerCase().replace(/\/+$/, ''));
    }
  }
  return origins.size > 0 ? origins : undefined;
}

export function validateNavigationUrl(rawUrl: string, currentUrl?: string, allowedOriginsEnv?: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new SpectorError('INVALID_TOOL_INPUT', 'url is required when action is "navigate".');
  }

  let base: string | undefined;
  let currentParsed: URL | undefined;
  if (currentUrl) {
    try {
      const candidate = new URL(currentUrl);
      if (candidate.protocol === 'http:' || candidate.protocol === 'https:') {
        base = candidate.toString();
        currentParsed = candidate;
      }
    } catch {
      // Ignore non-parseable currentUrl.
    }
  }

  let parsed: URL;
  try {
    parsed = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    throw new SpectorError('INVALID_TOOL_INPUT', `Invalid navigation URL "${rawUrl}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SpectorError(
      'NAVIGATION_DENIED',
      `Protocol "${parsed.protocol}" is not allowed for spector_tabs navigation.`
    );
  }

  const host = normalizeHost(parsed.hostname);
  const mappedIpv4 = extractMappedIpv4(host);
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    isBlockedIpv4(host) ||
    isBlockedIpv6(host) ||
    (mappedIpv4 !== null && isBlockedIpv4(mappedIpv4))
  ) {
    throw new SpectorError(
      'NAVIGATION_DENIED',
      `Navigation to internal metadata host "${host}" is blocked.`
    );
  }

  const isLocalDevHost =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost') ||
    host.endsWith('.test') ||
    host.endsWith('.local');

  const isSameOrigin = Boolean(currentParsed && parsed.origin === currentParsed.origin);
  const allowedOrigins = parseAllowedOrigins(allowedOriginsEnv ?? process.env.SPECTOR_ALLOWED_ORIGINS);

  if (allowedOrigins && !isLocalDevHost && !isSameOrigin && !allowedOrigins.has(parsed.origin.toLowerCase())) {
    throw new SpectorError(
      'NAVIGATION_DENIED',
      `Navigation to external origin "${parsed.origin}" is blocked by SPECTOR_ALLOWED_ORIGINS.`
    );
  }

  return parsed.toString();
}

export interface TabNavigatorDeps {
  ensurePage: () => Promise<Page>;
  ensureContext: () => Promise<BrowserContext>;
  getActivePage: () => Page | null;
  setActivePage: (page: Page | null) => void;
  pageUrl: (page: Page) => string;
  targetId: (page: Page) => string;
  resolvePageInfo: (page: Page) => Promise<{ targetId: string; type: string; title: string; url: string }>;
  setupPageListeners: (page: Page) => Promise<void>;
  operations: BrowserOperationEngine;
  telemetry: TelemetryStore;
}

export class TabNavigator {
  public constructor(private readonly deps: TabNavigatorDeps) {}

  public async getPageTabs(context: BrowserContext): Promise<PageTabEntry[]> {
    const pages = context.pages();
    const tabs: PageTabEntry[] = [];
    for (const p of pages) {
      if (p.isClosed()) continue;
      try {
        const info = await this.deps.resolvePageInfo(p);
        if (info.type !== 'page') continue;
        tabs.push({
          page: p,
          targetId: info.targetId,
          title: info.title,
          url: info.url
        });
      } catch {
        // Tab closed while iterating open contexts.
      }
    }
    return tabs;
  }

  public async listTabs(): Promise<TabInfo[]> {
    const context = await this.deps.ensureContext();
    const tabs = await this.getPageTabs(context);
    const activePage = this.deps.getActivePage();
    return tabs.map((t, index) => ({
      targetId: t.targetId,
      index,
      title: t.title,
      url: t.url,
      isActive: t.page === activePage
    }));
  }

  public async selectTab(criteria: TabSelectCriteria): Promise<ActiveTabInfo> {
    const context = await this.deps.ensureContext();
    const tabs = await this.getPageTabs(context);
    if (tabs.length === 0) {
      throw new SpectorError('TAB_NOT_FOUND', 'No open tabs found in the browser.');
    }

    const activeMatchers = TAB_MATCHERS.filter(m =>
      m.key === 'latest' ? criteria.latest === true : criteria[m.key] !== undefined
    );
    if (activeMatchers.length === 0) {
      throw new SpectorError('INVALID_TOOL_INPUT', 'Provide at least one tab criterion: index, url, title, or latest: true.');
    }

    let warning: string | undefined;
    if (activeMatchers.length > 1) {
      const names = activeMatchers.map(m => m.key);
      warning = `Multiple tab selection criteria provided (${names.join(', ')}). Evaluated by priority order: ${names[0]} took precedence.`;
      logger.warn('select_tab_multi_criteria', { provided: names, selectedBy: names[0] });
    }

    const activeMatcher = activeMatchers[0];
    if (!activeMatcher) {
      throw new SpectorError('INVALID_TOOL_INPUT', 'Provide at least one tab criterion: index, url, title, or latest: true.');
    }
    const targetTab = await activeMatcher.matches(criteria, tabs);
    if (!targetTab) {
      throw new SpectorError('TAB_NOT_FOUND', `Target tab matching criteria ${JSON.stringify(criteria)} was not found.`);
    }

    await targetTab.page.bringToFront();
    this.deps.setActivePage(targetTab.page);
    await this.deps.setupPageListeners(targetTab.page);
    const activeInfo = await this.deps.resolvePageInfo(targetTab.page);

    return {
      title: activeInfo.title,
      url: activeInfo.url,
      viewport: targetTab.page.viewportSize(),
      ...(warning ? { warning } : {})
    };
  }

  public async navigateTab(options: {
    url: string;
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
    openInNewTab?: boolean;
    timeoutMs?: number;
    clearLogsOnNavigate?: boolean;
  }): Promise<ActiveTabInfo> {
    const currentPage = await this.deps.ensurePage();
    const currentUrl = this.deps.pageUrl(currentPage);
    const resolvedUrl = validateNavigationUrl(options.url, currentUrl);
    const waitUntil = options.waitUntil ?? 'load';
    const timeout = options.timeoutMs ?? TIMEOUTS.NAVIGATION_DEFAULT_MS;
    const clearLogsOnNavigate = options.clearLogsOnNavigate ?? true;

    if (options.openInNewTab) {
      const context = await this.deps.ensureContext();
      const newPage = await context.newPage();
      this.deps.setActivePage(newPage);
      try {
        await this.deps.setupPageListeners(newPage);
        await this.deps.operations.run(
          newPage,
          async () => {
            await newPage.goto(resolvedUrl, { waitUntil, timeout });
            await this.deps.resolvePageInfo(newPage).catch(() => {});
            const landedUrl = this.deps.pageUrl(newPage);
            if (landedUrl && landedUrl !== 'about:blank') {
              validateNavigationUrl(landedUrl, currentUrl);
            }
            if (waitUntil === 'domcontentloaded') {
              await new Promise(resolve => setTimeout(resolve, TIMEOUTS.SETTLING_DELAY_MS));
            }
          },
          { allowNavigation: true, timeoutMs: timeout }
        );
        await newPage.bringToFront();
        await this.deps.setupPageListeners(newPage);
        const info = await this.deps.resolvePageInfo(newPage);
        return { title: info.title, url: info.url, viewport: newPage.viewportSize() };
      } catch (error) {
        if (this.deps.getActivePage() === newPage) {
          this.deps.setActivePage(!currentPage.isClosed() ? currentPage : null);
        }
        await newPage.close().catch(() => {});
        throw error;
      }
    }

    if (clearLogsOnNavigate) {
      this.deps.telemetry.clearForTarget(this.deps.targetId(currentPage));
    }

    await this.deps.operations.run(
      currentPage,
      async () => {
        await currentPage.goto(resolvedUrl, { waitUntil, timeout });
        await this.deps.resolvePageInfo(currentPage).catch(() => {});
        const landedUrl = this.deps.pageUrl(currentPage);
        if (landedUrl && landedUrl !== 'about:blank') {
          validateNavigationUrl(landedUrl, currentUrl);
        }
        if (waitUntil === 'domcontentloaded') {
          await new Promise(resolve => setTimeout(resolve, TIMEOUTS.SETTLING_DELAY_MS));
        }
      },
      { allowNavigation: true, timeoutMs: timeout }
    );
    await this.deps.setupPageListeners(currentPage);
    const info = await this.deps.resolvePageInfo(currentPage);
    return { title: info.title, url: info.url, viewport: currentPage.viewportSize() };
  }

  public async reloadTab(options: {
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
    timeoutMs?: number;
    clearLogsOnNavigate?: boolean;
  } = {}): Promise<ActiveTabInfo> {
    const page = await this.deps.ensurePage();
    const waitUntil = options.waitUntil ?? 'load';
    const timeout = options.timeoutMs ?? TIMEOUTS.NAVIGATION_DEFAULT_MS;
    const clearLogsOnNavigate = options.clearLogsOnNavigate ?? true;

    if (clearLogsOnNavigate) {
      this.deps.telemetry.clearForTarget(this.deps.targetId(page));
    }

    await this.deps.operations.run(
      page,
      async () => {
        await page.reload({ waitUntil, timeout });
      },
      { allowNavigation: true, timeoutMs: timeout }
    );
    await this.deps.setupPageListeners(page);
    const info = await this.deps.resolvePageInfo(page);
    return { title: info.title, url: info.url, viewport: page.viewportSize() };
  }
}
