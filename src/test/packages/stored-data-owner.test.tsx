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
import { accountSignedOut, CONVERSATION_CACHE_VERSION, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { clearSessionEnding, markSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { ownedStorage, forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { claimOwnedStorage } from '@faultmaven/copilot-ui/lib/stored-data';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { queryClient } from '@faultmaven/copilot-ui/lib/api/query-client';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { clearHostStore, setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { PersistenceManager } from '@faultmaven/copilot-ui/lib/utils/persistence-manager';
import type { HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore, type Op } from '../support/shared-store';

vi.mock('@faultmaven/copilot-ui/shared/ui/components/ConversationsList', () => ({
  default: ({ conversationTitles, pinnedCases }: { conversationTitles: Record<string, string>; pinnedCases: Set<string> }) => (
    <div data-testid="list">{Object.values(conversationTitles).join()} pins:{[...pinnedCases].join()}</div>
  ),
}));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const OWNER = 'faultmaven_data_owner_id';
const RECORD = 'faultmaven_unload_record';
const LAST_SAVE = 'faultmaven_last_save';
const ALICE: HostUser = { id: 'alice', username: 'alice', roles: ['user'] };
const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const ALICES = 'Disk pressure, of Alice';
const BOBS = 'Of Bob';
const messages = (text: string) => ({ 'case-a': [{ id: 'm1', question: text, timestamp: '2026-12-01T00:00:00Z', turn_number: 1 }] });
/** What a session leaves stored. The case list is in the index alone. */
const stored = (user: string, text: string) => ({
  [OWNER]: user, conversations: messages(text), conversationCacheVersion: CONVERSATION_CACHE_VERSION,
  conversationTitles: { 'case-a': text }, pinnedCases: ['case-a'], faultmaven_current_case: 'case-a',
  sessionId: `s-${user}`, sessionUserId: user, clientId: `c-${user}`, faultmaven_client_id: `f-${user}`,
  faultmaven_case_cache: { cases: [{ case_id: 'case-a', title: text }], timestamp: Date.now(), version: 0 },
  faultmaven_owned_keys: ['conversations', 'conversationCacheVersion', 'conversationTitles', 'faultmaven_case_cache'],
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
      expect(tabs.data().pinnedCases ?? []).toEqual([]);
      const sent = JSON.stringify(fetchWithTimeout.mock.calls);
      expect(requests('/api/v1/sessions')).toHaveLength(1);
      expect(sent).not.toContain('s-alice');
      expect(sent).not.toContain('f-alice');
    });

  it('the same account keeps everything, pins too, and asks for no new session', async () => {
    stage(shape, stored('bob', BOBS));
    await mount(BOB);
    expect(screen.getByTestId('list')).toHaveTextContent('Of Bob pins:case-a');
    expect(tabs.data()).toMatchObject({ conversations: messages(BOBS), pinnedCases: ['case-a'], sessionId: 's-bob', faultmaven_client_id: 'f-bob' });
    expect(requests('/api/v1/sessions')).toHaveLength(0);
  });
});

describe('the claim', () => {
  it('runs for the user the page holds already: another account used the browser in a second tab', async () => {
    stage('chrome.storage', {});
    (await mount(ALICE)).unmount();
    const second = await openTab(BOB);
    await second.owned.ownedStorage.set({ conversationTitles: { 'case-b': BOBS }, conversations: messages(BOBS), conversationCacheVersion: CONVERSATION_CACHE_VERSION });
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
    ['a removal fails', (op) => op.kind === 'remove' && op.keys.includes('conversations')],
    ['the read-back fails', (op) => op.kind === 'get' && op.keys.includes('conversations')],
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
      expect(tabs.data().conversationTitles).toEqual(owner === 'bob' ? { 'case-a': BOBS } : undefined);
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
    tabs.browser.at = (op) => (op.kind === 'get' && op.keys.includes('pinnedCases') ? new Promise(() => {}) : undefined);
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

  it('of an account with a closed page\'s record beside its data: both go', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': `${BOBS}, renamed` } }));
    debouncedPersist.flush();
    await settle();
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': `${BOBS}, again` } }));
    unload();
    await settle();
    expect(Object.keys(tabs.data())).toEqual(expect.arrayContaining([RECORD, LAST_SAVE]));
    act(() => accountSignedOut('bob'));
    await settle();
    expect(Object.keys(tabs.data()).sort()).toEqual([...Object.keys(HOSTS), OWNER].sort());
  });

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
    expect(tabs.data()).toMatchObject({ [OWNER]: 'bob', conversations: messages(BOBS) });
    act(() => useAppStore.setState({ conversationTitles: { 'case-a': 'Renamed' } }));
    debouncedPersist.flush();
    await settle();
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Renamed' });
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
    expect(tabs.data().conversationTitles).toEqual(owner === 'alice' ? { 'case-a': ALICES } : undefined);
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
  const withoutRecord = () => { const rest = tabs.data(); delete rest[RECORD]; return JSON.stringify(rest); };

  it.each(['a late write', 'the record it leaves as it closes'])('%s, at any step of the new account\'s claim, is never the new account\'s', async (how) => {
    const steps = await opsOfAClaim();
    expect(steps).toBeGreaterThan(2); // Not an empty loop.
    const shapes = ['chrome.storage', 'localStorage'] as const;
    for (const shape of shapes) for (let step = 0; step <= steps + 1; step++) {
      stage(shape, {});
      const former = await openTab(ALICE);
      tabs.put(stored('alice', ALICES));
      let writes: unknown;
      const write = () => {
        writes = how === 'a late write'
          ? former.owned.ownedStorage.set({ conversationTitles: { 'case-a': ALICES }, late_key: ALICES })
          : former.owned.leaveUnloadRecord({ set: { conversationTitles: { 'case-a': ALICES } }, remove: [] }, { page: 'former', n: 1, at: Date.now() });
      };
      let seen = 0;
      tabs.browser.at = () => { if (seen++ === step) write(); };
      // The record landing just before the read-back is a claim that fails: the next one removes it.
      await claimOwnedStorage('bob').catch(() => claimOwnedStorage('bob'));
      if (writes === undefined) write();
      await writes;
      await settle();
      tabs.browser.at = () => {};
      expect(withoutRecord(), `${shape}, step ${step}`).not.toContain(ALICES);
      await claimOwnedStorage('bob');
      expect(tabs.data(), `${shape}, step ${step}`).toMatchObject({ [OWNER]: 'bob' });
      expect(JSON.stringify(tabs.data())).not.toContain(ALICES);
    }
  }, 60_000);

  it('a record landing once the new account\'s panel has read its own: not shown, and gone at the next mount', async () => {
    stage('chrome.storage', {});
    const former = await openTab(ALICE);
    const view = await mount(BOB);
    former.owned.leaveUnloadRecord({ set: { conversationTitles: { 'case-a': ALICES } }, remove: [] }, { page: 'former', n: 1, at: Date.now() });
    await settle();
    expect(tabs.data()[RECORD]).toMatchObject({ owner: 'alice' });
    expect(document.body.textContent).not.toContain(ALICES);
    view.unmount();
    await mount(BOB);
    expect(everywhere()).not.toContain(ALICES);
  });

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

describe('what a closing page has not stored', () => {
  // A clock on which everything is later than what was before it.
  beforeEach(() => { let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => ++now); });
  afterEach(() => { vi.mocked(Date.now).mockRestore(); });

  const change = (title: string, app = useAppStore) => app.setState({ conversationTitles: { 'case-a': title }, pinnedCases: new Set(['case-p']) });
  /** In a page that holds nothing, and nothing to save. */
  const reopen = async () => {
    markSessionEnding();
    act(() => useAppStore.setState({ conversationTitles: {}, pinnedCases: new Set() }));
    clearSessionEnding();
    return mount(BOB);
  };

  it.each(['chrome.storage', 'localStorage'] as const)('changed and closed at once: there again, by one call made before anything settles (%s)', async (shape) => {
    stage(shape, stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    const ops = tabs.browser.ops.length;
    unload();
    expect(tabs.browser.ops.slice(ops).map((op) => [op.kind, op.keys])).toEqual([['set', [RECORD]]]);
    await settle();
    view.unmount();
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
    expect(tabs.data()).not.toHaveProperty(RECORD);
  });

  it('a save under way, still waiting for the store: there again', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    let closed = false;
    tabs.browser.at = (op) => (closed || op.keys.includes(RECORD) ? undefined : new Promise(() => {}));
    debouncedPersist.flush();
    await settle();
    unload();
    await settle();
    expect(tabs.data()[RECORD]).toMatchObject({ owner: 'bob', set: { conversationTitles: { 'case-a': 'Renamed' } } });
    closed = true;
    view.unmount();
    removeWebLocks(); removeWebLocks = installWebLocks(); // the page is gone, and its lock with it
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
  });

  it('a later save of another tab of the account stands', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const other = await openTab(BOB);
    act(() => change('Older'));
    unload();
    await settle();
    expect(tabs.data()).toHaveProperty(RECORD);
    change('Later', other.app);
    other.save.flush();
    await settle();
    expect(tabs.data()).not.toHaveProperty(RECORD);
    await claimOwnedStorage('bob');
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Later' });
  });

  it('with nothing unsaved, while a session ends, and in a page that never claimed: no record', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    act(() => change('Unclaimed'));
    unload();
    await settle();
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Unclaimed' });
    await mount(BOB);
    debouncedPersist.flush();
    await settle();
    unload();
    await settle();
    expect(tabs.data()).not.toHaveProperty(RECORD);
    act(() => change('Ending'));
    markSessionEnding();
    unload();
    await settle();
    expect(JSON.stringify(tabs.data())).not.toContain('Ending');
  });

  it('a save and the removal of the record it replaces: no claim comes between them', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const other = await openTab(BOB);
    act(() => change('Older'));
    unload();
    await settle();
    let claim: Promise<unknown> | undefined;
    let found: boolean | undefined;
    tabs.browser.at = (op) => {
      if (claim && op.kind === 'get' && op.keys.includes(OWNER)) found ??= RECORD in tabs.data();
      if (op.kind === 'set' && op.keys.includes('conversationTitles')) claim ??= claimOwnedStorage('bob');
    };
    change('Later', other.app);
    other.save.flush();
    await settle();
    await claim;
    expect(found).toBe(false);
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Later' });
  });

  it.each(['closes at once', 'lives on, and closes before its save comes round'])(
    'a change made while a save of an earlier one is under way, in a page that %s: there again', async (how) => {
      stage('chrome.storage', stored('bob', BOBS));
      const view = await mount(BOB);
      let land = () => {};
      const held = new Promise<void>((resolve) => { land = resolve; });
      tabs.browser.at = (op) => (op.kind === 'set' && op.keys.includes('conversationTitles') ? held : undefined);
      act(() => change('First'));
      debouncedPersist.flush();
      await settle();
      act(() => change('Second'));
      unload();
      land();
      await settle();
      if (how !== 'closes at once') { unload(); await settle(); }
      view.unmount();
      await reopen();
      expect(screen.getByTestId('list')).toHaveTextContent('Second pins:case-p');
    });

  it.each(['chrome.storage', 'localStorage'] as const)('a page that ends at any step of a save: what it deleted stays deleted, and only a whole save reads as one (%s)', async (shape) => {
    const deleted = () => useAppStore.setState({ conversationTitles: {}, conversations: {}, pinnedCases: new Set(['case-p']) });
    const save = async (stopAt: number) => {
      stage(shape, stored('bob', BOBS));
      const view = await mount(BOB);
      act(deleted);
      let seen = 0;
      const done: Op[] = [];
      tabs.browser.at = (op) => {
        if (op.kind === 'set' && op.keys.includes(RECORD)) return;
        if (seen++ >= stopAt) return new Promise(() => {});
        done.push(op);
      };
      debouncedPersist.flush();
      await settle();
      return { view, done };
    };
    const whole = await save(Infinity);
    whole.view.unmount();
    expect(whole.done.length).toBeGreaterThan(4);
    for (let step = 0; step < whole.done.length; step++) {
      removeWebLocks(); removeWebLocks = installWebLocks(); // the page before is gone, and its lock with it
      const { view } = await save(step);
      const { conversationTitles, conversations, pinnedCases } = tabs.data();
      if (LAST_SAVE in tabs.data()) expect({ conversationTitles, conversations, pinnedCases }, `step ${step}`).toEqual({ pinnedCases: ['case-p'] });
      unload();
      await settle();
      view.unmount();
      tabs.browser.at = () => {};
      removeWebLocks(); removeWebLocks = installWebLocks();
      const again = await reopen();
      expect(screen.getByTestId('list').textContent, `step ${step}`).toBe(' pins:case-p');
      again.unmount();
    }
  }, 60_000);

  it('a change made after another page\'s save, by a page that closes at once: there again', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    const other = await openTab(BOB);
    change('Earlier', other.app);
    other.save.flush();
    await settle();
    act(() => change('Renamed'));
    unload();
    await settle();
    view.unmount();
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
  });

  it('a page that lived on, failed to save half way, and then closed: there again', async () => {
    stage('localStorage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    unload();
    await settle();
    tabs.browser.at = (op) => { if (op.kind === 'set' && op.keys.includes('pinnedCases')) throw new Error('no'); };
    debouncedPersist.flush();
    await settle();
    tabs.browser.at = () => {};
    unload();
    await settle();
    view.unmount();
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
  });

  it.each(['chrome.storage', 'localStorage'] as const)('a record that leaves no room for what it holds is stored in its own place (%s)', async (shape) => {
    stage(shape, stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    unload();
    await settle();
    view.unmount();
    tabs.browser.at = (op) => { if (op.kind === 'set' && op.keys.includes('pinnedCases') && RECORD in tabs.data()) throw new Error('QUOTA_BYTES quota exceeded'); };
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
    expect(tabs.data()).not.toHaveProperty(RECORD);
  });

  it('the page lives on after all (a stopped navigation): its change is saved as any other', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    act(() => change('Renamed'));
    unload();
    await settle();
    debouncedPersist.flush();
    await settle();
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Renamed' });
    expect(tabs.data()).not.toHaveProperty(RECORD);
  });

  it('the page lives on, and another saves meanwhile: that stands, and the change is left once', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    const other = await openTab(BOB);
    act(() => change('Older'));
    unload();
    await settle();
    change('Later', other.app);
    other.save.flush();
    await settle();
    unload(); // it leaves again, and then its own save comes round
    await settle();
    expect(tabs.browser.ops.filter((op) => op.kind === 'set' && op.keys.includes(RECORD))).toHaveLength(1);
    debouncedPersist.flush();
    await settle();
    view.unmount();
    await claimOwnedStorage('bob');
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Later' });
  });

  it('a save that failed is no newer for having failed: what another tab saved since stands', async () => {
    stage('chrome.storage', stored('bob', BOBS));
    await mount(BOB);
    const other = await openTab(BOB);
    act(() => change('Older'));
    change('Later', other.app);
    other.save.flush();
    await settle();
    tabs.browser.at = (op) => { if (op.keys.includes('conversationTitles')) throw new Error('no'); };
    debouncedPersist.flush();
    await settle();
    tabs.browser.at = () => {};
    unload();
    await settle();
    expect(tabs.data()).toHaveProperty(RECORD);
    await claimOwnedStorage('bob');
    expect(tabs.data().conversationTitles).toEqual({ 'case-a': 'Later' });
  });

  it('a save that failed half way (a web page writes key by key): there again', async () => {
    stage('localStorage', stored('bob', BOBS));
    const view = await mount(BOB);
    tabs.browser.at = (op) => { if (op.kind === 'set' && op.keys.includes('pinnedCases')) throw new Error('no'); };
    act(() => change('Renamed'));
    debouncedPersist.flush();
    await settle();
    tabs.browser.at = () => {};
    unload();
    await settle();
    view.unmount();
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
  });

  it.each(['set', 'remove'] as const)('the store refuses every %s: the panel opens, and the change waits for a claim that can store it', async (refused) => {
    stage('chrome.storage', stored('bob', BOBS));
    const view = await mount(BOB);
    act(() => change('Renamed'));
    unload();
    await settle();
    view.unmount();
    tabs.browser.at = (op) => { if (op.kind === refused && !op.keys.includes('faultmaven_owned_keys')) throw new Error('no'); };
    const opened = await reopen();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('list')).toBeInTheDocument();
    expect(tabs.data()).toHaveProperty(RECORD);

    tabs.browser.at = () => {};
    debouncedPersist.flush(); // reading what is stored was no change that would count as later
    await settle();
    opened.unmount();
    await reopen();
    expect(screen.getByTestId('list')).toHaveTextContent('Renamed pins:case-p');
    expect(tabs.data()).not.toHaveProperty(RECORD);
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
