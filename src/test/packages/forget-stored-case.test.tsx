/**
 * `forgetStoredCase` (faultmaven#3576): a deleted case leaves what the package stores, and
 * every other case stays. Through the host's entry, the real store and the real panel,
 * down to `fetchWithTimeout`.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CopilotPanel, forgetStoredCase, type InitialCase } from '@faultmaven/copilot-ui';
import { debouncedPersist, useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch, clearSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { CURRENT_CASE_KEY, forgottenCases, STORED_STATE_KEY } from '@faultmaven/copilot-ui/lib/state/stored-state';
import { DATA_OWNER_KEY, forgetClaim } from '@faultmaven/copilot-ui/lib/owned-storage';
import { CASE_CACHE_VERSION } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { idMappingManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { clientSessionManager } from '@faultmaven/copilot-ui/lib/session/client-session-manager';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import type { HostUser } from '@faultmaven/copilot-ui/shared/host';
import { createStubHost } from '../support/host';
import { installWebLocks, sharedStore, type Op } from '../support/shared-store';
import { openCase, stateIn, storedState } from '../support/stored-state';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));

const BOB: HostUser = { id: 'bob', username: 'bob', roles: ['user'] };
const caseRow = (id: string, title: string) => ({ case_id: id, title, state: 'investigating', user_id: 'bob', driver_id: 'bob',
  enterprise_id: 'e1', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
const GONE = caseRow('case-gone', 'The deleted one');
const KEPT = caseRow('case-kept', 'The other one');
const message = (id: string, question: string) => ({ id, question, timestamp: '2026-12-01T00:00:00Z', turn_number: 1, position: 0, optimistic: false });
/** Anything that says something of the deleted case, its optimistic ids included. */
const OF_IT = /case-gone|opt_gone|deleted one|question of it/;

const OTHERS = {
  conversations: { 'case-kept': [message('m-case-kept', 'Why is the API slow?')] }, conversationTitles: { 'case-kept': 'Of the other' },
  titleSources: { 'case-kept': 'user' as const }, pinnedCases: ['case-kept'],
  idMappings: { optimisticToReal: { opt_kept: 'case-kept' }, realToOptimistic: { 'case-kept': 'opt_kept' } },
};
/** Of the deleted case: under its own id, and under the two ids it had before the server's came (a create sent again). */
const BOTH = {
  conversations: { ...OTHERS.conversations, 'case-gone': [message('m-case-gone', 'question of it')], opt_gone1: [message('g2', 'question of it')] },
  conversationTitles: { ...OTHERS.conversationTitles, 'case-gone': 'The deleted one', opt_gone1: 'The deleted one' },
  titleSources: { ...OTHERS.titleSources, 'case-gone': 'user', opt_gone2: 'user' }, pinnedCases: ['case-gone', 'case-kept', 'opt_gone2'],
  idMappings: { optimisticToReal: { opt_gone1: 'case-gone', opt_gone2: 'case-gone', ...OTHERS.idMappings.optimisticToReal },
    realToOptimistic: { 'case-gone': 'opt_gone2', ...OTHERS.idMappings.realToOptimistic } },
};
const list = (...cases: unknown[]) => ({ faultmaven_case_cache: { owner: 'bob', cases, timestamp: Date.now(), version: CASE_CACHE_VERSION } });

const wire = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ ok: status < 300, status, statusText: '', headers: new Headers(headers), json: async () => body });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
/** What the page would save a second later. */
const save = async () => { debouncedPersist.flush(); await settle(); };

let tabs: ReturnType<typeof sharedStore>;
let removeWebLocks: () => void;
/** The cases the server has, and what holds its answer to a path back. */
let server: Map<string, ReturnType<typeof caseRow>>;
let held: Record<string, Promise<void>>;

const stage = (seed: Record<string, unknown>, owner = 'bob') => {
  tabs = sharedStore('localStorage', { hasCompletedFirstRun: true, [DATA_OWNER_KEY]: owner, ...seed } as never);
  setHostStore(tabs.store);
};
const mount = async (initialCase?: InitialCase) => {
  const stub = createStubHost();
  const view = render(<CopilotPanel host={{ ...stub.host, store: tabs.store, session: { ...stub.host.session, user: BOB } }} initialCase={initialCase} />);
  await settle();
  return view;
};
/** The page is another one: nothing of what it held in memory is left. */
const pageLoads = () => {
  forgetClaim();
  clearSessionEnding();
  bumpEpoch();
  forgottenCases.clear();
  idMappingManager.clear();
  useAppStore.setState({
    initializingCapabilities: false, capabilitiesError: null, sidebarCollapsed: false, currentUser: null, activeCaseId: null, activeCase: null,
    hasUnsavedNewChat: false, conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set(), sessionId: null,
    goneCaseNotice: null, deletingCaseIds: {}, archivedCaseIds: {}, writeDeniedCaseIds: {},
  } as never);
  debouncedPersist.cancel(); // That was no change of the user's.
};
const stored = () => JSON.stringify(tabs.data());
const othersAreWhole = () => expect(stateIn(tabs.data())).toMatchObject({ owner: 'bob', ...OTHERS });
/** Holds the first operation that `which` picks until it is let go. */
function holdFirst(which: (op: Op) => boolean) {
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let met = false;
  tabs.browser.at = (op) => { if (!met && which(op)) { met = true; return gate; } };
  return async () => { await settle(); expect(met).toBe(true); release(); await settle(); };
}
let release = () => {};

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  removeWebLocks = installWebLocks();
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 't', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
  server = new Map([[GONE.case_id, GONE], [KEPT.case_id, KEPT]]);
  held = {};
  fetchWithTimeout.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/sessions') return wire(200, { session_id: 's1', user_id: 'bob', client_id: 'c', status: 'active' });
    if (path === '/api/v1/cases') {
      const cases = [...server.values()];
      await held[path];
      return wire(200, { cases });
    }
    const [, id, rest] = /^\/api\/v1\/cases\/([^/]+)(.*)$/.exec(path) ?? [];
    const row = server.get(id ?? '');
    if (row && init.method === 'DELETE') { server.delete(id!); return wire(204, null); }
    const answer = !row ? wire(404, { detail: 'Case not found' }, { 'x-error-code': 'CASE_NOT_FOUND' })
      : rest === '/messages' ? wire(200, { messages: [{ message_id: `m-${id}`, role: 'user', created_at: '2026-12-01T00:00:00Z', turn_number: 1,
        content: id === GONE.case_id ? 'question of it' : 'Why is the API slow?' }], total_count: 1 })
        : wire(200, rest === '/ui' ? { case_id: id, state: row.state, title: row.title, current_turn: 1 } : row);
    await held[path];
    return answer;
  });
  pageLoads();
});
afterEach(async () => {
  release(); // Nobody waits for the lock in the next test.
  await clientSessionManager.clearClientId({ remove: async () => {} });
  useAppStore.getState().stopSessionTimers();
  debouncedPersist.cancel();
  removeWebLocks();
  vi.unstubAllGlobals();
});

describe('a page whose panel never mounted', () => {
  it('nothing of the case is stored, under any id it had, and the others are whole when the panel opens', async () => {
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone'), ...list(GONE, KEPT), conversationTitles: { 'case-gone': 'The deleted one' } });
    await forgetStoredCase('bob', 'case-gone');
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
    expect(tabs.data()).not.toHaveProperty(CURRENT_CASE_KEY);
    expect(tabs.data().faultmaven_case_cache.cases).toEqual([KEPT]);

    server.delete('case-gone');
    await mount();
    expect(screen.getByText('Of the other')).toBeInTheDocument();
    expect(useAppStore.getState().pinnedCases).toEqual(new Set(['case-kept']));
    await save();
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
  });

  it('last open under an id that it had before the server\'s: not opened again', async () => {
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'opt_gone1') });
    await forgetStoredCase('bob', 'case-gone');
    expect(stored()).not.toMatch(OF_IT);
  });

  it('another case was open last: it still is, and the list is not touched', async () => {
    const others = { ...openCase('bob', 'case-kept'), ...list(KEPT) };
    stage({ ...storedState('bob', BOTH), ...others });
    await forgetStoredCase('bob', 'case-gone');
    expect(tabs.data()).toMatchObject(others);
  });

  it.each([['the store is another account\'s', 'alice'], ['the store is nobody\'s yet', '']])('%s: nothing is changed', async (_whose, owner) => {
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone'), ...list(GONE) }, owner); // Late writes of his.
    const before = tabs.data();
    await forgetStoredCase('bob', 'case-gone');
    expect(tabs.data()).toEqual(before);
  });

  it('a value of another account in his store: neither its open case nor its list is taken', async () => {
    const hers = { ...openCase('alice', 'case-gone'), faultmaven_case_cache: { ...list(GONE).faultmaven_case_cache, owner: 'alice' } };
    stage({ ...storedState('bob', BOTH), ...hers });
    await forgetStoredCase('bob', 'case-gone');
    expect(tabs.data()).toMatchObject(hers);
    othersAreWhole();
  });

  it('nothing is stored for him, as after a sign-out: still nothing', async () => {
    const hers = storedState('alice', BOTH);
    for (const seed of [{}, hers]) {
      stage(seed);
      const before = tabs.data();
      await forgetStoredCase('bob', 'case-gone');
      expect(tabs.data()).toEqual(before);
    }
  });

  it('stored by another version of the package: its unreadable conversations go too', async () => {
    stage(storedState('bob', { ...BOTH, conversationCacheVersion: 1 }));
    await forgetStoredCase('bob', 'case-gone');
    expect(stored()).not.toMatch(OF_IT);
  });

  it.each([STORED_STATE_KEY, CURRENT_CASE_KEY, 'faultmaven_case_cache'])('%s cannot be changed: the caller hears it, and the rest is removed', async (key) => {
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone'), ...list(GONE, KEPT) });
    tabs.browser.at = (op) => { if (op.kind !== 'get' && op.keys.includes(key)) throw new Error('blocked'); };
    await expect(forgetStoredCase('bob', 'case-gone')).rejects.toThrow('blocked');
    await settle();
    const { [key]: _left, ...rest } = tabs.data();
    expect(JSON.stringify(rest)).not.toMatch(OF_IT);
  });

  it('another page saves at the same time: what it saved of the other cases stays', async () => {
    stage(storedState('bob', BOTH));
    const theirs = navigator.locks.request('faultmaven-owned-storage', {}, async () => {
      await tabs.store.set(storedState('bob', { ...BOTH, conversationTitles: { ...BOTH.conversationTitles, 'case-kept': 'Renamed there' } }));
    });
    await Promise.all([forgetStoredCase('bob', 'case-gone'), theirs]);
    expect(stored()).not.toMatch(OF_IT);
    expect(stateIn(tabs.data()).conversationTitles).toEqual({ 'case-kept': 'Renamed there' });
  });
});

describe('a page that holds the case', () => {
  const opened = async (caseId = 'case-gone') => {
    stage({ ...storedState('bob', BOTH), ...list(GONE, KEPT) });
    return mount({ kind: 'existing', caseId });
  };

  it('a save waits for the lock and another for its second: neither puts it back', async () => {
    await opened();
    const letGo = holdFirst((op) => op.kind === 'get');
    act(() => useAppStore.getState().setConversationTitles((titles) => ({ ...titles, 'case-kept': 'Of the other' })));
    debouncedPersist.flush(); // Waits, with the case in it.
    act(() => useAppStore.getState().setConversationTitles((titles) => ({ ...titles }))); // Its second has begun.
    const forgotten = forgetStoredCase('bob', 'case-gone');
    await letGo();
    await forgotten;
    expect(stored()).not.toMatch(OF_IT);
    await save();
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
  });

  it('it is open: the panel closes it, and its messages on their way are not stored', async () => {
    let answer = () => {};
    held['/api/v1/cases/case-gone/messages'] = new Promise((resolve) => { answer = resolve; });
    await opened();
    expect(screen.getAllByText('question of it').length).toBeGreaterThan(0);
    await act(() => forgetStoredCase('bob', 'case-gone'));
    expect(screen.queryByText('question of it')).toBeNull();
    expect(screen.queryByRole('form', { name: 'Message Input' })).toBeNull();
    await act(async () => { answer(); });
    await settle();
    act(() => useAppStore.getState().setConversationTitles((titles) => ({ ...titles, 'case-gone': 'The deleted one' }))); // A late title too.
    await save();
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
  });

  it('the read of its row is on its way too: its answer does not make it one to store again', async () => {
    let answer = () => {};
    held['/api/v1/cases/case-gone'] = new Promise((resolve) => { answer = resolve; });
    await opened();
    await act(() => forgetStoredCase('bob', 'case-gone'));
    await act(async () => { answer(); });
    await settle();
    act(() => useAppStore.getState().setConversationTitles((titles) => ({ ...titles, 'case-gone': 'The deleted one' })));
    await save();
    expect(stored()).not.toMatch(OF_IT);
  });

  it('a list asked for before, with the case in it: not kept', async () => {
    let answer = () => {};
    held['/api/v1/cases'] = new Promise((resolve) => { answer = resolve; });
    stage(storedState('bob', BOTH));
    await mount();
    const before = fetchWithTimeout.mock.calls.filter(([url]) => new URL(url).pathname === '/api/v1/cases').length;
    expect(before).toBeGreaterThan(0);
    await act(() => forgetStoredCase('bob', 'case-gone'));
    await act(async () => { answer(); });
    await settle();
    expect(stored()).not.toMatch(OF_IT);
  });

  it('another case is open: it stays open, messages and all', async () => {
    await opened('case-kept');
    await act(() => forgetStoredCase('bob', 'case-gone'));
    expect(useAppStore.getState().pinnedCases).toEqual(new Set(['case-kept']));
    expect(screen.getByText('Why is the API slow?')).toBeInTheDocument();
    expect(tabs.data()).toMatchObject(openCase('bob', 'case-kept'));
  });

  it('the panel is still reading what is stored, the case with it: nothing is saved over the rest, and the case not again', async () => {
    stage(storedState('bob', BOTH));
    const read = tabs.store.get;
    const answer = new Promise<void>((resolve) => { release = resolve; });
    tabs.store.get = async (keys) => {
      const found = await read(keys);
      if (keys.includes(STORED_STATE_KEY)) { tabs.store.get = read; await answer; }
      return found;
    };
    await mount();
    expect(useAppStore.getState().conversations).toEqual({});
    await act(() => forgetStoredCase('bob', 'case-gone'));
    await save();
    othersAreWhole();
    release();
    await settle();
    act(() => useAppStore.getState().togglePinnedCase('case-new'));
    await save();
    expect(stored()).not.toMatch(OF_IT);
    expect(stateIn(tabs.data())).toMatchObject({ ...OTHERS, pinnedCases: ['case-kept', 'case-new'] });
  });

  it('asked for another account: this one\'s case stays, in the page and in what it saves', async () => {
    await opened();
    await act(() => forgetStoredCase('alice', 'case-gone'));
    expect(screen.getAllByText('question of it').length).toBeGreaterThan(0);
    act(() => useAppStore.getState().togglePinnedCase('case-new'));
    await save();
    expect(stateIn(tabs.data()).conversations).toHaveProperty('case-gone');
  });

  it('a case that can be read again is stored again', async () => {
    await opened('case-kept');
    await act(() => forgetStoredCase('bob', 'case-gone'));
    act(() => useAppStore.getState().handleCaseSelect('case-gone'));
    await settle();
    await save();
    expect(stateIn(tabs.data()).conversations).toHaveProperty('case-gone');
  });
});

describe('the package itself', () => {
  const remove = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Menu for The deleted one' }));
    await act(async () => { fireEvent.click(screen.getByText('Delete')); });
    await settle();
  };

  it('a delete in the sidebar: nothing of the case is stored, and the others are whole', async () => {
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone'), ...list(GONE, KEPT) });
    await mount();
    await remove();
    await save();
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
    expect(tabs.data()).toMatchObject(openCase('bob', 'case-kept')); // The next one is opened.
  });

  it('the last case deleted while it is open: it is not opened again after a reload', async () => {
    server.delete('case-kept');
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone') });
    await mount();
    await remove();
    expect(screen.getByRole('form', { name: 'Message Input' })).toBeInTheDocument(); // A new chat.
    expect(tabs.data()).not.toHaveProperty(CURRENT_CASE_KEY);
  });

  it('a case found gone as it is opened: nothing of it is stored', async () => {
    server.delete('case-gone');
    stage({ ...storedState('bob', BOTH), ...openCase('bob', 'case-gone'), ...list(GONE, KEPT) });
    await mount();
    expect(screen.getByText('This case no longer exists.')).toBeInTheDocument();
    await save();
    expect(stored()).not.toMatch(OF_IT);
    othersAreWhole();
  });
});
