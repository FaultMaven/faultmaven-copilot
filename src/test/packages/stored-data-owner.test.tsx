/**
 * What the panel stored belongs to one account (faultmaven#3681).
 *
 * Nothing said whose it was: only a sign-out that a mounted panel heard removed it,
 * so whoever used the browser next could be handed the former account's conversations.
 * Tabs here are separate copies of the package over one store, with the Web Locks
 * of one browser.
 */
import React, { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import CopilotPanel, { type InitialCase } from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { accountSignedOut, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding, markSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { ownedStorage, forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { claimOwnedStorage } from '@faultmaven/copilot-ui/lib/stored-data';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { queryClient } from '@faultmaven/copilot-ui/lib/api/query-client';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { clearHostStore, setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { PersistenceManager } from '@faultmaven/copilot-ui/lib/utils/persistence-manager';
import { STORED_STATE_KEY } from '@faultmaven/copilot-ui/lib/state/stored-state';
import type { HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore, type Op } from '../support/shared-store';
import { holding, openCase, stateIn, storedState } from '../support/stored-state';

vi.mock('@faultmaven/copilot-ui/shared/ui/components/ConversationsList', () => ({
  default: ({ conversationTitles, pinnedCases, onPinToggle, onCaseTitleChange }: {
    conversationTitles: Record<string, string>; pinnedCases: Set<string>;
    onPinToggle: (id: string) => void; onCaseTitleChange: (id: string, title: string, source: 'user') => void;
  }) => (
    <>
      <div data-testid="list">{Object.values(conversationTitles).join()} pins:{[...pinnedCases].join()}</div>
      <button onClick={() => onPinToggle('case-b')}>pin</button>
      <button onClick={() => onCaseTitleChange('case-a', 'New name', 'user')}>rename</button>
    </>
  ),
}));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const OWNER = 'faultmaven_data_owner_id';
const ALICE: HostUser = { id: 'alice', username: 'alice', roles: ['user'] };
const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of Alice';
const BOBS = 'Of Bob';
const messages = (text: string) => ({ 'case-a': [{ id: 'm1', question: text, timestamp: '2026-12-01T00:00:00Z', turn_number: 1, position: 0 }] });
/** What a session leaves stored. The case list is in the index alone. */
const stored = (user: string, text: string) => ({
  [OWNER]: user, ...openCase(user, 'case-a'),
  ...storedState(user, { conversations: messages(text), conversationTitles: { 'case-a': text }, pinnedCases: ['case-a'] }),
  sessionId: `s-${user}`, sessionUserId: user, clientId: `c-${user}`, faultmaven_client_id: `f-${user}`,
  faultmaven_case_cache: { cases: [{ case_id: 'case-a', title: text }], timestamp: Date.now(), version: 0 },
  faultmaven_owned_keys: [STORED_STATE_KEY, 'faultmaven_case_cache'],
});
const ROW = { case_id: 'case-a', title: ALICES, state: 'investigating', user_id: 'alice', driver_id: 'alice', enterprise_id: 'e1',
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
/** The extension's own, which nothing here may remove. */
const HOSTS = { hasCompletedFirstRun: true, apiBaseUrl: 'https://fm.internal.example', access_token: 't' };
const wire = (status: number, body: unknown) => ({ ok: status < 300, status, statusText: '', headers: new Headers(), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });

let tabs: ReturnType<typeof sharedStore>;
let removeWebLocks: () => void;
let stub: ReturnType<typeof createStubHost>;
let rejections: unknown[];
const onRejection = (reason: unknown) => { rejections.push(reason); };

const stage = (shape: Parameters<typeof sharedStore>[0], seed: Record<string, unknown>) => {
  tabs = sharedStore(shape, { ...HOSTS, ...seed });
  setHostStore(tabs.store);
};
const hostOf = (user: HostUser): WiredHost => ({ ...stub.host, store: tabs.store, session: { ...stub.host.session, user } });
const mount = async (user: HostUser, initialCase?: InitialCase) => {
  const view = render(<CopilotPanel host={hostOf(user)} initialCase={initialCase} />);
  await settle();
  return view;
};
const everywhere = () => JSON.stringify([tabs.data(), useAppStore.getState().conversations, useAppStore.getState().conversationTitles]) + document.body.textContent;
const requests = (path: string) => fetchWithTimeout.mock.calls.filter(([url]) => new URL(url as string).pathname === path);
/** What another tab runs: its own copy of the package, on the same storage. */
const openTab = async (user: HostUser) => {
  vi.resetModules();
  const { setHostStore: install } = await import('@faultmaven/copilot-ui/lib/host-store');
  const owned = await import('@faultmaven/copilot-ui/lib/owned-storage');
  const { useAppStore: app, debouncedPersist: save } = await import('@faultmaven/copilot-ui/lib/state/store');
  install(tabs.store);
  const signIn = async (as: HostUser) => {
    const session = { user: as, signedInUser: async () => as };
    await app.getState().recordSignedInUser(session);
    app.getState().recordSignedInUser(session);
  };
  await signIn(user);
  return { owned, app, save, signIn };
};
const unload = () => window.dispatchEvent(new Event('beforeunload'));

beforeEach(() => {
  vi.clearAllMocks();
  forgetClaim();
  clearSessionEnding();
  bumpEpoch(); // A page just loaded: what it read for a test before is no session's any more.
  removeWebLocks = installWebLocks();
  rejections = [];
  process.on('unhandledRejection', onRejection);
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  stub = createStubHost();
  stage('chrome.storage', {});
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't',
    sessionId: async () => ((await tabs.store.get(['sessionId'])).sessionId as string) ?? null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  fetchWithTimeout.mockImplementation(async (url: string, init?: { body?: string }) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/sessions') {
      const user = useAppStore.getState().currentUser?.id;
      return wire(200, { session_id: 's-new', user_id: user, client_id: JSON.parse(init!.body!).client_id, status: 'active' });
    }
    if (path.endsWith('/messages')) return wire(200, { messages: [], total_count: 0 });
    if (path === '/api/v1/cases/case-a') return wire(200, { ...ROW, title: 'Case A' }); // Found gone, it would be forgotten.
    return wire(404, { detail: 'not here' });
  });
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
  process.off('unhandledRejection', onRejection);
  removeWebLocks();
  vi.unstubAllGlobals();
  expect(rejections).toEqual([]);
});

describe.each(['chrome.storage', 'localStorage'] as const)('a panel mounted over what is stored (%s)', (shape) => {
  it.each([['another account left', 'alice'], ['nobody recorded left', undefined]])(
    'what %s is never shown, sent or kept', async (_who, owner) => {
      stage(shape, { ...stored('alice', ALICES), [OWNER]: owner ?? '' });
      if (!owner) await tabs.store.remove([OWNER]);
      await mount(BOB);

      expect(everywhere()).not.toContain(ALICES);
      expect(tabs.data()).toMatchObject({ ...HOSTS, [OWNER]: 'bob', sessionId: 's-new' });
      expect(stateIn(tabs.data()).pinnedCases ?? []).toEqual([]);
      const sent = JSON.stringify(fetchWithTimeout.mock.calls);
      expect(requests('/api/v1/sessions')).toHaveLength(1);
      expect(sent).not.toContain('s-alice');
      expect(sent).not.toContain('f-alice');
    });

  it('the same account keeps everything, pins too, and asks for no new session', async () => {
    stage(shape, stored('bob', BOBS));
    await mount(BOB);
    expect(screen.getByTestId('list')).toHaveTextContent('Of Bob pins:case-a');
    expect(tabs.data()).toMatchObject({ ...holding({ conversations: messages(BOBS), pinnedCases: ['case-a'] }), sessionId: 's-bob', faultmaven_client_id: 'f-bob' });
    expect(requests('/api/v1/sessions')).toHaveLength(0);
  });
});

describe('the claim', () => {
  it('runs for the user the page holds already: another account used the browser in a second tab', async () => {
    stage('chrome.storage', {});
    (await mount(ALICE)).unmount();
    const second = await openTab(BOB);
    await second.owned.ownedStorage.set(storedState('bob', { conversationTitles: { 'case-b': BOBS }, conversations: messages(BOBS) }));
    await mount(ALICE);
    expect(everywhere()).not.toContain(BOBS);
    expect(tabs.data()[OWNER]).toBe('alice');
  });

  it('by a page about to reload for the new user: what it still holds of the former one is not written', async () => {
    const location = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { href: 'https://example.com', reload: vi.fn() } });
    stage('chrome.storage', stored('alice', ALICES));
    await mount(ALICE);
    await claimOwnedStorage('bob'); // the extension's sign-in
    await act(async () => { stub.authStateChanged(BOB); });
    await mount(BOB);
    expect(window.location.reload).toHaveBeenCalledTimes(1);
    await ownedStorage.set({ faultmaven_case_cache: ALICES });
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
    Object.defineProperty(window, 'location', { configurable: true, value: location });
  });

  it('is one, for StrictMode and for two panels mounted at once: neither removes what the other stored', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    render(<StrictMode><CopilotPanel host={hostOf(BOB)} /><CopilotPanel host={hostOf(BOB)} /></StrictMode>);
    await settle();
    expect(screen.getAllByTestId('list')).toHaveLength(2);
    expect(tabs.browser.ops.filter((op) => op.kind === 'set' && op.items![OWNER] === '')).toHaveLength(1);
    expect(requests('/api/v1/sessions')).toHaveLength(1);
    expect(tabs.data()).toMatchObject({ sessionId: 's-new', [OWNER]: 'bob' });
    const first = claimOwnedStorage('bob');
    expect(claimOwnedStorage('bob')).toBe(first);
    await first;
  });

  it('reads the index as it is stored, not as this page knew it', async () => {
    stage('chrome.storage', { [OWNER]: 'alice' });
    await ownedStorage.set({ sidebarCollapsed: true }); // this page, like the worker, now holds a copy
    const panel = await openTab(ALICE);
    await panel.owned.ownedStorage.set({ a_key_no_list_names: ALICES });
    await claimOwnedStorage('bob');
    expect(Object.keys(tabs.data()).sort()).toEqual([...Object.keys(HOSTS), OWNER].sort());
  });

  const broken = new Error('storage is broken');
  it.each<[string, (op: Op) => boolean]>([
    ['the owner cannot be read', (op) => op.kind === 'get' && op.keys.includes(OWNER)],
    ['the index cannot be read', (op) => op.kind === 'get' && op.keys.includes('faultmaven_owned_keys')],
    ['a removal fails', (op) => op.kind === 'remove' && op.keys.includes(STORED_STATE_KEY)],
    ['the read-back fails', (op) => op.kind === 'get' && op.keys.includes(STORED_STATE_KEY)],
    ['the owner cannot be written', (op) => op.kind === 'set' && op.items![OWNER] === 'bob'],
  ])('%s: nothing mounts, and Try again starts over', async (_what, fails) => {
    stage('chrome.storage', stored('alice', ALICES));
    tabs.browser.at = (op) => { if (fails(op)) throw broken; };
    await mount(BOB);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't prepare this browser's storage for your account.");
    expect(screen.queryByTestId('list')).toBeNull();
    expect(tabs.data()[OWNER]).not.toBe('bob');
    expect(fetchWithTimeout).not.toHaveBeenCalled();

    tabs.browser.at = () => {};
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('list')).toBeInTheDocument();
    expect(everywhere()).not.toContain(ALICES);
  });

  it('the index fails to be read once: what it alone names may be left, so the claim fails', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let once = false;
    tabs.browser.at = (op) => {
      if (once || op.kind !== 'get' || !op.keys.includes('faultmaven_owned_keys')) return;
      once = true;
      throw broken;
    };
    await expect(claimOwnedStorage('bob')).rejects.toThrow('not removed');
    expect(tabs.data()[OWNER]).toBe('');
    await claimOwnedStorage('bob');
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
  });

  it('a store that says it removed and did not: read back, and refused', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    vi.spyOn(tabs.store, 'remove').mockResolvedValue(undefined);
    await mount(BOB);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(tabs.data()[OWNER]).toBe('');
  });

  it('one that has not answered mounts nothing', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    tabs.browser.at = () => new Promise(() => {});
    // Somebody of its own: this page's claim for them never ends.
    const { container } = await mount({ ...BOB, id: 'carol' });
    expect(container).toBeEmptyDOMElement();
  });
});

describe('a host that has somebody else signed in by now', () => {
  const location = window.location;
  const reload = vi.fn();
  beforeEach(() => { Object.defineProperty(window, 'location', { configurable: true, value: { href: 'https://example.com', reload } }); });
  afterEach(() => { Object.defineProperty(window, 'location', { configurable: true, value: location }); });
  /** A panel for Alice, whose host answers `now` when it is asked who is signed in. */
  const mountStale = async (now: { user: HostUser | null }) => {
    const host = hostOf(ALICE);
    render(<CopilotPanel host={{ ...host, session: { ...host.session, signedInUser: async () => now.user } }} />);
    await settle();
  };

  it.each([['says who', BOB, 1], ['says only that it is not she', null, 0]] as const)(
    'at the mount, and %s: what the new account stored stands', async (_how, user, reloads) => {
      stage('chrome.storage', stored('bob', BOBS));
      const before = tabs.data();
      await mountStale({ user });
      expect(tabs.data()).toEqual(before);
      expect(screen.queryByTestId('list')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(reload).toHaveBeenCalledTimes(reloads);
      expect(fetchWithTimeout).not.toHaveBeenCalled();
    });

  it('and says so twice: the reload that the first began stays begun, and nothing is saved', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    await mount(ALICE);
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': `${ALICES}, renamed` } }));
    await claimOwnedStorage('bob');
    await act(async () => { stub.authStateChanged(BOB); stub.authStateChanged(BOB); });
    unload();
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
  });

  it('at Try again: what the new account stored stands', async () => {
    stage('chrome.storage', stored('carol', BOBS));
    tabs.browser.at = (op) => { if (op.kind === 'remove') throw new Error('no'); };
    const now: { user: HostUser | null } = { user: ALICE };
    await mountStale(now);
    tabs.browser.at = () => {};
    await claimOwnedStorage('bob');
    tabs.put(stored('bob', BOBS));
    now.user = BOB;
    const before = tabs.data();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(tabs.data()).toEqual(before);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('signed in right after the answer: the stored data ends as the new account\'s, and the panel is told', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let signIn: Promise<unknown> | undefined;
    const host = hostOf(ALICE);
    const signedInUser = async () => {
      signIn = claimOwnedStorage('bob').then(() => stub.authStateChanged(BOB));
      return ALICE;
    };
    render(<CopilotPanel host={{ ...host, session: { ...host.session, signedInUser } }} />);
    await settle();
    await act(async () => { await signIn; });
    expect(tabs.data()[OWNER]).toBe('bob');
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('signed in while the panel waits for its claim: the former session does not end the new one', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    await mountStale({ user: ALICE });
    await act(async () => { stub.authStateChanged(BOB); go(); });
    await settle();
    expect(screen.queryByTestId('list')).toBeNull();
    expect(useAppStore.getState().currentUser?.id).toBe('bob');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the same user said again, on subscribing, while the panel waits and once it is open: no reload; after a sign-out: one', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    const host = hostOf(ALICE);
    const subscribeAuthState = (onChange: (user: HostUser | null) => void) => {
      onChange(ALICE);
      return host.session.subscribeAuthState(onChange);
    };
    render(<StrictMode><CopilotPanel host={{ ...host, session: { ...host.session, subscribeAuthState } }} /></StrictMode>);
    await settle();
    await act(async () => { stub.authStateChanged(ALICE); });
    await act(async () => { go(); });
    await settle();
    await act(async () => { stub.authStateChanged(ALICE); });
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByTestId('list')).toHaveTextContent(ALICES);

    await act(async () => { stub.authStateChanged(null); stub.authStateChanged(ALICE); });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('who signs out and in again while the panel waits for its claim: the page loads anew for her', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    await mount(ALICE);
    await act(async () => { stub.authStateChanged(null); });
    expect(reload).not.toHaveBeenCalled();
    await act(async () => { stub.authStateChanged(ALICE); });
    expect(reload).toHaveBeenCalledTimes(1);
    go();
    await settle();
  });

  it('who signs out while the panel waits for its claim: nothing mounts', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    await mountStale({ user: ALICE });
    await act(async () => { stub.authStateChanged(null); go(); });
    await settle();
    expect(screen.queryByTestId('list')).toBeNull();
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
  });
});

describe('a sign-out', () => {
  /** What no account put there, or nobody can tell whose it was. */
  const STAYS = ['activeTab', 'hasCompletedFirstRun', 'capabilities', 'initializingCapabilities', 'capabilitiesError', 'refreshSessions'];

  it('leaves no field of the page\'s state as the account had it, whoever owns the store by now', async () => {
    for (const owner of ['alice', 'bob']) {
      stage('chrome.storage', stored(owner, BOBS));
      const fields = Object.entries(useAppStore.getInitialState()).filter(([, value]) => typeof value !== 'function').map(([key]) => key);
      useAppStore.setState({ ...Object.fromEntries(fields.map((key) => [key, 'of Alice'])), currentUser: ALICE } as never);
      useAppStore.getState().applyHostAuthState(null);
      await settle();
      const state = useAppStore.getState() as unknown as Record<string, unknown>;
      expect(fields.filter((key) => state[key] === 'of Alice').sort()).toEqual([...STAYS].sort());
      expect(stateIn(tabs.data()).conversationTitles).toEqual(owner === 'bob' ? { 'case-a': BOBS } : undefined);
      useAppStore.setState(useAppStore.getInitialState());
    }
  });

  it('with the store another account\'s by now: the next one on this page does not send the client id', async () => {
    stage('chrome.storage', { [OWNER]: 'alice', faultmaven_client_id: 'f-alice' });
    const view = await mount(ALICE);
    expect(JSON.stringify(requests('/api/v1/sessions'))).toContain('f-alice');
    await openTab(BOB);
    await act(async () => { stub.authStateChanged(null); });
    view.unmount();
    fetchWithTimeout.mockClear();
    await mount(BOB);
    expect(requests('/api/v1/sessions')).toHaveLength(1);
    expect(JSON.stringify(requests('/api/v1/sessions'))).not.toContain('f-alice');
  });

  it('while the client id is being read, with the store another account\'s by then: it does not come back', async () => {
    stage('chrome.storage', { [OWNER]: 'alice', faultmaven_client_id: 'f-alice' });
    useAppStore.setState({ currentUser: ALICE });
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    const get = tabs.store.get;
    vi.spyOn(tabs.store, 'get').mockImplementationOnce(async (keys) => { const read = await get(keys); await held; return read; });
    const reading = clientSessionManager.getOrCreateClientId();
    await openTab(BOB);
    useAppStore.getState().applyHostAuthState(null);
    await settle();
    go();
    expect(await reading).toBe('f-alice');
    expect(await clientSessionManager.getOrCreateClientId()).not.toBe('f-alice');
  });

  it('is no change to save: the next account\'s page that closes before it has read its own loses nothing', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const view = await mount(ALICE);
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': `${ALICES}, renamed` } }));
    await act(async () => { stub.authStateChanged(null); });
    view.unmount();
    await settle();
    tabs.put(stored('bob', BOBS)); // from another tab
    const before = tabs.data();
    tabs.browser.at = (op) => (op.kind === 'get' && op.keys.includes(STORED_STATE_KEY) ? new Promise(() => {}) : undefined);
    await mount(BOB);
    debouncedPersist.flush();
    unload();
    await settle();
    expect(tabs.data()).toEqual(before);
  });

  it('leaves no answer of the server to the account, and a late one none the less of the next account\'s', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const answers = () => JSON.stringify(queryClient.getQueryCache().getAll().map((query) => query.state.data ?? null));
    const view = await mount(ALICE);
    queryClient.setQueryData(['caseUI', 'case-a', 's-alice'], { title: ALICES });
    await act(async () => { stub.authStateChanged(null); });
    await settle();
    expect(answers()).not.toContain(ALICES);
    view.unmount();
    await mount(BOB);
    queryClient.setQueryData(['caseUI', 'case-b', 's-new'], { title: BOBS });
    act(() => accountSignedOut('alice'));
    await settle();
    expect(answers()).toContain(BOBS);
  });

  it('a runbook asked for before it and answered after it is not opened', async () => {
    stage('chrome.storage', { [OWNER]: 'alice' });
    const routed = fetchWithTimeout.getMockImplementation()!;
    let answer = () => {};
    fetchWithTimeout.mockImplementation((url: string, init?: { body?: string }) => {
      if (url.includes('/knowledge/documents/')) return new Promise((resolve) => { answer = () => resolve(wire(200, { document_id: 'd', title: ALICES })); });
      if (url.endsWith('/cases/case-a')) return wire(200, ROW);
      if (!url.includes('/messages')) return routed(url, init);
      return wire(200, { total_count: 1, messages: [{ message_id: 'm1', role: 'assistant', content: 'Done.', created_at: '2026-09-01T08:00:00Z', turn_number: 1,
        sources: [{ type: 'knowledge_base', content: 'Steps', confidence: 0.8, metadata: { document_id: 'd', title: 'Runbook' } }] }] });
    });
    await mount(ALICE, { kind: 'existing', caseId: 'case-a' });
    fireEvent.click(screen.getByRole('button', { name: /Open runbook/ }));
    await settle();
    await act(async () => { stub.authStateChanged(null); answer(); });
    await settle();
    expect(useAppStore.getState()).toMatchObject({ viewingDocument: null, isDocumentModalOpen: false });
  });
});

describe('a sign-out that the host says itself', () => {
  it('with no panel mounted: what the former panel left in memory and in the store goes', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    (await mount(ALICE)).unmount();
    act(() => { accountSignedOut('alice'); accountSignedOut('alice'); });
    await settle();
    expect(everywhere()).not.toContain(ALICES);
    expect(useAppStore.getState().currentUser).toBeNull();
    expect(Object.keys(tabs.data()).sort()).toEqual([...Object.keys(HOSTS), OWNER].sort());

    await mount(ALICE);
    expect(screen.getByTestId('list')).toBeInTheDocument();
  });

  it('beside a mounted panel that hears it too: the same, once', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const view = await mount(ALICE);
    await act(async () => { stub.authStateChanged(null); accountSignedOut('alice'); });
    view.unmount();
    await settle();
    expect(everywhere()).not.toContain(ALICES);
    await mount(BOB);
    expect(tabs.data()[OWNER]).toBe('bob');
  });

  it('while a panel waits for its claim: it does not open', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    let waiting = false;
    tabs.browser.at = (op) => { if (!waiting && op.keys.includes(OWNER)) { waiting = true; return held; } };
    const host = hostOf(ALICE);
    let user: HostUser | null = ALICE;
    render(<CopilotPanel host={{ ...host, session: { ...host.session, signedInUser: async () => user } }} />);
    await settle();
    await act(async () => { user = null; accountSignedOut('alice'); go(); });
    await settle();
    expect(waiting).toBe(true);
    expect(screen.queryByTestId('list')).toBeNull();
    expect(everywhere()).not.toContain(ALICES);
  });

  it('before any store is installed: throws nothing', async () => {
    clearHostStore();
    expect(() => accountSignedOut('alice')).not.toThrow();
    await settle();
  });

  it.each(['the next account\'s panel is open', 'its panel has closed', 'it signed in from another tab', 'no panel was ever here'])(
    'late, when %s: nothing of the next account goes', async (when) => {
      stage('chrome.storage', when === 'it signed in from another tab' ? stored('alice', ALICES) : stored('bob', BOBS));
      if (when !== 'no panel was ever here') {
        const view = await mount(when === 'it signed in from another tab' ? ALICE : BOB);
        if (when === 'its panel has closed') view.unmount();
      }
      if (when === 'it signed in from another tab') {
        await claimOwnedStorage('bob');
        tabs.put(stored('bob', BOBS));
      }
      const before = tabs.data();
      act(() => accountSignedOut('alice'));
      await settle();
      expect(tabs.data()).toEqual(before);
      if (when === 'the next account\'s panel is open') expect(screen.getByTestId('list')).toHaveTextContent(BOBS);
    });
});

describe('a sign-out said on a page that another account signed out on before', () => {
  const aliceWasHere = async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const view = await mount(ALICE);
    await act(async () => { stub.authStateChanged(null); });
    view.unmount();
    await settle();
  };

  it.each(['on a page just loaded', 'once somebody has signed out on it'])('late, while the next account\'s panel waits, %s: that opens over its own data and saves', async (where) => {
    if (where !== 'on a page just loaded') await aliceWasHere();
    else stage('chrome.storage', stored('bob', BOBS));
    tabs.put(stored('bob', BOBS));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    await mount(BOB);
    act(() => accountSignedOut('alice'));
    await act(async () => { go(); });
    await settle();
    expect(screen.getByTestId('list')).toHaveTextContent('Of Bob pins:case-a');
    expect(tabs.data()).toMatchObject({ [OWNER]: 'bob', ...holding({ conversations: messages(BOBS) }) });
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': 'Renamed' } }));
    debouncedPersist.flush();
    await settle();
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-a': 'Renamed' });
  });

  it('of an account that opened no panel here: what it stored from another tab goes', async () => {
    await aliceWasHere();
    tabs.put(stored('bob', BOBS));
    act(() => accountSignedOut('bob'));
    await settle();
    expect(JSON.stringify(tabs.data())).not.toContain(BOBS);
  });
});

describe('what was fetched for an account', () => {
  it.each(['alice', 'bob'])('by a recovery that ends with %s the owner is stored for Alice alone', async (owner) => {
    stage('chrome.storage', { [OWNER]: 'alice' });
    let answer = () => {};
    fetchWithTimeout.mockImplementation(() => new Promise((resolve) => {
      answer = () => resolve(wire(200, { cases: [ROW], total_count: 1 }));
    }));
    const recovery = PersistenceManager.recoverConversationsFromBackend('alice');
    await settle();
    await claimOwnedStorage(owner);
    answer();
    expect(await recovery).toMatchObject({ success: true, recoveredCases: 1, errors: [] });
    expect(stateIn(tabs.data()).conversationTitles).toEqual(owner === 'alice' ? { 'case-a': ALICES } : undefined);
    expect(tabs.data()[OWNER]).toBe(owner);
  });
});

it('no page writes the index without a key that another registered, claimed or not', async () => {
  stage('chrome.storage', { [OWNER]: 'alice' });
  await ownedStorage.set({ sidebarCollapsed: true }); // this page, like the worker, never claims
  const panel = await openTab(ALICE);
  await Promise.all([panel.owned.ownedStorage.set({ of_the_panel: 1 }), ownedStorage.set({ of_the_worker: 1 })]);
  await ownedStorage.set({ later: 1 });
  expect(tabs.data().faultmaven_owned_keys).toEqual(expect.arrayContaining(['sidebarCollapsed', 'of_the_panel', 'of_the_worker', 'later']));
});

describe("the former account's open tab", () => {
  /** How many operations a claim of Bob's makes, over what Alice stored. */
  const opsOfAClaim = async () => {
    stage('chrome.storage', stored('alice', ALICES));
    await claimOwnedStorage('bob');
    return tabs.browser.ops.length;
  };

  it.each(['a late write', 'the save it starts as it closes'])('%s, at any step of the new account\'s claim, is never the new account\'s', async (how) => {
    const steps = await opsOfAClaim();
    expect(steps).toBeGreaterThan(2); // Not an empty loop.
    const shapes = ['chrome.storage', 'localStorage'] as const;
    for (const shape of shapes) for (let step = 0; step <= steps + 1; step++) {
      stage(shape, {});
      const former = await openTab(ALICE);
      tabs.put(stored('alice', ALICES));
      let written = false;
      const write = () => {
        written = true;
        if (how === 'a late write') return void former.owned.ownedStorage.set({ ...storedState('alice', { conversationTitles: { 'case-a': ALICES } }), late_key: ALICES });
        former.app.setState({ conversationTitles: { 'case-a': ALICES } });
        former.save.flush();
      };
      let seen = 0;
      tabs.browser.at = () => { if (seen++ === step) write(); };
      await claimOwnedStorage('bob');
      if (!written) write();
      await settle();
      tabs.browser.at = () => {};
      expect(JSON.stringify(tabs.data()), `${shape}, step ${step}`).not.toContain(ALICES);
      expect(tabs.data(), `${shape}, step ${step}`).toMatchObject({ [OWNER]: 'bob' });
    }
  }, 60_000);

  it('what it asked to write for the former account is not written once it has turned to the new one', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const former = await openTab(ALICE);
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = () => held;
    const claim = claimOwnedStorage('bob');
    const late = former.owned.ownedStorage.set({ late_key: ALICES });
    const turned = former.signIn(BOB);
    tabs.browser.at = () => {};
    go();
    await Promise.all([claim, late, turned]);
    expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
    expect(tabs.data()[OWNER]).toBe('bob');
  });

  it('its end, said twice, leaves what the new account stored', async () => {
    stage('chrome.storage', {});
    const former = await openTab(ALICE);
    await claimOwnedStorage('bob');
    tabs.put(stored('bob', BOBS));
    const before = tabs.data();
    former.app.getState().applyHostAuthState(null);
    former.app.getState().applyHostAuthState(null);
    await settle();
    expect(tabs.data()).toEqual(before);
    expect(former.app.getState().currentUser).toBeNull();
  });
});

describe('a change of the panel\'s state', () => {
  const change = (title: string, app = useAppStore) => app.setState({ conversationTitles: { 'case-a': title }, pinnedCases: new Set(['case-p']) });
  const list = () => screen.getByTestId('list');

  it('not saved as the page closes: its save is started, lands for its owner, and nothing else is left', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const before = Object.keys(tabs.data()).sort();
    act(() => change('Renamed'));
    unload();
    await settle();
    expect(tabs.data()).toMatchObject({ [OWNER]: 'bob', ...holding({ conversationTitles: { 'case-a': 'Renamed' }, pinnedCases: ['case-p'] }) });
    expect(Object.keys(tabs.data()).sort()).toEqual(before);
  });

  it('not saved as the page closes, with the store another account\'s by then: dropped', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    await mount(ALICE);
    act(() => change(`${ALICES}, renamed`));
    await openTab(BOB);
    tabs.put(stored('bob', BOBS));
    const before = tabs.data();
    unload();
    await settle();
    expect(tabs.data()).toEqual(before);
  });

  it('while a session ends: not saved, as the page closes or in its second', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const before = tabs.data();
    act(() => change('Renamed'));
    markSessionEnding();
    debouncedPersist.flush();
    act(() => change('Again'));
    unload();
    await settle();
    expect(tabs.data()).toEqual(before);
  });

  it.each(['chrome.storage', 'localStorage'] as const)('whose save stops at any step: the whole of it is as it was, or new (%s)', async (shape) => {
    const save = async (stopAt: number) => {
      stage(shape, stored('bob', BOBS));
      const view = await mount(BOB);
      const before = tabs.data();
      act(() => useAppStore.setState({ conversationTitles: {}, conversations: {}, pinnedCases: new Set(['case-p']) }));
      let seen = 0;
      tabs.browser.at = () => (seen++ >= stopAt ? new Promise(() => {}) : undefined);
      debouncedPersist.flush();
      await settle();
      view.unmount();
      forgetClaim();
      removeWebLocks(); removeWebLocks = installWebLocks(); // the page is gone, and its lock with it
      return { before, steps: seen };
    };
    const { steps } = await save(Infinity);
    const whole = tabs.data();
    expect(whole).toMatchObject({ [OWNER]: 'bob' });
    expect(stateIn(whole)).toEqual(stateIn(storedState('bob', { pinnedCases: ['case-p'] })));
    expect(steps).toBeGreaterThan(2);
    for (let step = 0; step < steps; step++) {
      const { before } = await save(step);
      const now = tabs.data();
      for (const key of [STORED_STATE_KEY, OWNER]) expect([before[key], whole[key]], `step ${step}, ${key}`).toContainEqual(now[key]);
    }
  }, 60_000);

  it('in two tabs of the account: the last save wins', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const other = await openTab(BOB);
    act(() => change('First'));
    change('Second', other.app);
    other.save.flush();
    await settle();
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-a': 'Second' });
    debouncedPersist.flush();
    await settle();
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-a': 'First' });
  });

  it('made just before the panel closes and opens again on the page: there, and stored', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    view.unmount();
    await mount(BOB);
    expect(list()).toHaveTextContent('Renamed pins:case-p');
    expect(tabs.data()).toMatchObject(holding({ conversationTitles: { 'case-a': 'Renamed' }, pinnedCases: ['case-p'] }));
  });

  it.each(['Web Locks', 'no Web Locks'])('made just before the panel opens again with another session: stored before that session\'s claim has its turn (%s)', async (locks) => {
    if (locks !== 'Web Locks') removeWebLocks();
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    view.unmount();
    const host = hostOf(BOB);
    let atTheClaim: Record<string, unknown> = {};
    const signedInUser = async () => { atTheClaim = tabs.data(); return BOB; };
    render(<CopilotPanel host={{ ...host, session: { ...host.session, signedInUser } }} />);
    await settle();
    expect(atTheClaim).toMatchObject(holding({ conversationTitles: { 'case-a': 'Renamed' }, pinnedCases: ['case-p'] }));
    expect(list()).toHaveTextContent('Renamed pins:case-p');
  });

  it('left by a session that a sign-out ended: not saved when the next panel opens', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    view.unmount();
    act(() => accountSignedOut('bob'));
    await mount(BOB);
    expect(JSON.stringify(tabs.data())).not.toContain('Renamed');
    expect(tabs.browser.ops.filter((op) => op.kind === 'set' && op.keys.includes(STORED_STATE_KEY))).toEqual([]);
  });

  it('made just before the same session\'s panel opens again, which claims nothing: there', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const host = hostOf(BOB);
    const view = render(<CopilotPanel host={host} />);
    await settle();
    act(() => change('Renamed'));
    view.unmount();
    render(<CopilotPanel host={host} />);
    await settle();
    expect(list()).toHaveTextContent('Renamed pins:case-p');
  });

  it('whose save waits for the store as the panel opens again: there', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = (op) => (op.kind === 'set' ? held : undefined);
    debouncedPersist.flush();
    view.unmount();
    await mount(BOB);
    await act(async () => { go(); });
    await settle();
    expect(list()).toHaveTextContent('Renamed pins:case-p');
  });

  /** Another tab is in the middle of its own write; the returned function ends it. */
  const holdTheLock = () => {
    let free = () => {};
    void navigator.locks.request('faultmaven-owned-storage', {}, () => new Promise<void>((resolve) => { free = resolve; }));
    return async () => { await act(async () => { free(); }); await settle(); };
  };
  const full = () => { tabs.browser.at = (op) => { if (op.kind === 'set') throw new Error('quota'); }; };
  const save = async () => { debouncedPersist.flush(); await settle(); };

  it('that a full store refused: lasts until the panel closes, and a turn the close cut off is not shown for good', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    full();
    act(() => {
      change('Renamed');
      useAppStore.setState({ conversations: { 'case-a': [...messages(BOBS)['case-a'],
        { id: 'q', question: 'cut off', optimistic: true, loading: false }, { id: 'a', response: '', optimistic: true, loading: true }] } } as never);
    });
    await save();
    expect(list()).toHaveTextContent('Renamed pins:case-p');
    view.unmount();
    await mount(BOB);
    expect(list()).toHaveTextContent('Of Bob pins:case-a');
    expect(useAppStore.getState().conversations).toEqual(messages(BOBS));
  });

  it('refused for an account that left: the next one\'s panel, opened again, still reads the store', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const hers = await mount(ALICE);
    full();
    act(() => change('Renamed'));
    await save();
    tabs.browser.at = () => {};
    await act(async () => { stub.authStateChanged(null); });
    hers.unmount();
    await settle();
    (await mount(BOB)).unmount();
    const other = await openTab(BOB);
    change('Later', other.app);
    other.save.flush();
    await settle();
    await mount(BOB);
    expect(list()).toHaveTextContent('Later pins:case-p');
    fireEvent.click(screen.getByText('pin'));
    await settle();
    expect(tabs.data()).toMatchObject(holding({ conversationTitles: { 'case-a': 'Later' }, pinnedCases: ['case-p', 'case-b'] }));
  });

  it('made while the panel that opens again waits for its save: a reply that lands then, and a turn sent then, stay', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const routed = fetchWithTimeout.getMockImplementation()!;
    let reply = () => {};
    fetchWithTimeout.mockImplementation((url: string, init?: { body?: string }) => (url.includes('/messages')
      ? new Promise((resolve) => { reply = () => resolve(wire(200, { total_count: 2, messages: [
        { message_id: 'm1', role: 'user', content: BOBS, created_at: '2026-12-01T00:00:00Z', turn_number: 1 },
        { message_id: 'm2', role: 'assistant', content: 'It is the disk', created_at: '2026-12-01T00:01:00Z', turn_number: 1 }] })); }) : url.endsWith('/cases/case-a')
      ? wire(200, { ...ROW, user_id: 'bob', driver_id: 'bob' }) : routed(url, init)));
    const host = hostOf(BOB);
    const open = async () => {
      const view = render(<CopilotPanel host={host} initialCase={{ kind: 'existing', caseId: 'case-a' }} />);
      await settle();
      return view;
    };
    const view = await open();
    act(() => change('Renamed'));
    view.unmount();
    const release = holdTheLock();
    await open();
    await act(async () => { reply(); });
    act(() => useAppStore.getState().setConversations((prev) => ({ ...prev, 'case-a': [...prev['case-a'],
      { id: 'opt_q', question: 'And now?', optimistic: true, loading: false, turn_number: 2 } as never] })));
    await release();
    expect(list()).toHaveTextContent('Renamed pins:case-p');
    expect(document.body).toHaveTextContent('It is the disk');
    expect(document.body).toHaveTextContent('And now?');
    expect(useAppStore.getState().conversations['case-a'].map((row) => row.id)).toEqual(['m1', 'm2', 'opt_q']);
    await save();
    expect(stateIn(tabs.data()).conversations!['case-a'].map((row) => row.id)).toEqual(['m1', 'm2']);
  });

  it('a pin while that save is slow to land: shown and stored', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const host = hostOf(BOB);
    const view = render(<CopilotPanel host={host} />);
    await settle();
    act(() => change('Renamed'));
    view.unmount();
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = (op) => (op.kind === 'set' ? held : undefined);
    render(<CopilotPanel host={host} />);
    await settle();
    fireEvent.click(screen.getByText('pin'));
    await act(async () => { go(); });
    await settle();
    expect(list()).toHaveTextContent('Renamed pins:case-p,case-b');
    expect(tabs.data()).toMatchObject(holding({ conversationTitles: { 'case-a': 'Renamed' }, pinnedCases: ['case-p', 'case-b'] }));
  });

  it.each([['stores', 5, 6], ['refuses every save', 5, 6], ['refuses every save, with no change', 0, 1]])(
    'made during each of several reads, in a store that %s: %i changes, %i reads, and the panel has read', async (how, changes, reads) => {
      stage('chrome.storage', stored('bob', BOBS));
      const view = await mount(BOB);
      act(() => change('0'));
      view.unmount();
      let seen = 0;
      tabs.browser.at = (op) => {
        if (op.kind === 'set' && how !== 'stores') throw new Error('quota');
        if (op.kind === 'get' && op.keys.includes(STORED_STATE_KEY) && seen++ < changes) change(String(seen));
      };
      await mount(BOB);
      expect(seen).toBe(reads);
      expect(list()).toHaveTextContent(how === 'stores' ? '5 pins:case-p' : 'Of Bob pins:case-a');
    });

  it('whose session ends while the panel that opens again waits for its save: nothing comes back into the page', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const host = hostOf(ALICE);
    const view = render(<CopilotPanel host={host} />);
    await settle();
    act(() => change(`${ALICES}, renamed`));
    view.unmount();
    const release = holdTheLock();
    render(<CopilotPanel host={host} />);
    await settle();
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = (op) => (op.kind === 'remove' && op.keys.includes(STORED_STATE_KEY) ? held : undefined);
    await act(async () => { stub.authStateChanged(null); });
    await release();
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-a': `${ALICES}, renamed` }); // the sign-out's removal is still to come
    const { conversations, conversationTitles } = useAppStore.getState();
    expect([conversations, conversationTitles]).toEqual([{}, {}]);
    go();
    await settle();
  });

  it('none: another tab\'s save is what the panel shows when it opens again', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    const other = await openTab(BOB);
    view.unmount();
    change('Later', other.app);
    other.save.flush();
    await settle();
    await mount(BOB);
    expect(list()).toHaveTextContent('Later pins:case-p');
  });
});

it('a cache of an older build, read before another account took the store: what that one stored meanwhile stays', async () => {
  stage('chrome.storage', { ...stored('bob', BOBS), ...storedState('bob', { conversationCacheVersion: 1, conversations: messages(BOBS) }) });
  let go = () => {};
  const held = new Promise<void>((resolve) => { go = resolve; });
  let reading = false;
  const get = tabs.store.get;
  vi.spyOn(tabs.store, 'get').mockImplementation(async (keys) => { const read = await get(keys); if (keys.includes(STORED_STATE_KEY) && !reading) { reading = true; await held; } return read; });
  await mount(BOB);
  await openTab(ALICE);
  tabs.put(stored('alice', ALICES));
  const before = tabs.data();
  go();
  await settle();
  expect(tabs.data()).toEqual(before);
});

describe('a pin and a rename', () => {
  /** No timer runs: what is stored was not waiting for one. */
  const noSave = () => vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 1) as never);
  const turns = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  let timers: ReturnType<typeof noSave> | undefined;
  afterEach(() => { timers?.mockRestore(); });
  const rename = () => act(async () => { fireEvent.click(screen.getByText('rename')); await turns(); });

  it('are stored without waiting, and so is the title a refused rename goes back to', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    let answer = (_status: number) => {};
    fetchWithTimeout.mockImplementation((url: string) => (url.endsWith('/cases/case-a')
      ? new Promise((resolve) => { answer = (status) => resolve(wire(status, { detail: 'no' })); }) : wire(404, { detail: 'not here' })));
    await mount(BOB);
    timers = noSave();
    await act(async () => { fireEvent.click(screen.getByText('pin')); await turns(); });
    expect(stateIn(tabs.data()).pinnedCases).toEqual(['case-a', 'case-b']);
    await rename();
    expect(tabs.data()).toMatchObject(holding({ conversationTitles: { 'case-a': 'New name' }, titleSources: { 'case-a': 'user' } }));
    await act(async () => { answer(500); await turns(); });
    expect(screen.getByTestId('list')).toHaveTextContent(BOBS);
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-a': BOBS });
    expect(stateIn(tabs.data()).titleSources).toEqual({});
  });

  it('before the page has read what is stored: nothing less is put over it', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    tabs.browser.at = (op) => (op.kind === 'get' && op.keys.includes(STORED_STATE_KEY) ? held : undefined);
    await mount(BOB);
    await act(async () => { fireEvent.click(screen.getByText('pin')); });
    await settle();
    expect(tabs.data()).toMatchObject(holding({ conversations: messages(BOBS), conversationTitles: { 'case-a': BOBS }, pinnedCases: ['case-a'] }));
    go();
    await settle();
  });

  it('a rename refused after the next account opened its panel puts nothing of the former one there', async () => {
    stage('chrome.storage', stored('alice', ALICES));
    const routed = fetchWithTimeout.getMockImplementation()!;
    let refuse = () => {};
    fetchWithTimeout.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'PUT'
      ? new Promise((resolve) => { refuse = () => resolve(wire(500, { detail: 'no' })); }) : routed(url, init)));
    const view = await mount(ALICE);
    await rename();
    await act(async () => { stub.authStateChanged(null); });
    view.unmount();
    await settle();
    await mount(BOB);
    await act(async () => { refuse(); });
    debouncedPersist.flush();
    await settle();
    expect(everywhere()).not.toContain(ALICES);
  });
});

it.each(['a sign-out', 'a claim that removes'])('after %s, opening the same case on the same page sends its own request', async (between) => {
  stage('chrome.storage', { [OWNER]: 'bob' });
  const answers: Array<(body: unknown) => void> = [];
  const routed = fetchWithTimeout.getMockImplementation()!;
  fetchWithTimeout.mockImplementation((url: string, init?: { body?: string }) =>
    url.includes('/messages') ? new Promise((resolve) => { answers.push((body) => resolve(wire(200, body))); }) : routed(url, init));
  const view = await mount(BOB, { kind: 'existing', caseId: 'case-a' });
  expect(answers).toHaveLength(1);
  if (between === 'a sign-out') await act(async () => { stub.authStateChanged(null); });
  view.unmount();
  if (between !== 'a sign-out') await openTab(ALICE);
  await mount(BOB, { kind: 'existing', caseId: 'case-a' });
  expect(answers).toHaveLength(2);
  await act(async () => {
    answers[1]({ messages: [{ message_id: 'm1', role: 'user', content: 'why?', created_at: '2026-09-01T08:00:00Z', turn_number: 1 }], total_count: 1 });
  });
  await settle();
  expect(useAppStore.getState().conversations['case-a']).toHaveLength(1);
});
