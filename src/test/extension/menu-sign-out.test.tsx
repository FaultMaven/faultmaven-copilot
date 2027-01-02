/**
 * A sign-out from the panel's own menu, in the extension: the real entry, panel and
 * credential stack over one browser storage. It keeps nothing of the account, pins
 * included: the host's null auth state removes everything (faultmaven#3681).
 */
import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { sharedStore } from '../support/shared-store';

const { storage } = vi.hoisted(() => ({ storage: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } }));
vi.mock('wxt/browser', () => ({ browser: {
  storage: { local: storage, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
  runtime: { id: 'ext', getManifest: () => ({ version: '9' }), sendMessage: vi.fn(async () => undefined), onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
} }));
vi.mock('@faultmaven/copilot-ui/shared/ui/components/ConversationsList', () => ({ default: () => <div data-testid="list" /> }));
vi.mock('@faultmaven/copilot-ui/lib/capabilities', () => ({ capabilitiesManager: { fetch: vi.fn(async () => ({})) } }));
vi.mock('../../extension/auth/auth-config', () => ({ getAuthConfig: async () => ({ provider: 'oidc', features: {} }) }));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

import { ExtensionApp } from '../../extension/ExtensionApp';
import { extensionStore } from '../../extension/host/extension-store';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { saveNow, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';

const settle = () => act(async () => { for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 0)); });
let browserStorage: ReturnType<typeof sharedStore>;

beforeEach(() => {
  const inAnHour = Date.now() + 3_600_000;
  const user = { user_id: 'alice', username: 'alice', roles: ['user'] };
  browserStorage = sharedStore('chrome.storage', { hasCompletedFirstRun: true, faultmaven_data_owner_id: 'alice', faultmaven_extension_version: '9',
    access_token: 't', refresh_token: 'r', token_type: 'bearer', expires_at: inAnHour, refresh_expires_at: inAnHour, user,
    authState: { access_token: 't', token_type: 'bearer', expires_at: inAnHour, user } });
  for (const op of ['get', 'set', 'remove'] as const) storage[op].mockImplementation(browserStorage.store[op] as never);
  setHostStore(extensionStore);
  const answer = { ok: true, status: 200, statusText: '', headers: new Headers(), json: async () => ({ session_id: 's', user_id: 'alice', cases: [] }) };
  fetchWithTimeout.mockResolvedValue(answer);
  global.fetch = vi.fn().mockResolvedValue(answer);
});

it('leaves no pin stored', async () => {
  render(<ExtensionApp />);
  await settle();
  act(() => useAppStore.getState().togglePinnedCase('case-pinned'));
  await act(async () => { await saveNow(); });
  expect(JSON.stringify(browserStorage.data())).toContain('case-pinned');

  fireEvent.click(screen.getByTitle('Logout'));
  await settle();
  expect(screen.queryByTestId('list')).toBeNull();
  expect(browserStorage.data()).not.toHaveProperty('access_token');
  expect(JSON.stringify(browserStorage.data())).not.toContain('case-pinned');
});
