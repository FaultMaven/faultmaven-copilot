/**
 * Every stored value that holds an account's content names that account, and a reader
 * takes only its own (faultmaven#3681). The record of whose the store is cannot answer for
 * a value: of two browser processes, one's late save lands behind the other's claim. The
 * real panel, case list and API client, down to `fetchWithTimeout`.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import {
  changeStoredState, CURRENT_CASE_KEY, FORMER_STATE_KEYS, readStoredState, saveStoredState, STORED_STATE_KEY, type PanelState,
} from '@faultmaven/copilot-ui/lib/state/stored-state';
import { DATA_OWNER_KEY, forgetClaim, OWNED_KEYS_INDEX_KEY, writeOnlyFor } from '@faultmaven/copilot-ui/lib/owned-storage';
import { CASE_CACHE_VERSION } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { idMappingManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { PersistenceManager } from '@faultmaven/copilot-ui/lib/utils/persistence-manager';
import type { HostUser } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore } from '../support/shared-store';
import { openCase, stateIn, storedState } from '../support/stored-state';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of Alice';
const row = (user: string, id: string, title: string) => ({ case_id: id, title, state: 'investigating', user_id: user, driver_id: user,
  enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
const message = (id: string, question: string) => ({ id, question, timestamp: '2026-12-01T00:00:00Z', turn_number: 1, position: 0, optimistic: false });
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const requests = () => fetchWithTimeout.mock.calls.map(([url]) => new URL(url as string).pathname);

const ALICES_STATE = { conversations: { 'case-a': [message('m1', ALICES)] }, conversationTitles: { 'case-a': ALICES },
  titleSources: { 'case-a': 'user' as const }, pinnedCases: ['case-a'], idMappings: { optimisticToReal: { opt_a: 'case-a' }, realToOptimistic: { 'case-a': 'opt_a' } } };
const BOBS_STATE: PanelState = { conversations: { 'case-b': [message('m2', 'Why is the API slow?')] }, conversationTitles: { 'case-b': 'Of Bob' },
  titleSources: { 'case-b': 'user' }, pinnedCases: ['case-b'], idMappings: { optimisticToReal: { opt_b: 'case-b' }, realToOptimistic: { 'case-b': 'opt_b' } } };
/** What an older build stored it as: no value says whose. */
const formerly = ({ conversations, conversationTitles, titleSources, pinnedCases, idMappings }: typeof ALICES_STATE) =>
  ({ conversations, conversationTitles, titleSources, pinnedCases, idMappings, conversationCacheVersion: 5 });

let tabs: ReturnType<typeof sharedStore>;
let removeWebLocks: () => void;

const stage = (shape: Parameters<typeof sharedStore>[0], seed: Record<string, unknown>) => {
  tabs = sharedStore(shape, { hasCompletedFirstRun: true, [DATA_OWNER_KEY]: 'bob', ...seed } as never);
  setHostStore(tabs.store);
};
const mount = async () => {
  const stub = createStubHost();
  const view = render(<CopilotPanel host={{ ...stub.host, store: tabs.store, session: { ...stub.host.session, user: BOB } }} />);
  await settle();
  return view;
};
/** The page is another one: nothing of what it held in memory is left. */
const pageLoads = () => {
  debouncedPersist.cancel();
  forgetClaim();
  clearSessionEnding();
  bumpEpoch();
  idMappingManager.setState({ optimisticToReal: new Map(), realToOptimistic: new Map() });
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sessionId: null, writeDeniedCaseIds: {},
  } as never);
};
/** What the page holds of the state. */
const held = () => {
  const { conversations, conversationTitles, titleSources, pinnedCases } = useAppStore.getState();
  const ids = idMappingManager.getState();
  return { conversations, conversationTitles, titleSources, pinnedCases: [...pinnedCases], idMappings: {
    optimisticToReal: Object.fromEntries(ids.optimisticToReal), realToOptimistic: Object.fromEntries(ids.realToOptimistic) } };
};
const NOTHING = { conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: [], idMappings: { optimisticToReal: {}, realToOptimistic: {} } };

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  removeWebLocks = installWebLocks();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  fetchWithTimeout.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/sessions') return wire(200, { session_id: 's1', user_id: 'bob', client_id: 'c', status: 'active' });
    if (path === '/api/v1/cases') return wire(200, { cases: [row('bob', 'case-b', 'Case of Bob')] });
    if (path === '/api/v1/cases/case-b') return wire(200, row('bob', 'case-b', 'Case of Bob'));
    if (path.endsWith('/messages')) return wire(200, { messages: [], total_count: 0 });
    return wire(404, { detail: 'not here' });
  });
  pageLoads();
});
afterEach(async () => {
  await clientSessionManager.clearClientId({ remove: async () => {} });
  useAppStore.getState().stopSessionTimers();
  debouncedPersist.cancel();
  removeWebLocks();
  vi.unstubAllGlobals();
});

describe.each(['chrome.storage', 'localStorage'] as const)('a value of another account, in a store that says it is Bob\'s (%s)', (shape) => {
  const nothingOfAlice = () => {
    expect(document.body.textContent).not.toContain(ALICES);
    expect(held()).toEqual(NOTHING);
    expect(useAppStore.getState().activeCaseId).toBeNull();
    expect(requests().filter((path) => path.includes('case-a'))).toEqual([]);
  };

  it('the state, as this build and as an older one saved it late: neither shown nor loaded', async () => {
    stage(shape, { ...storedState('alice', ALICES_STATE), ...formerly(ALICES_STATE) });
    await mount();
    nothingOfAlice();
    expect(screen.getByText('Case of Bob')).toBeInTheDocument(); // Mounted, over his own list.
  });

  it.each([['hers', openCase('alice', 'case-a')], ['a bare id of an older build', { [CURRENT_CASE_KEY]: 'case-a' }]])(
    'the open case, %s: not opened', async (_what, pointer) => {
      stage(shape, pointer);
      await mount();
      nothingOfAlice();
    });

  it('the case list: a miss, and the slot is his afterwards', async () => {
    const slot = (owner: string, title: string) =>
      ({ faultmaven_case_cache: { owner, cases: [row(owner, `case-of-${owner}`, title)], timestamp: Date.now(), version: CASE_CACHE_VERSION } });
    stage(shape, slot('bob', 'Cached, of Bob'));
    (await mount()).unmount();
    expect(requests()).not.toContain('/api/v1/cases'); // His own is served.

    pageLoads();
    stage(shape, slot('alice', ALICES));
    await mount();
    nothingOfAlice();
    expect(requests()).toContain('/api/v1/cases');
    expect(tabs.data().faultmaven_case_cache).toMatchObject({ owner: 'bob', cases: [{ case_id: 'case-b' }] });
  });
});

describe('the account\'s own state', () => {
  const change = () => {
    act(() => {
      useAppStore.setState({ ...BOBS_STATE, pinnedCases: new Set(BOBS_STATE.pinnedCases) } as never);
      idMappingManager.addMapping('opt_b', 'case-b');
    });
  };

  it.each(['the panel opens again on the page', 'the page is loaded anew'])('is whole when %s', async (how) => {
    stage('localStorage', {});
    const view = await mount();
    change();
    view.unmount();
    debouncedPersist.flush();
    await settle();
    if (how === 'the page is loaded anew') { pageLoads(); expect(held()).toEqual(NOTHING); }
    await mount();
    expect(held()).toEqual(BOBS_STATE);
    expect(stateIn(tabs.data())).toMatchObject({ owner: 'bob', ...BOBS_STATE });
  });

  it('of another cache schema: the conversations alone are left out, and the read writes nothing', async () => {
    stage('chrome.storage', storedState('bob', { ...BOBS_STATE, conversationCacheVersion: 1 }));
    await mount();
    expect(held()).toEqual({ ...BOBS_STATE, conversations: {} });
    expect(tabs.browser.ops.filter((op) => op.kind !== 'get' && op.keys.includes(STORED_STATE_KEY))).toEqual([]);
  });

  it('as an older build stored it, his or not: not read, and removed', async () => {
    stage('chrome.storage', { ...formerly(ALICES_STATE), [OWNED_KEYS_INDEX_KEY]: FORMER_STATE_KEYS });
    await mount();
    expect(held()).toEqual(NOTHING);
    expect(Object.keys(tabs.data()).filter((key) => FORMER_STATE_KEYS.includes(key))).toEqual([]);
    expect(tabs.browser.ops.filter((op) => op.kind === 'get' && op.keys.some((key) => FORMER_STATE_KEYS.includes(key)))).toEqual([]);
  });

  it('is there when an older build\'s cannot be removed', async () => {
    stage('chrome.storage', { ...storedState('bob', BOBS_STATE), ...formerly(ALICES_STATE) });
    tabs.browser.at = (op) => { if (op.kind === 'remove' && op.keys.includes('conversations')) throw new Error('QuotaExceededError'); };
    await mount();
    expect(held()).toEqual(BOBS_STATE);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is registered by the save, and a sign-out removes it', async () => {
    stage('chrome.storage', {});
    await mount();
    change();
    debouncedPersist.flush();
    await settle();
    expect(tabs.data()[OWNED_KEYS_INDEX_KEY]).toContain(STORED_STATE_KEY);
    await act(async () => { useAppStore.getState().applyHostAuthState(null); });
    await settle();
    expect(tabs.data()).not.toHaveProperty(STORED_STATE_KEY);
  });

  it('after the extension was reloaded: the titles are the server\'s, the pins and the ids stay', async () => {
    stage('chrome.storage', storedState('bob', BOBS_STATE));
    expect(await PersistenceManager.recoverConversationsFromBackend('bob')).toMatchObject({ success: true, recoveredCases: 1 });
    expect(stateIn(tabs.data()).conversations).toEqual({ 'case-b': [] });
    await mount();
    expect(held()).toEqual({ ...BOBS_STATE, conversations: {}, // Nothing of it is held: opening the case reads it whole.
      conversationTitles: { 'case-b': 'Case of Bob' }, titleSources: { 'case-b': 'backend' } });
  });
});

describe('changes made at once', () => {
  const title = (caseId: string) => (state: PanelState) =>
    ({ ...state, conversationTitles: { ...state.conversationTitles, [caseId]: `Title of ${caseId}` } });

  it('a save and changes of one case each: none is lost', async () => {
    stage('localStorage', {});
    writeOnlyFor('bob');
    await Promise.all([saveStoredState('bob', BOBS_STATE), changeStoredState('bob', title('case-c')), changeStoredState('bob', title('case-d'))]);
    expect(await readStoredState('bob', tabs.store)).toEqual({ ...BOBS_STATE,
      conversationTitles: { 'case-b': 'Of Bob', 'case-c': 'Title of case-c', 'case-d': 'Title of case-d' } });
  });

  it('a change puts nothing of another account\'s value under his name', async () => {
    stage('localStorage', storedState('alice', ALICES_STATE));
    await changeStoredState('bob', title('case-c'));
    expect(stateIn(tabs.data())).toEqual(stateIn(storedState('bob', { conversationTitles: { 'case-c': 'Title of case-c' } })));
    expect(tabs.data()[OWNED_KEYS_INDEX_KEY]).toEqual([STORED_STATE_KEY]); // A sign-out finds it.
  });

  it('a change asked for an account that the store is not: dropped', async () => {
    stage('localStorage', storedState('bob', BOBS_STATE));
    await changeStoredState('alice', title('case-c'));
    expect(stateIn(tabs.data())).toMatchObject({ owner: 'bob', ...BOBS_STATE });
  });
});
