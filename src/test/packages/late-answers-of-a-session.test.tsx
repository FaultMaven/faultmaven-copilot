/**
 * An answer that lands after its session is over writes nothing into the next
 * account's page or store (faultmaven#3681). The real case list, panel and API
 * client, down to `fetchWithTimeout`.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { useDataUpload } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataUpload';
import { ErrorHandlerProvider } from '@faultmaven/copilot-ui/lib/errors';
import { CONVERSATION_CACHE_VERSION, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import type { HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost, hostWrapper } from '../support/host';
import { installWebLocks, sharedStore, type Op } from '../support/shared-store';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const ALICE: HostUser = { id: 'alice', username: 'alice', roles: ['user'] };
const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of Alice';
const row = (user: string, id: string, title: string) => ({ case_id: id, title, state: 'investigating', user_id: user, driver_id: user,
  enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
const ROWS: Record<string, Array<ReturnType<typeof row>>> = {
  alice: [row('alice', 'case-a', 'First'), row('alice', 'case-a2', ALICES)], bob: [row('bob', 'case-b', 'Of Bob')],
};
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const signedIn = () => useAppStore.getState().currentUser?.id ?? '';

let tabs: ReturnType<typeof sharedStore>;
let stub: ReturnType<typeof createStubHost>;
let removeWebLocks: () => void;
/** The request a test holds back, and its answer. */
let held: string;
let answer: (status: number, body: unknown) => Promise<void>;

const hostOf = (user: HostUser): WiredHost => ({ ...stub.host, store: tabs.store, session: { ...stub.host.session, user } });
const mount = async (user: HostUser) => {
  const view = render(<CopilotPanel host={hostOf(user)} />);
  await settle();
  return view;
};
/** Alice signs out, and Bob opens his panel on the page. */
const bobTakesOver = async (hers?: { unmount: () => void }) => {
  await act(async () => { stub.authStateChanged(null); });
  hers?.unmount();
  await settle();
  await mount(BOB);
};
const sent = (method: string, path: string) => fetchWithTimeout.mock.calls
  .filter(([url, init]) => (init?.method ?? 'GET') === method && new URL(url as string).pathname === path);

beforeEach(async () => {
  vi.clearAllMocks();
  forgetClaim();
  clearSessionEnding();
  bumpEpoch();
  Element.prototype.scrollIntoView = vi.fn();
  removeWebLocks = installWebLocks();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  stub = createStubHost();
  tabs = sharedStore('chrome.storage', { hasCompletedFirstRun: true, faultmaven_data_owner_id: 'alice', faultmaven_current_case: 'case-a',
    conversationCacheVersion: CONVERSATION_CACHE_VERSION, faultmaven_owned_keys: ['conversationCacheVersion', 'faultmaven_current_case'] });
  setHostStore(tabs.store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  held = '';
  answer = async () => { throw new Error('nothing was held'); };
  fetchWithTimeout.mockImplementation((url: string, init: { method?: string; body?: string } = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    if (`${method} ${path}` === held) {
      held = '';
      return new Promise((resolve) => { answer = async (status, body) => { await act(async () => { resolve(wire(status, body)); }); await settle(); }; });
    }
    if (path === '/api/v1/sessions') return Promise.resolve(wire(200, { session_id: `s-${signedIn()}`, user_id: signedIn(), client_id: 'c', status: 'active' }));
    if (path === '/api/v1/cases' && method === 'GET') return Promise.resolve(wire(200, { cases: ROWS[signedIn()] ?? [] }));
    if (path.endsWith('/messages')) return Promise.resolve(wire(200, { messages: [], total_count: 0 }));
    const found = (ROWS[signedIn()] ?? []).find((r) => path === `/api/v1/cases/${r.case_id}`);
    return Promise.resolve(found ? wire(200, found) : wire(404, { detail: 'not here' }));
  });
  await caseCacheManager.invalidateCache();
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sessionId: null,
  } as never);
  debouncedPersist.cancel();
});
afterEach(async () => {
  await clientSessionManager.clearClientId({ remove: async () => {} });
  useAppStore.getState().stopSessionTimers();
  debouncedPersist.cancel();
  removeWebLocks();
  vi.unstubAllGlobals();
});

describe('an answer to the former account, after the next one opened its panel', () => {
  const everywhere = () => JSON.stringify([tabs.data(), useAppStore.getState().conversationTitles]) + document.body.textContent;
  const menu = (title: string, item: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Menu for ${title}` }));
    fireEvent.click(screen.getByText(item));
  };

  it('a generated title is not written into the page or the store', async () => {
    const hers = await mount(ALICE);
    held = 'POST /api/v1/cases/case-a/title';
    menu('First', 'Generate title');
    await settle();
    await bobTakesOver(hers);
    await answer(200, { title: `${ALICES}, generated`, source: 'generated' });
    debouncedPersist.flush();
    await settle();
    expect(everywhere()).not.toContain(ALICES);
    expect(tabs.data()).toMatchObject({ faultmaven_data_owner_id: 'bob' });
  });

  it('a delete of the open case opens none of the former account\'s in the page', async () => {
    const hers = await mount(ALICE);
    expect(useAppStore.getState().activeCaseId).toBe('case-a');
    held = 'DELETE /api/v1/cases/case-a';
    menu('First', 'Delete');
    await settle();
    await bobTakesOver(hers);
    fireEvent.click(screen.getByText('Of Bob'));
    await settle();
    await answer(204, null);
    expect(useAppStore.getState().activeCaseId).toBe('case-b');
    expect(tabs.data().faultmaven_current_case).toBe('case-b');
  });
});

describe('a session that ends while the storage is slow', () => {
  /** Holds the operations `which` names until the returned function is called. */
  const hold = (which: (op: Op) => boolean) => {
    let free = () => {};
    const freed = new Promise<void>((resolve) => { free = resolve; });
    tabs.browser.at = (op) => (which(op) ? freed : undefined);
    return async () => { await act(async () => { free(); }); await settle(); };
  };
  const signOut = () => act(() => useAppStore.getState().applyHostAuthState(null));

  it('as an upload\'s new case is stored: its turn is not sent, and no row of it is shown', async () => {
    useAppStore.setState({ currentUser: ALICE, sessionId: 's-alice' } as never);
    const wrap = hostWrapper(stub.host);
    const { result, unmount } = renderHook(() => useDataUpload(), {
      wrapper: ({ children }) => wrap({ children: <ErrorHandlerProvider>{children}</ErrorHandlerProvider> }) as React.ReactElement,
    });
    held = 'POST /api/v1/cases';
    let turn!: ReturnType<typeof result.current.handleTurnSubmit>;
    await act(async () => { turn = result.current.handleTurnSubmit({ query: ALICES } as never); });
    await settle();
    const release = hold((op) => op.items?.faultmaven_current_case === 'case-new');
    await answer(201, row('alice', 'case-new', 'Case-261201-1'));
    expect(useAppStore.getState().activeCaseId).toBe('case-new');
    signOut();
    unmount();
    await release();
    expect(await turn).toMatchObject({ success: false, sent: false });
    expect(useAppStore.getState().conversations).toEqual({});
    expect(sent('POST', '/api/v1/cases/case-new/turns')).toEqual([]);
  });

  it('as a closed case\'s list is dropped: the case is not asked for again', async () => {
    useAppStore.setState({ currentUser: ALICE, activeCaseId: 'case-a', activeCase: { ...row('alice', 'case-a', 'First'), state: 'resolved' } } as never);
    const release = hold((op) => op.kind === 'remove' && op.keys.includes('faultmaven_case_cache'));
    const done = useAppStore.getState().reconcileActiveCaseState();
    await settle();
    signOut();
    const reloads = useAppStore.getState().refreshSessions;
    await release();
    await done;
    expect(sent('GET', '/api/v1/cases/case-a')).toEqual([]);
    expect(useAppStore.getState().refreshSessions).toBe(reloads);
  });
});
