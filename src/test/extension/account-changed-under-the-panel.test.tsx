/**
 * Another account signs in while the panel is open, with no sign-out between
 * (faultmaven#3681). Until the page has reloaded, nothing the former one began goes
 * out as the next. The real entry, panel, credential and API client over one browser
 * storage, down to `fetchWithTimeout`.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { fetchWithTimeout, events } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn(), events: new Set<(message: unknown) => void>() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@faultmaven/copilot-ui/lib/capabilities', () => ({
  capabilitiesManager: { fetch: vi.fn(async () => ({ dashboardUrl: 'http://localhost:3333' })) },
}));

import { ExtensionApp } from '../../extension/ExtensionApp';
import { extensionStore } from '../../extension/host/extension-store';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { clearSessionEnding, getEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { installWebLocks, sharedStore } from '../support/shared-store';

const userOf = (user: string) => ({ user_id: user, username: user, roles: ['user'] });
const signedIn = (user: string) => ({
  authState: { isAuthenticated: true, user: userOf(user) }, user: userOf(user), access_token: `of-${user}`, token_type: 'bearer', expires_at: Date.now() + 3_600_000, faultmaven_data_owner_id: user,
});
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); });
const deletes = () => fetchWithTimeout.mock.calls.filter(([, init]) => init?.method === 'DELETE')
  .map(([url, init]) => [new URL(url as string).pathname, init.headers.Authorization]);

const browser = (globalThis as any).browser;
const before = { ...browser, storage: browser.storage };
const location = Object.getOwnPropertyDescriptor(window, 'location')!;
let tabs: ReturnType<typeof sharedStore>;
let removeWebLocks: () => void;
let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  events.clear();
  forgetClaim();
  clearSessionEnding();
  removeWebLocks = installWebLocks();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  reload = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: 'https://example.com', reload } });
  tabs = sharedStore('chrome.storage', { hasCompletedFirstRun: true, apiBaseUrl: 'http://localhost:8090', ...signedIn('alice') });
  browser.storage = { local: tabs.store, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } };
  browser.runtime = {
    id: 'ext', sendMessage: vi.fn(async () => undefined), getManifest: () => ({ version: '1' }),
    onMessage: { addListener: (on: (message: unknown) => void) => events.add(on), removeListener: (on: (message: unknown) => void) => events.delete(on) },
  };
  setHostStore(extensionStore);
  fetchWithTimeout.mockImplementation(async (url: string, init: { method?: string } = {}) => {
    const path = new URL(url).pathname;
    if (init.method === 'DELETE') return wire(204, null);
    if (path === '/api/v1/sessions') return wire(200, { session_id: 's', user_id: 'alice', client_id: 'c', status: 'active' });
    if (path === '/api/v1/cases') return wire(200, { cases: [{ case_id: 'case-a', title: 'Disk full', state: 'investigating', user_id: 'alice',
      driver_id: 'alice', enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }] });
    return wire(404, { detail: 'not here' });
  });
  useAppStore.setState({ currentUser: null, hasCompletedFirstRun: null, activeCaseId: null, activeCase: null, conversations: {},
    conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sidebarCollapsed: false, sessionId: null } as never);
  debouncedPersist.cancel();
});
afterEach(async () => {
  cleanup();
  useAppStore.getState().stopSessionTimers();
  debouncedPersist.cancel();
  await settle();
  removeWebLocks();
  vi.unstubAllGlobals();
  Object.assign(browser, before);
  Object.defineProperty(window, 'location', location);
});

/** Alice deletes her case; the read of the API address is held until the returned function is called. */
const aliceDeletes = async () => {
  render(<ExtensionApp />);
  await settle();
  await screen.findByText('Disk full');
  let free = () => {};
  const freed = new Promise<void>((resolve) => { free = resolve; });
  let waits = 0;
  tabs.browser.at = (op) => { if (!op.keys.includes('apiBaseUrl')) return undefined; waits++; return freed; };
  fireEvent.click(screen.getByRole('button', { name: 'Menu for Disk full' }));
  fireEvent.click(screen.getByText('Delete'));
  await settle();
  expect(waits).toBe(1); // The delete's own.
  expect(deletes()).toEqual([]);
  return async () => { free(); await settle(); };
};
const signsIn = async (user: string) => {
  tabs.put(signedIn(user));
  await act(async () => { events.forEach((on) => on({ type: 'auth_state_changed', authState: { isAuthenticated: true, user: userOf(user) } })); });
  await settle();
};

describe('a delete that waits for the API address', () => {
  it('is not sent once another account has signed in', async () => {
    const theAddressIsRead = await aliceDeletes();
    const hers = getEpoch();
    await signsIn('bob');
    expect(reload).toHaveBeenCalled();
    expect(useAppStore.getState().currentUser?.id).toBe('bob');
    await theAddressIsRead();
    expect(deletes()).toEqual([]);
    expect(getEpoch()).toBeGreaterThan(hers);
  });

  it('is sent when the same account is said again', async () => {
    const theAddressIsRead = await aliceDeletes();
    await signsIn('alice');
    await theAddressIsRead();
    expect(deletes()).toEqual([['/api/v1/cases/case-a', 'Bearer of-alice']]);
    expect(reload).not.toHaveBeenCalled();
  });
});
