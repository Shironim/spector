import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { CdpSessionManager } from '../../src/browser/cdp-session.js';

type SessionManagerState = {
  browser: Browser | null;
  context: BrowserContext | null;
  page: Page | null;
};

/** Allows isolated tests to seed CDP state without making the manager's state public. */
export function seedSessionManager(manager: CdpSessionManager, state: Partial<SessionManagerState>): void {
  Object.assign(manager as unknown as Partial<SessionManagerState>, state);
}

/** Reads manager internals only in tests that need to exercise an attached context. */
export function readSessionManagerState(manager: CdpSessionManager): SessionManagerState {
  return manager as unknown as SessionManagerState;
}
