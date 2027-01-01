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
import { CONVERSATION_CACHE_VERSION, debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { clearSessionEnding, markSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { ownedStorage, resetOwnedStorageIndex } from '@faultmaven/copilot-ui/lib/owned-storage';
import { claimOwnedStorage } from '@faultmaven/copilot-ui/lib/stored-data';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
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
  faultmaven_owned_keys: ['conversations', 'conversationTitles', 'faultmaven_case_cache'],
});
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
    const session = { user: as };
    await app.getState().recordSignedInUser(session);
    app.getState().recordSignedInUser(session);
  };
  await signIn(user);
  return { owned, app, save, signIn };
};
const unload = () => window.dispatchEvent(new Event('beforeunload'));

beforeEach(() => {
  vi.clearAllMocks();
  resetOwnedStorageIndex();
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
    expect(Object.keys(tabs.data()).sort()).toEqual([...Object.keys(HOSTS), OWNER, 'faultmaven_owned_keys'].sort());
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
          : former.owned.leaveUnloadRecord({ set: { conversationTitles: { 'case-a': ALICES } }, remove: [] });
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
    former.owned.leaveUnloadRecord({ set: { conversationTitles: { 'case-a': ALICES } }, remove: [] });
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
  const change = (title: string, app = useAppStore) => app.setState({ conversationTitles: { 'case-a': title }, pinnedCases: new Set(['case-p']) });
  const reopen = async () => { useAppStore.setState({ conversationTitles: {}, pinnedCases: new Set() }); debouncedPersist.cancel(); await mount(BOB); };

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

  it('one that cannot be removed is a claim that failed', async () => {
    stage('chrome.storage', { ...stored('bob', BOBS), [RECORD]: { owner: 'bob', set: {}, remove: [] } });
    tabs.browser.at = (op) => { if (op.kind === 'remove' && op.keys.includes(RECORD)) throw new Error('no'); };
    await mount(BOB);
    expect(screen.getByRole('alert')).toBeInTheDocument();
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
