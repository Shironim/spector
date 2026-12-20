import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CdpSessionManager } from '../browser/cdp-session.js';
import { jsonResponse } from '../utils/mcp-response.js';
import { instrumentHandler } from '../utils/tool-instrument.js';

export function registerSessionTools(
  server: McpServer,
  manager: CdpSessionManager
): void {
  const attachSchema = {
    cdp_url: z
      .string()
      .optional()
      .default('http://localhost:9222')
      .describe('Chrome remote debugging endpoint on localhost (e.g. "http://localhost:9222", "auto" for isolated per-window port/profile, or "shared" for 1 shared Chromium process with an isolated BrowserContext per window)'),
    auto_select_active_tab: z
      .boolean()
      .optional()
      .default(true)
      .describe('On first connection select the last tab in context order. Reattach preserves the selected target.'),
    auto_launch: z
      .boolean()
      .optional()
      .default(true)
      .describe('Automatically launch Chrome with remote debugging port enabled if not already running (default: true)'),
    headless: z
      .boolean()
      .optional()
      .describe('Launch Chrome in headless mode (--headless=new) when auto_launch spawns a new instance. Defaults to auto-detecting headless on Linux when DISPLAY/WAYLAND_DISPLAY is unset.'),
    session_id: z
      .string()
      .optional()
      .describe('Optional workspace or window identifier to isolate the Chrome user-data-dir profile across parallel windows.')
  };

  server.registerTool(
    'spector_attach',
    {
      title: 'Attach to Physical Chrome (CDP)',
      description: '[LIFECYCLE: CONNECT CHROME] Connects Spector to Google Chrome via Chrome DevTools Protocol (CDP), preserving cookies, auth sessions, and local domains.',
      inputSchema: attachSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    instrumentHandler<{ cdp_url?: string; auto_select_active_tab?: boolean; auto_launch?: boolean; headless?: boolean; session_id?: string }>(
      'spector_attach',
      async ({ cdp_url: cdpUrl, auto_select_active_tab: autoSelectActiveTab, auto_launch: autoLaunch, headless, session_id: sessionId }) => {
        const result = await manager.attach(cdpUrl, autoSelectActiveTab ?? true, autoLaunch ?? true, headless, sessionId);
        return jsonResponse({
          status: 'connected',
          ...(result.cdpUrl ? { cdpUrl: result.cdpUrl } : {}),
          ...(result.isolatedContext ? { isolatedContext: true } : {}),
          activeTab: {
            title: result.title,
            url: result.url,
            viewport: result.viewport
          }
        });
      }
    )
  );

  const tabsSchema = {
    action: z
      .enum(['list', 'select', 'navigate', 'reload'])
      .optional()
      .describe('"list" lists open tabs; "select" switches active tab; "navigate" loads a localhost/same-origin URL (or relative path); "reload" reloads the active tab (defaults to "select" when index/url/title/latest is provided, otherwise "list")'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Target tab index (from spector_tabs action:"list" output) when action is "select"'),
    url: z
      .string()
      .optional()
      .describe('Target URL substring/glob for action:"select", or absolute/relative http/https URL for action:"navigate" (metadata hosts blocked; restricted to SPECTOR_ALLOWED_ORIGINS when configured)'),
    title: z
      .string()
      .optional()
      .describe('Target page title substring to match when action is "select"'),
    latest: z
      .boolean()
      .optional()
      .describe('Select the newest/last tab in browser context order when action is "select"'),
    wait_until: z
      .enum(['load', 'domcontentloaded', 'networkidle'])
      .optional()
      .default('load')
      .describe('Lifecycle event to wait for when action is "navigate" or "reload" (default: "load")'),
    open_in_new_tab: z
      .boolean()
      .optional()
      .default(false)
      .describe('Open the navigated URL in a new tab and switch to it when action is "navigate" (default: false)'),
    timeout_ms: z
      .number()
      .int()
      .min(500)
      .max(60000)
      .optional()
      .describe('Optional navigation/reload timeout in milliseconds (default: 15000)'),
    clear_logs_on_navigate: z
      .boolean()
      .optional()
      .default(true)
      .describe('Clear buffered console/failed-network logs for the active tab before navigating or reloading (default: true)')
  };

  server.registerTool(
    'spector_tabs',
    {
      title: 'List, Switch & Navigate Chrome Tabs',
      description: '[ROUTING: TABS & NAVIGATION] Lists open Chrome tabs, switches active tab, reloads the active tab, or navigates to local dev and public http/https URLs without losing auth sessions.',
      inputSchema: tabsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    instrumentHandler<{
      action?: 'list' | 'select' | 'navigate' | 'reload';
      index?: number;
      url?: string;
      title?: string;
      latest?: boolean;
      wait_until?: 'load' | 'domcontentloaded' | 'networkidle';
      open_in_new_tab?: boolean;
      timeout_ms?: number;
      clear_logs_on_navigate?: boolean;
    }>(
      'spector_tabs',
      async ({ action, index, url, title, latest, wait_until: waitUntil, open_in_new_tab: openInNewTab, timeout_ms: timeoutMs, clear_logs_on_navigate: clearLogsOnNavigate }) => {
        const effectiveAction =
          action ?? (index !== undefined || url !== undefined || title !== undefined || latest === true ? 'select' : 'list');
        if (effectiveAction === 'list') {
          const tabs = await manager.listTabs();
          return jsonResponse(tabs);
        }

        if (effectiveAction === 'navigate') {
          const result = await manager.navigateTab({
            url: url ?? '',
            waitUntil,
            openInNewTab,
            timeoutMs,
            clearLogsOnNavigate
          });
          return jsonResponse({
            status: 'navigated',
            activeTab: {
              title: result.title,
              url: result.url,
              viewport: result.viewport
            }
          });
        }

        if (effectiveAction === 'reload') {
          const result = await manager.reloadTab({ waitUntil, timeoutMs, clearLogsOnNavigate });
          return jsonResponse({
            status: 'reloaded',
            activeTab: {
              title: result.title,
              url: result.url,
              viewport: result.viewport
            }
          });
        }

        const result = await manager.selectTab({ index, url, title, latest });
        return jsonResponse({
          status: 'tab_selected',
          activeTab: {
            title: result.title,
            url: result.url,
            viewport: result.viewport
          },
          ...(result.warning ? { warning: result.warning } : {})
        });
      }
    )
  );
}
